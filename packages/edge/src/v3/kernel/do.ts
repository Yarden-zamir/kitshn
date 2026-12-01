// The v3 Durable Object: one SQLite graph, one alarm, and one Hibernatable WebSocket per open tab.
import { leavesOf, type MemberId, type OpError } from "@kitshn/core";
import { DurableObject } from "cloudflare:workers";
import { Option, Schema } from "effect";
import { migrateV3 } from "../db/schema.ts";
import * as store from "../db/store.ts";
import type { Plugin } from "../plugins/contract.ts";
import { createRegistry, type Registry } from "../plugins/registry.ts";
import { answerableAsks, askView } from "./asks.ts";
import { reconcileCloudflare, type CloudflareConfig } from "./cloudflare.ts";
import type { Broadcast, LiveEvent } from "./events.ts";
import { findLeaf, loadGraph } from "./graph.ts";
import { handleMcp, mcpTools } from "./mcp.ts";
import { runOp, type AnyOpResult, type Caller, type OpOutcome } from "./op.ts";
import { CALLER_HEADER, ForwardedCaller, LAYOUT_PATH, PASSKEY_PREFIX, STATE_PATH } from "./router.ts";
import { LAYOUT_MAX_CHARS, LayoutWrite, canReadState, readState } from "./state.ts";

/** A failed alarm step runs again after a minute, so one bad run never stops expiry for good. */
export const ALARM_RETRY_MS = 60 * 1000;

/** The JSON input of an op with a raw body (`body: "bytes"`, such as `files.publish`): the body holds the bytes. */
export const INPUT_HEADER = "x-kitshn-input";

const STATUS: Record<OpError["code"], number> = {
  invalid: 400,
  refused: 403,
  passkey: 403,
  k105: 409,
  paused: 423,
  "not-found": 404,
  internal: 500,
};

const statusOf = (result: AnyOpResult) =>
  result.ok ? 200 : "askId" in result ? 202 : STATUS[result.error.code];

const error = (status: number, code: OpError["code"], message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

async function readJson(request: Request): Promise<Option.Option<unknown>> {
  try {
    return Option.some(await request.json());
  } catch {
    return Option.none();
  }
}

const parseJson = (text: string | null): Option.Option<unknown> => {
  if (text === null) return Option.none();
  try {
    return Option.some(JSON.parse(text));
  } catch {
    return Option.none();
  }
};

const answer = (outcome: OpOutcome) =>
  outcome.stream === undefined
    ? Response.json(outcome.result, { status: statusOf(outcome.result) })
    : new Response(outcome.stream, { headers: { "content-type": "application/octet-stream" } });

export class KitshnV3 extends DurableObject {
  private registryOnce: Registry | undefined;
  private cloudflareOnce: CloudflareConfig | null | undefined;
  /** A graph change came in while the alarm ran the reconciler, so the alarm runs it once more. */
  private reconcileAgain = false;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    migrateV3(ctx.storage);
    // A tab's keepalive gets its answer without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /**
   * The edge plugins of this object, built once with its SQLite. The base has none: the Worker entry, the demo and
   * the tests override it with the plugins that their bindings allow.
   */
  protected createPlugins(_sql: SqlStorage): readonly Plugin[] {
    return [];
  }

  /** The Cloudflare reconciler. null leaves Cloudflare alone, as in the demo and in local development. */
  protected createCloudflare(): CloudflareConfig | null {
    return null;
  }

  // Lazy, so a subclass's own fields exist before its hooks run.
  private registry(): Registry {
    return (this.registryOnce ??= createRegistry(this.createPlugins(this.ctx.storage.sql)));
  }

  private cloudflare(): CloudflareConfig | null {
    if (this.cloudflareOnce === undefined) this.cloudflareOnce = this.createCloudflare();
    return this.cloudflareOnce;
  }

  override async fetch(request: Request): Promise<Response> {
    const forwarded = Schema.decodeUnknownOption(Schema.fromJsonString(ForwardedCaller))(
      request.headers.get(CALLER_HEADER) ?? "",
    );
    if (Option.isNone(forwarded)) return error(401, "refused", "The request has no verified caller.");
    const sql = this.ctx.storage.sql;
    const graph = loadGraph(sql);
    const memberId = findLeaf(graph, forwarded.value.verifier, forwarded.value.externalId);
    if (memberId === null) return error(403, "refused", "No member holds this identity.");
    const caller: Caller = { memberId, passkey: forwarded.value.passkey, preview: forwarded.value.preview };
    const path = new URL(request.url).pathname;
    const now = Date.now();

    if (path.startsWith("/op/")) {
      if (request.method !== "POST") return error(405, "invalid", "Call an op with POST.");
      const name = path.slice(path.startsWith(PASSKEY_PREFIX) ? PASSKEY_PREFIX.length : "/op/".length);
      if (this.registry().ops.get(name)?.op.body === "bytes") {
        const input = parseJson(request.headers.get(INPUT_HEADER));
        if (Option.isNone(input))
          return error(400, "invalid", `Send the op input as JSON in the ${INPUT_HEADER} header.`);
        // R2 needs the length of a streamed upload.
        if (request.body === null || request.headers.get("content-length") === null)
          return error(411, "invalid", "An upload needs a body with a Content-Length.");
        return answer(await this.op(caller, name, input.value, request.body));
      }
      const body = await readJson(request);
      if (Option.isNone(body)) return error(400, "invalid", "The body is not JSON.");
      return answer(await this.op(caller, name, body.value));
    }
    if (path === "/mcp") {
      if (request.method !== "POST") return error(405, "invalid", "Send MCP messages with POST.");
      const body = await readJson(request);
      const tools = mcpTools(this.registry());
      const reply = await handleMcp(Option.getOrNull(body), tools, (name, input) =>
        this.op(caller, name, input),
      );
      return reply === null ? new Response(null, { status: 202 }) : Response.json(reply);
    }
    if (path === "/ws") {
      if (request.headers.get("upgrade") !== "websocket")
        return error(426, "invalid", "Expected a WebSocket.");
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, [memberId]);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === STATE_PATH || path === LAYOUT_PATH) {
      if (!canReadState(graph, memberId))
        return error(403, "refused", "The map is for people; agents call /op and /mcp.");
      if (path === STATE_PATH) {
        if (request.method !== "GET") return error(405, "invalid", "Read the state with GET.");
        return Response.json(readState(sql, graph, memberId, now));
      }
      if (request.method !== "PUT") return error(405, "invalid", "Write a layout with PUT.");
      return this.putLayout(request);
    }
    if (path === "/api/asks/pending" && request.method === "GET") {
      const asks = answerableAsks(sql, graph, memberId, now);
      return Response.json({ asks: asks.map((ask) => askView(ask, now)) });
    }
    if (path.startsWith("/api/asks/") && request.method === "GET") {
      const ask = store.getAsk(sql, path.slice("/api/asks/".length));
      // An Ask that the viewer neither made nor can answer reads as missing, so its existence does not leak.
      if (
        ask === null ||
        (ask.caller !== memberId && !leavesOf(graph, ask.approver as MemberId).has(memberId))
      )
        return error(404, "not-found", "No such Ask.");
      return Response.json(askView(ask, now));
    }
    return error(404, "not-found", "No such kernel route.");
  }

  /** `ui_layout` only: it never changes access, so it makes no Cloudflare call and no History entry. */
  private async putLayout(request: Request): Promise<Response> {
    const body = await readJson(request);
    const write = Option.flatMap(body, Schema.decodeUnknownOption(LayoutWrite));
    if (Option.isNone(write)) return error(400, "invalid", "Send { scope, body } as JSON.");
    const { scope } = write.value;
    // It came from `request.json()`, so it is JSON.
    const layout = write.value.body as store.Json;
    if (JSON.stringify(layout).length > LAYOUT_MAX_CHARS)
      return error(400, "invalid", `A layout holds at most ${LAYOUT_MAX_CHARS} characters.`);
    store.putLayout(this.ctx.storage.sql, scope, layout);
    this.publish([{ event: { type: "layout.changed", scope }, to: "all" }]);
    return Response.json({ ok: true, data: { scope } });
  }

  /** Runs one op, pushes its events, and moves the alarm for a timed Wire or for the reconciler. */
  async op(
    caller: Caller,
    name: string,
    input: unknown,
    body: ReadableStream<Uint8Array> | null = null,
  ): Promise<OpOutcome> {
    const outcome = await runOp(this.ctx.storage, caller, name, input, Date.now(), {
      registry: this.registry(),
      body,
      publish: (events) => this.publish(events),
    });
    this.publish(outcome.events);
    if (outcome.result.ok) {
      const reconcile =
        this.cloudflare() !== null && outcome.events.some(({ event }) => event.type === "graph.changed");
      if (reconcile) this.reconcileAgain = true;
      // The reconciler runs only in the alarm, so two runs never interleave their Cloudflare calls.
      await this.scheduleAlarm(reconcile ? Date.now() : null);
    }
    return outcome;
  }

  /** Sends events to open tabs. Public, so plugins (for example `job.updated`) push through the same sockets. */
  publish(broadcasts: readonly Broadcast[]): void {
    for (const { event, to } of broadcasts) {
      const sockets =
        to === "all"
          ? this.ctx.getWebSockets()
          : [...new Set(to.flatMap((id) => this.ctx.getWebSockets(id)))];
      const message = JSON.stringify(event satisfies LiveEvent);
      for (const socket of sockets) {
        try {
          socket.send(message);
        } catch (sendError) {
          // A tab that closed meanwhile misses the event; it reads fresh state when it opens again.
          console.warn("v3 live event not sent", sendError);
        }
      }
    }
  }

  /**
   * Sets the one alarm to the next due time: `due` (a retry or a reconciler run), else the next timed Wire. It never
   * moves a pending alarm later, so frequent writes cannot push an earlier expiry away. A Wire expiry that is already
   * past waits for `due`, so an expiry that keeps failing cannot spin the alarm.
   */
  private async scheduleAlarm(due: number | null): Promise<void> {
    const now = Date.now();
    const expiry = store.nextWireExpiry(this.ctx.storage.sql);
    const times = [due, expiry !== null && (due === null || expiry > now) ? expiry : null].filter(
      (time): time is number => time !== null,
    );
    if (times.length === 0) return;
    const next = Math.min(...times);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current <= now || next < current) await this.ctx.storage.setAlarm(next);
  }

  /** One reconciler run; the expired Wires make it the K-409 run. Returns its next retry time. */
  private async reconcile(now: number, expired: readonly store.Wire[]): Promise<number | null> {
    const config = this.cloudflare();
    if (config === null) return null;
    const sql = this.ctx.storage.sql;
    const result = await reconcileCloudflare({
      sql,
      graph: loadGraph(sql),
      registry: this.registry(),
      config,
      now,
      expired,
    });
    return result.nextRetryAt;
  }

  /**
   * K-409: ends the Access sessions that expired Wires gave, through `revokeSessionsForExpiredWires`, before the
   * Wires go. A throw keeps the Wires, so the alarm retries.
   */
  private async revokeSessions(expired: readonly store.Wire[], now: number): Promise<number | null> {
    return this.reconcile(now, expired);
  }

  /** Revokes, then deletes the Wires that are still expired. Returns the next retry time of the reconciler. */
  private async expire(expired: readonly store.Wire[], now: number): Promise<number | null> {
    const retryAt = await this.revokeSessions(expired, now);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const wire of expired) {
        // A Wire that `wire.set` gave a later end while sessions were revoked stays.
        const current = store.getWire(sql, wire.id);
        if (current !== null && current.endsAt !== null && current.endsAt <= now)
          store.deleteWire(sql, wire.id);
      }
    });
    this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
    return retryAt;
  }

  /** The single alarm: expires timed Wires, runs the reconciler, and sets the next due time. It never throws. */
  override async alarm(): Promise<void> {
    try {
      const now = Date.now();
      const expired = store.expiredWires(this.ctx.storage.sql, now);
      this.reconcileAgain = false;
      let due: number | null;
      try {
        // The K-409 run reconciles the whole map too, so one run serves both.
        due = expired.length > 0 ? await this.expire(expired, now) : await this.reconcile(now, []);
      } catch (stepError) {
        console.error("v3 alarm step failed; it runs again", stepError);
        due = now + ALARM_RETRY_MS;
      }
      if (this.reconcileAgain) due = Date.now();
      await this.scheduleAlarm(due);
    } catch (alarmError) {
      console.error("v3 alarm failed", alarmError);
    }
  }

  override async webSocketMessage(): Promise<void> {
    // Tabs only listen; the auto response answers their pings.
  }

  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    // 1005 and 1006 only report how a socket closed; they cannot be sent back.
    socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
  }
}
