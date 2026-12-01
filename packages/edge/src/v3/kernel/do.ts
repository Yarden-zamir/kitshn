// The v3 Durable Object: one SQLite graph, one alarm, and one Hibernatable WebSocket per open tab.
import { leavesOf, type MemberId, type OpError, type OpName, type OpResult } from "@kitshn/core";
import { DurableObject } from "cloudflare:workers";
import { Option, Schema } from "effect";
import { migrateV3 } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { askView, pendingAsks } from "./asks.ts";
import type { Broadcast, LiveEvent } from "./events.ts";
import { findLeaf, loadGraph } from "./graph.ts";
import { handleMcp } from "./mcp.ts";
import { runOp, type Caller, type OpOutcome } from "./op.ts";
import { CALLER_HEADER, ForwardedCaller, PASSKEY_PREFIX } from "./router.ts";

/** A failed alarm step runs again after a minute, so one bad run never stops expiry for good. */
export const ALARM_RETRY_MS = 60 * 1000;

const STATUS: Record<OpError["code"], number> = {
  invalid: 400,
  refused: 403,
  passkey: 403,
  k105: 409,
  paused: 423,
  "not-found": 404,
  internal: 500,
};

const statusOf = (result: OpResult<OpName>) =>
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

export class KitshnV3 extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    migrateV3(ctx.storage);
    // A tab's keepalive gets its answer without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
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
    const caller: Caller = { memberId, passkey: forwarded.value.passkey };
    const path = new URL(request.url).pathname;
    const now = Date.now();

    if (path.startsWith("/op/")) {
      if (request.method !== "POST") return error(405, "invalid", "Call an op with POST.");
      const name = path.slice(path.startsWith(PASSKEY_PREFIX) ? PASSKEY_PREFIX.length : "/op/".length);
      const body = await readJson(request);
      if (Option.isNone(body)) return error(400, "invalid", "The body is not JSON.");
      const { result } = await this.op(caller, name, body.value);
      return Response.json(result, { status: statusOf(result) });
    }
    if (path === "/mcp") {
      if (request.method !== "POST") return error(405, "invalid", "Send MCP messages with POST.");
      const body = await readJson(request);
      const answer = await handleMcp(Option.getOrNull(body), (name, input) => this.op(caller, name, input));
      return answer === null ? new Response(null, { status: 202 }) : Response.json(answer);
    }
    if (path === "/ws") {
      if (request.headers.get("upgrade") !== "websocket")
        return error(426, "invalid", "Expected a WebSocket.");
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, [memberId]);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === "/api/asks/pending" && request.method === "GET") {
      // The Asks that this viewer can answer: the queue of the mobile Approval UI.
      const asks = pendingAsks(sql, now).filter(
        (ask) => ask.caller !== memberId && leavesOf(graph, ask.approver as MemberId).has(memberId),
      );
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

  /** Runs one op, pushes its events, and moves the alarm when the op made a timed Wire. */
  async op(caller: Caller, name: string, input: unknown): Promise<OpOutcome> {
    const outcome = await runOp(this.ctx.storage, caller, name, input, Date.now());
    if (outcome.result.ok) await this.scheduleAlarm(null);
    this.publish(outcome.events);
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
   * Sets the one alarm to the next due time: the given retry, else the next timed Wire. It never moves a pending
   * alarm later, so frequent writes cannot push an earlier expiry away.
   */
  private async scheduleAlarm(retryAt: number | null): Promise<void> {
    const next = retryAt ?? store.nextWireExpiry(this.ctx.storage.sql);
    if (next === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current <= Date.now() || next < current) await this.ctx.storage.setAlarm(next);
  }

  /**
   * K-409: ends the Access sessions that expired Wires gave. The Cloudflare reconciler (WP2.2) overrides it; until
   * then no Access session comes from a v3 Wire, so there is nothing to revoke. A throw keeps the Wires and retries.
   */
  protected async revokeSessions(expired: readonly store.Wire[]): Promise<void> {
    void expired;
  }

  /** The single alarm: expires timed Wires and sets the next due time. It never throws. */
  override async alarm(): Promise<void> {
    try {
      const now = Date.now();
      const sql = this.ctx.storage.sql;
      const expired = store.expiredWires(sql, now);
      let retryAt: number | null = null;
      if (expired.length > 0) {
        try {
          await this.revokeSessions(expired);
          this.ctx.storage.transactionSync(() => {
            for (const wire of expired) {
              // A Wire that `wire.set` gave a later end while sessions were revoked stays.
              const current = store.getWire(sql, wire.id);
              if (current !== null && current.endsAt !== null && current.endsAt <= now)
                store.deleteWire(sql, wire.id);
            }
          });
          this.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
        } catch (expiryError) {
          console.error("v3 Wire expiry failed; it runs again", expiryError);
          retryAt = now + ALARM_RETRY_MS;
        }
      }
      await this.scheduleAlarm(retryAt);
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
