// Shared by the tests of approvals by several people (`v3-two-approvals-*.test.ts`): a kitshn whose agent `bot` holds one
// share that needs both `owner` and `jo`, and the calls that they make.
import { confirmed, reviewOf, withEdit } from "./reviewed.ts";
import { noteOutside, TAIL_MS } from "../src/v3/kernel/openers.ts";
import {
  CLIENT_HEADER,
  REQUEST_HEADER,
  VIEW_HEADER,
  CLIENT_VERSION,
  type JsonObject,
  KITSHN_ROOM_ID,
  type MemberId,
  type RequestView,
  type CallerVerifier,
  type WireRequirement,
  exportSessionJwk,
  jwkThumbprint,
  newSessionKey,
  proveSession,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { CARD_BUSY, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity } from "./change-identity.ts";
import { migrateV3, olderKitshn } from "../src/v3/db/schema.ts";
import { getMeta, putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { RuntimePolicy } from "../src/v3/identity/runtime.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { beginProjectionDrain, externalFacts } from "../src/v3/kernel/external-projection.ts";
import { loadGraph, readingGraph } from "../src/v3/kernel/graph.ts";
import { linkedFor } from "../src/v3/kernel/state.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { type Holds, type RunsOn, allOf } from "../src/v3/kernel/passes.ts";
import type { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { readsAddresses } from "../src/v3/kernel/shown-members.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import { runWebhook } from "../src/v3/kernel/schedules.ts";
import { cfAppPlugin } from "../src/v3/plugins/cf-app.ts";
import { PluginError } from "../src/v3/plugins/contract.ts";
import type { WorkflowRun } from "../src/v3/plugins/github-app.ts";
import { githubPlugin } from "../src/v3/plugins/github.ts";
import { sqlCards } from "../src/v3/plugins/sql.ts";
import { FakeWorkers } from "../src/v3/plugins/workers.fixture.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { Background } from "./background.ts";
import { type Files, manifestOf } from "./site.ts";

export const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};

export const origin = "https://" + settings.KITSHN_HOST;

export const approval = (id: string) => ({ kind: "approval", memberId: id as MemberId, self: true }) as const;

export const TWO = [approval("owner"), approval("jo")];

/** What the rows of a page say is new, and what it says once above them or beside them. */
export const marksOf = ({ decision }: RequestView) => [
  ...(decision!.shared?.code ? [`All have new code: ${decision!.shared.code}`] : []),
  ...(decision!.things ?? []).flatMap(({ name, news }) => (news ? [`${name}: ${news}`] : [])),
  ...decision!.lines.flatMap(({ text }) => (text.startsWith("Removed: ") ? [text] : [])),
];

export const FILES: Files = { "index.html": "one", "about.html": "who" };

export type Answer = {
  ok: boolean;
  // oxlint-disable-next-line typescript/no-explicit-any
  data?: any;
  askId?: string;
  identityRequest?: true;
  error?: { code: string; message: string };
};

/**
 * Everybody here has an address in their name, as a guest who became a Member. So each test of several approvals also
 * proves `state/addresses` for every answer and page that it reads.
 */
const MARK = "@marked.example";
async function unmarked(sql: SqlStorage, who: string, path: string, response: Response) {
  if (!response.headers.get("content-type")?.includes("json")) return response;
  const text = await response.text();
  const others = [...text.matchAll(/([\w-]{1,40})@marked\.example|\b(owner|jo|kim)@example\.com/g)].filter(
    ([, name, login]) => (name ?? login) !== who,
  );
  if (others.length > 0 && !readsAddresses(readingGraph(sql, loadGraph(sql)), who as MemberId, Date.now()))
    throw new Error(
      `${who} reads an address in ${path}: ${text.slice(Math.max(0, others[0]!.index - 160), others[0]!.index + 40)}`,
    );
  // A person sends the review of a share back as it is.
  return new Response(path.includes("/sharing/") ? text : text.replaceAll(MARK, ""), response);
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

/** `before`: an older kitshn was here first. */
export async function fixture(
  state: DurableObjectState,
  mark = MARK,
  before?: (storage: DurableObjectStorage) => Promise<void>,
) {
  stubAccessCerts();
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Only `advance` moves the clock, so a slow computer never uses up the time that a test leaves.
  vi.setSystemTime(Date.now());
  await before?.(state.storage);
  migrateV3(state.storage, "activate-identity");
  const { sql } = state.storage;
  const background = new Background(state);
  beginProjectionDrain(sql, 0, true);
  putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  olderKitshn.starts = false;
  for (const id of ["owner", "jo", "kim"])
    putMember(sql, {
      kind: "leaf",
      id,
      verifier: "person",
      externalId: id + "@example.com",
      body: { name: id + mark },
    });
  const botName = { name: "bot" + mark };
  putMember(sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-client", body: botName });
  putMember(sql, {
    kind: "leaf",
    id: "shop",
    verifier: "repo",
    externalId: "acme/shop",
    body: { name: "acme/shop", repoId: "777" },
  });
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  putRoom(sql, { id: "shed", name: "Shed", parentRoomId: null });
  putCard(sql, card("box", { roomId: "shed", capabilities: { place: { name: "studio" } } }));
  const api = { workload: { driver: "cf-worker", script: "api", hostnames: [] } };
  putCard(sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: api }));
  const compose = { workload: { driver: "compose", hostname: "app.example.com" } };
  putCard(sql, card("app", { roomId: "garden", placeId: "box", capabilities: compose }));
  putCard(sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
  const full = { targetKind: "room", level: "control", ops: null, endsAt: null } as const;
  const plain = { ...full, asks: null, needsPasskey: false };
  putWire(sql, { ...plain, id: "admin", targetId: KITSHN_ROOM_ID, who: "owner" });
  putWire(sql, { ...plain, id: "jo", targetId: "garden", who: "jo" });
  let on = true;
  /** `late`: kitshn knows only after it read the login settings that a passkey can count. */
  const flags = {
    passkeys: true,
    /** Whether a provider for the issuers of signed checks is installed. */
    issuers: true,
    late: false,
    get enabled() {
      return on;
    },
    /** As an owner does it, so everything that reads the switch sees it too. */
    set enabled(next: boolean) {
      const state = next ? "on" : "off";
      const stored = JSON.parse(getMeta(sql, IDENTITY_SWITCH_KEY) ?? "{}") as { state?: string };
      if (stored.state !== state) putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state }));
      // One that is off starts again as a kitshn before 3.0 did.
      olderKitshn.starts = !next;
      on = next;
    },
  };
  /** Whom a message about a request goes to. */
  const told: string[] = [];
  const runtime: RuntimePolicy = {
    enabled: () => flags.enabled,
    stage: ({ prompts }) => {
      for (const { leaves } of prompts) told.push(...leaves);
      return undefined;
    },
    sharing: { extendedWrites: () => true },
    allowed: () => flags.issuers,
    // A provider that is there for the first look at the shares, and gone for the request itself.
    providerLeaf: (_id, _row, { id }) => (id === "" ? ("shop" as MemberId) : null),
  };
  /** GitHub as kitshn meets it: the attempt of each run, whether it still goes on, and what kitshn started. */
  const github = {
    configured: true,
    onResolve: undefined as (() => void) | undefined,
    attempts: new Map<string, number>(),
    running: new Set<string>(),
    started: [] as string[],
  };
  const workers = new FakeWorkers();
  workers.live("api");
  /** The machines that are awake. */
  const awake = new Set<string>();
  /** The machines whose daemon does not check Compose files. */
  const unguarded = new Set<string>();
  /** The machine of the Sites: the version that it serves, the release of its Compose app, and what kitshn called. */
  const sites = {
    current: null as string | null,
    compose: null as string | null,
    calls: [] as string[],
    offline: false,
    inputs: [] as unknown[],
    plugins: null as object[] | null,
    protocol: V3_PROTOCOL as string,
    /** What the machine got from kitshn, and whether its calls fail. */
    sent: [] as unknown[],
    fails: false,
    /** The machine answers only after this. */
    wait: null as Promise<void> | null,
    /** The SSH keys that the machine offers. */
    keys: [] as object[],
    /** The Jobs that the update of the machine waits for. */
    updateWaits: null as string[] | null,
    /** What Cloudflare answers, instead of the Workers of the tests. */
    cloudflare: null as null | typeof workers.call,
    /** The bridge uses its own `call`, and the machine is gone. */
    real: false,
    gone: false,
  };
  class Integrated extends ProductionKitshnV3 {
    protected override passkeyProblem() {
      return Promise.resolve(null);
    }
    protected override accountApi() {
      return { accountId: "acct", call: sites.cloudflare ?? workers.call };
    }
    protected override machineStatus(placeId: string) {
      const online = awake.has(placeId);
      return {
        online,
        version: null,
        os: null,
        ...(online ? { composeGuard: !unguarded.has(placeId) } : {}),
      };
    }
    /** Whether the machine of the app works on it. */
    private busy = false;
    protected override createPlugins(sql: SqlStorage) {
      const cloudflare = cfAppPlugin({
        accountId: "acct",
        api: workers,
        askKey: () => this.askKey(),
        noteTail: (caller, tail) => noteOutside(sql, caller, { tail }, Date.now() + TAIL_MS, Date.now()),
        cards: sqlCards(sql),
        validateHostnames: (cardId, hostnames, claimant, viewer) =>
          this.validateDeployHostnames(cardId, hostnames, claimant, false, viewer),
        zoneRequirements: (claim, op) => this.deployZoneRequirements(claim, op),
        onDeploy: (cardId, deployed) => this.deployCardUpdated(cardId, deployed),
        brought: (caller, events) => this.brought(caller, events),
        noteBrought: (request, events) => this.noteBrought(request, events),
        landStart: (job) => this.landWorker(job),
        nameOf: this.publicName,
      });
      const repoPlugin = githubPlugin({
        verify: { audiences: [origin], ownerIds: ["7"] },
        cards: sqlCards(sql),
        runs: { allow: () => {} },
        app: {
          resolveRepo: async (repo: string) => {
            github.onResolve?.();
            return { repo, repoId: "42", private: true, defaultBranch: "main" };
          },
          repoOfId: async (repoId: string) => ({ repo: "acme/shop", repoId, defaultBranch: "main" }),
        } as never,
        linked: (viewer) => linkedFor(loadGraph(sql), viewer, Date.now()),
        linkRepo: (id, data, who) => this.linkRepo(id, data, who),
        verifierOf: () => "token",
        recordChange: () => "change",
      });
      return [
        ...super.createPlugins(sql).filter(({ kind }) => kind !== "cf-app" && kind !== "github"),
        cloudflare,
        repoPlugin,
      ];
    }
    protected override deployBridge() {
      const bridge = super.deployBridge() as ConnectBridge;
      bridge.connected = () => !sites.offline;
      const update = bridge.update.bind(bridge);
      bridge.update = (...of) =>
        sites.updateWaits === null
          ? update(...of)
          : {
              why: "open",
              since: 1,
              count: sites.updateWaits.length,
              open: sites.updateWaits.map((jobId) => ({ jobId: jobId as never })),
            };
      const close = bridge.closeForUpdate.bind(bridge);
      bridge.closeForUpdate = (place, jobs) => {
        if (sites.updateWaits === null) return close(place, jobs);
        sites.calls.push(`closes ${jobs.join()}`);
        return !sites.gone;
      };
      if (sites.plugins) {
        let attachment = {
          phase: "v3",
          placeId: "box",
          version: "dev",
          plugins: sites.plugins,
          protocol: sites.protocol,
        };
        const socket = {
          readyState: WebSocket.OPEN,
          deserializeAttachment: () => attachment,
          serializeAttachment: (next: typeof attachment) => (attachment = next),
          send: (text: string) => void sites.sent.push(JSON.parse(text)),
        };
        Object.assign(bridge, {
          socketOf: () => (sites.gone ? null : { socket, attachment }),
          isSilent: () => false,
          report: () => ({
            protocol: "v3",
            connection: null,
            version: null,
            os: null,
            plugins: sites.plugins,
          }),
        });
      }
      bridge.sendJob = (_place, _id, { kind }) => {
        sites.calls.push(kind);
        return true;
      };
      bridge.call = async (_place, { op, input }) => {
        sites.calls.push(op);
        sites.inputs.push(input);
        if (sites.wait) await sites.wait;
        if (sites.fails) throw new PluginError("internal", "nft is missing");
        return op === "compose.remove" ? { removedRelease: sites.compose } : { records: [] };
      };
      if (sites.real) {
        delete (bridge as Partial<ConnectBridge>).call;
        Object.assign(bridge, {
          request: async (_place: string, build: (id: string) => unknown) => {
            if (sites.gone) throw new PluginError("offline", "The machine box is not connected.");
            sites.sent.push(build("x"));
            return { open: true, door: true, seconds: 3600 };
          },
        });
      }
      bridge.machineCall = async (_place, _card, name, _member, input) => {
        sites.calls.push(name);
        if (name === "site.data") {
          sites.inputs.push(input);
          return (input as { call: string }).call === "writeRow" ? { ok: true, row: null } : null;
        }
        if (name === "ssh-agent.identities") return { identities: sites.keys };
        if (name === "site.releases") return { staging: true, current: sites.current };
        if (name === "site.release_ready") return { ready: (input as { revision: string }).revision };
        if (name === "site.activate_release") return { ...(input as object), socket: "/site.sock" };
        if (name === "compose.retire_release") return { retired: (input as { release: string }).release };
        if (this.busy) throw new PluginError("internal", "box: invalid: an op on app " + CARD_BUSY);
        return { project: "app", release: sites.compose };
      };
      return bridge;
    }
    protected override startsWorkflows() {
      return github.configured;
    }
    protected override dispatchWorkflow(repoId: string, branch: string | null, allowed?: () => void) {
      // As the real one does: it looks up the installation first.
      github.onResolve?.();
      allowed?.();
      github.started.push(repoId);
      return Promise.resolve({
        repo: "acme/shop",
        branch: branch ?? "main",
        url: "https://github.com/acme/shop/actions",
      });
    }
    protected override workflowRun(_repoId: string, runId: string): WorkflowRun {
      const attempt = () => github.attempts.get(runId) ?? 1;
      return {
        read: async () => ({
          attempt: attempt(),
          ended: !github.running.has(runId),
          succeeded: false,
          conclusion: null,
        }),
        start: async () => {
          github.attempts.set(runId, attempt() + 1);
          github.started.push(runId);
          return true;
        },
        cancel: async () => {},
      };
    }
    /** The end of the connection that a machine talks to. */
    machine() {
      return this.deployBridge() as unknown as {
        sessions: { redeem(placeId: string, message: object, protocol: string): Promise<{ ok: boolean }> };
        jobReport(placeId: string, message: object): void;
        jobResult(attachment: object, message: object): void;
      };
    }
    works(on: boolean) {
      this.busy = on;
    }
    protected override identityActivation() {
      return {
        installation: "home",
        passkeyPolicyPossible: () => flags.passkeys,
        passkeyPolicyConfirmed: () => true,
        preparePolicy: async () => {
          if (flags.late) flags.passkeys = true;
        },
        runtime,
      };
    }
  }
  let map = new Integrated(state, settings);
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  const post = async (
    who: string,
    path: string,
    body: BodyInit | null,
    headers: Record<string, string> = {},
    method = "POST",
  ) =>
    unmarked(
      sql,
      who,
      path,
      await worker.fetch(
        new Request(origin + path, {
          method,
          ...(body === null ? {} : { body }),
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": await accessToken(
              "admin",
              who === "bot" ? { common_name: "bot-client" } : { email: who + "@example.com" },
              {
                issuedAt: Math.floor(Date.now() / 1000),
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              },
            ),
            // The CLI makes a new one for each call.
            "x-kitshn-request-id": crypto.randomUUID(),
            ...headers,
          },
        }),
        bindings,
      ),
    );
  /**
   * A page of kitshn with its live connection. `answers` says what the page does with each message that it gets, and its
   * answer goes back as the page would send it.
   */
  const connect = async (
    who: string,
    path: string,
    answers: (message: Record<string, unknown>) => object | null,
  ) => {
    const before = new Set(state.getWebSockets());
    const { webSocket: client } = await worker.fetch(
      new Request(origin + path, {
        headers: {
          upgrade: "websocket",
          "cf-access-jwt-assertion": await accessToken("admin", { email: who + "@example.com" }),
        },
      }),
      bindings,
    );
    if (!client) throw new Error("no live connection");
    const server = state.getWebSockets().find((each) => !before.has(each))!;
    client.accept();
    client.addEventListener("message", ({ data }) => {
      const answer = answers(JSON.parse(String(data)) as Record<string, unknown>);
      if (answer) void map.webSocketMessage(server, JSON.stringify(answer));
    });
    return client;
  };
  /** The page of a request to one person. */
  const page = async (who: string, id: string) => {
    const as = who === "bot" ? { common_name: "bot-client" } : { email: who + "@example.com" };
    const headers = { "cf-access-jwt-assertion": await accessToken("admin", as) };
    const path = "/api/asks/" + id;
    return unmarked(sql, who, path, await worker.fetch(new Request(origin + path, { headers }), bindings));
  };
  const op = async (who: string, name: string, input: unknown, body?: string): Promise<Answer> => {
    const answered = name === "ask.answer" ? await answersNew(who, input as OldAnswer) : null;
    return answered ?? send(who, name, input, body);
  };
  /**
   * A test about one approver says yes as the old page did. Where combined approvals are on, the request is a new one,
   * and the page of a login answers it. null: it is an old one, from before they were on.
   */
  type OldAnswer = { readonly askId: string; readonly answer: string };
  const answersNew = async (who: string, { askId, answer }: OldAnswer): Promise<Answer | null> => {
    const isNew = sql.exec("SELECT 1 FROM request_parents WHERE id=?", askId).toArray().length > 0;
    if (!isNew || !["approve", "deny"].includes(answer)) return null;
    const row = (await view(who, askId))?.rows.find(({ actions }) => actions.includes(answer as never));
    if (!row) return { ok: false, error: { code: "refused", message: "Not for them." } };
    const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: answer };
    const said = await identity<{ accepted?: true; error?: { reason: string } }>(who, "respond", {
      response,
    });
    return said.accepted
      ? { ok: true, data: {} }
      : { ok: false, error: { code: "refused", message: said.error?.reason ?? "" } };
  };
  const send = async (who: string, name: string, input: unknown, body?: string) =>
    (
      await post(
        who,
        "/op/" + name,
        body ?? JSON.stringify(input),
        body === undefined
          ? {}
          : { "x-kitshn-input": JSON.stringify(input), "content-length": String(body.length) },
      )
    ).json<Answer>();
  /** A person with a login of their own, as `kitshn` calls for them. `parent`: the request that they waited for. */
  const own = async (
    who: string,
    name: string,
    input: unknown,
    more: {
      body?: string;
      parent?: string;
      noAsk?: boolean;
      view?: string;
      /** Names the command, as the page and the command line do each time that they send it. */
      command?: string;
    } = {},
  ) => {
    await identity(who, "inbox", {});
    const response = await post(who, "/op/" + name, more.body ?? JSON.stringify(input), {
      ...logins.get(who),
      "Kitshn-Identity": "1",
      ...(more.noAsk ? { "X-Kitshn-No-Ask": "1" } : {}),
      ...(more.parent ? { "x-kitshn-request-parent": more.parent } : {}),
      ...(more.view ? { [VIEW_HEADER]: more.view } : {}),
      ...(more.command ? { [REQUEST_HEADER]: more.command } : {}),
      ...(more.body === undefined
        ? {}
        : { "x-kitshn-input": JSON.stringify(input), "content-length": String(more.body.length) }),
    });
    return { status: response.status, ...(await response.json<Answer>()) };
  };
  /** Sends what somebody read in the review of the map. */
  const confirm = async (who: string, review: unknown) => {
    await identity(who, "inbox", {});
    return confirmed(sql, review, (name, body) =>
      post(who, "/op/" + name, JSON.stringify(body), { ...logins.get(who), "Kitshn-Identity": "1" }),
    );
  };
  /** A tool of MCP. `signed`: with the login of the command line, as in `own`. */
  const mcp = async (who: string, name: string, input: unknown, signed = false) => {
    if (signed) await identity(who, "inbox", {});
    const params = { name, arguments: input };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    const login = signed ? { ...logins.get(who), "Kitshn-Identity": "1" } : {};
    return (await post(who, "/mcp", body, login)).json<{ error?: { message: string } }>();
  };
  const share = (requirements: readonly WireRequirement[], more: object = {}) =>
    changeIdentity(
      state.storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [{ ...full, id: "share", targetId: "garden", who: "bot", ...more, requirements }],
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  share(TWO);
  const shareAll = (wires: readonly { id: string; targetId: string; [more: string]: unknown }[]) =>
    changeIdentity(
      state.storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: wires.map((wire) => ("delete" in wire ? wire : { ...full, who: "bot", ...wire }) as never),
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  const trust = (providers: readonly object[]) =>
    changeIdentity(
      state.storage,
      {
        revision: identitySnapshot(sql).revision,
        trust: { defaultAgeMs: 600_000, providers: providers as never },
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  const logins = new Map<string, Record<string, string>>();
  async function identity<T>(who: string, path: string, body: unknown) {
    if (!logins.has(who)) {
      const login = await post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      logins.set(who, {
        "Kitshn-Login": (await login.json<{ handle: string }>()).handle,
        [CLIENT_HEADER]: `cli/${CLIENT_VERSION}`,
      });
    }
    const reviews = path === "sharing/review";
    const sent = JSON.stringify(reviews ? reviewOf(sql, body) : body);
    const answer = await (await post(who, "/api/identity/" + path, sent, logins.get(who))).json<object>();
    return (reviews ? withEdit(answer, body) : answer) as T;
  }
  /** A browser of this person: each call goes out as its page sends it, with the cookie and the login of the browser. */
  const browser = async (who: string) => {
    const page = { origin, "sec-fetch-site": "same-origin" };
    const opened = await post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }), page);
    const cookie = opened.headers.get("set-cookie")!.split(";")[0]!;
    return (path: string, { method = "GET", headers, body = null }: RequestInit = {}) =>
      post(who, path, body, { ...Object.fromEntries(new Headers(headers)), ...page, cookie }, method);
  };
  const view = async (who: string, id: string) =>
    (await identity<{ requests: RequestView[] }>(who, "inbox", { opened: id })).requests.find(
      (each) => each.id === id,
    );
  async function approve(who: string, id: string | undefined) {
    // Nobody says yes in the millisecond of the request, and kitshn often sends its call again only then.
    vi.setSystemTime(Date.now() + 1500);
    const seen = (await view(who, id!))!;
    const row = seen.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "approve" };
    return identity(who, "respond", { response });
  }
  /** Everybody whom this request asks says yes at the same moment. */
  const everybody = async (id: string | undefined) => {
    const asked = [];
    for (const who of ["owner", "jo"])
      if ((await view(who, id!))?.rows.some(({ actions }) => actions.includes("approve"))) asked.push(who);
    expect(asked, id).not.toEqual([]);
    await Promise.all(asked.map((who) => approve(who, id)));
  };
  const manifest = (files = FILES) => manifestOf(files, { hostnames: [] });
  const deploy = async (files = FILES, requestId?: string, who = "bot") =>
    op(who, "release.deploy", {
      cardId: "site",
      manifest: await manifest(files),
      ...(requestId === undefined ? {} : { requestId }),
    });
  const upload = async (revision: string, files = FILES, who = "bot") => {
    const answers: Answer[] = [];
    for (const [path, text] of Object.entries(files))
      answers.push(await op(who, "release.upload", { cardId: "site", revision, path }, text));
    return answers;
  };
  const activate = async (revision: string, files = FILES, who = "bot") =>
    op(who, "release.activate", { cardId: "site", revision, manifest: await manifest(files) });
  /** The steps of a release to any card, on the edge or on the machine. */
  const releaseOf = (cardId: string, more: object, files = FILES) => {
    const input = async () => ({ cardId, manifest: await manifestOf(files, { hostnames: [], ...more }) });
    return {
      deploy: async () => op("bot", "release.deploy", await input()),
      bundle: async (revision: string) =>
        op("bot", "release.bundle", { ...(await input()), revision, key: thumbprint }),
      upload: async (revision: string) => {
        for (const [path, text] of Object.entries(files))
          expect(await op("bot", "release.upload", { cardId, revision, path }, text)).toMatchObject({
            ok: true,
          });
      },
      activate: async (revision: string) => op("bot", "release.activate", { ...(await input()), revision }),
      /** kitshn sees that the address answers with the new version. */
      route: () =>
        sql.exec("UPDATE site_releases SET routed_at=? WHERE card_id=? AND current=1", Date.now(), cardId),
    };
  };
  const workerPlan = async (files = FILES, more: object = {}) => ({
    cardId: "api",
    module: "export default {}",
    assets: {
      files: (await manifest(files)).files.map(({ path, sha256 }) => ({
        path: "/" + path,
        sha256,
        size: files[path]!.length,
      })),
    },
    ...more,
  });
  const deployWorker = async (files = FILES, more: object = {}, who = "bot") =>
    op(who, "cf-app.deploy", await workerPlan(files, more));
  const uploadWorker = async (groups: readonly string[][], files = FILES, who = "bot") => {
    const { assets } = await workerPlan(files);
    for (const group of groups) {
      const parts = group.map((path) => {
        const { sha256, size } = assets.files.find((file) => file.path === path)!;
        return (
          JSON.stringify({ sha256, size, type: "text/html; charset=utf-8" }) + "\n" + files[path.slice(1)]!
        );
      });
      expect(await op(who, "cf-app.assets_upload", { cardId: "api" }, parts.join(""))).toMatchObject({
        ok: true,
      });
    }
  };
  const session = await newSessionKey();
  const thumbprint = await jwkThumbprint(await exportSessionJwk(session.publicKey));
  const deployApp = async (digest = "a", bundle: object = {}, more: object = {}) =>
    op("bot", "deploy.start", {
      cardId: "app",
      key: thumbprint,
      hostnames: ["app.example.com"],
      bundle: {
        file: "compose.yaml",
        port: null,
        environment: "production",
        recipeKey: "app",
        dump: null,
        files: { count: 1, digest: digest.repeat(64) },
        envNames: ["TOKEN"],
        ...bundle,
      },
      ...more,
    });
  /** What the machine of the app sends: the Session of a Pass opens, and the Job starts or ends. */
  let machine = map.machine();
  const opens = async (grant: { pass: string; jobId: string }, protocol: string = V3_PROTOCOL) => {
    const nonce = crypto.randomUUID();
    const proof = await proveSession(session, {
      passId: grant.pass,
      jobId: grant.jobId,
      placeId: "box",
      nonce,
    });
    return machine.sessions.redeem("box", { passId: grant.pass, nonce, proof }, protocol);
  };
  /** The machine connects with a daemon that started anew. */
  const boots = (id: string) =>
    (machine as unknown as { booted(place: string, boot: string): void }).booted("box", id);
  const report = (jobId: string, event: { kind: string; [more: string]: unknown }) => {
    map.works(event.kind === "start");
    machine.jobReport("box", { type: "job-report", jobId, event });
  };
  const readsOf = (work: () => void) => {
    const { storage } = (map as unknown as { ctx: { storage: DurableObjectStorage } }).ctx;
    const plainSql = Object.getOwnPropertyDescriptor(storage, "sql");
    const { sql: value, cost } = trackSql(storage.sql);
    Object.defineProperty(storage, "sql", { value, configurable: true, enumerable: true });
    try {
      work();
    } finally {
      if (plainSql) Object.defineProperty(storage, "sql", plainSql);
      else Reflect.deleteProperty(storage, "sql");
    }
    return cost().rowsRead;
  };
  const events = () => (map as unknown as { events(): EventEngine }).events();
  /** A workflow run of acme/shop deploys, or makes another call. */
  const run = async (runId: string, files = FILES, other?: { name: string; input: object }) => {
    const caller = {
      verifier: "repo",
      externalId: "acme/shop",
      preview: false,
      passkey: false,
      oidcRepoId: "777",
      oidcRunId: runId,
      oidcRunAttempt: String(github.attempts.get(runId) ?? 1),
      oidcEvent: "push",
      oidcRef: "refs/heads/main",
      oidcActor: "owner",
      oidcOwner: "acme",
    };
    const response = await map.fetch(
      new Request(origin + "/op/" + (other?.name ?? "release.deploy"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CALLER_HEADER]: JSON.stringify(caller),
          "x-kitshn-request-id": crypto.randomUUID(),
        },
        body: JSON.stringify(
          other?.input ?? { cardId: "site", requestId: "github-" + runId, manifest: await manifest(files) },
        ),
      }),
    );
    return response.json<Answer>();
  };
  /** A caller as the edge proved it, or one that kitshn makes itself, such as a button of a Site. */
  const as = async (caller: object, name: string, input: unknown): Promise<Answer> => {
    if ("memberId" in caller) {
      const kernel = map as unknown as {
        runOperation(...call: unknown[]): Promise<{ result: Answer }>;
      };
      const ask = { intent: null, requestedDuration: "once", labels: null, noAsk: false };
      return (
        await kernel.runOperation(
          { passkey: false, preview: false, plugin: null, ask, ...caller },
          name,
          input,
          null,
        )
      ).result;
    }
    const response = await map.fetch(
      new Request(origin + "/op/" + name, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CALLER_HEADER]: JSON.stringify({ preview: false, passkey: false, ...caller }),
          "x-kitshn-request-id": crypto.randomUUID(),
        },
        body: JSON.stringify(input),
      }),
    );
    return response.json<Answer>();
  };
  /** A call of the page of kitshn. `view`: the view through which somebody acts there. */
  const onPage = async (
    who: string,
    view: string | null,
    path: string,
    body: unknown,
    { method = "POST", passkey = false, more = {} as Record<string, string> } = {},
  ): Promise<{ status: number } & Answer> => {
    const at = passkey ? path.replace("/op/", "/op/passkey/") : path;
    const headers = {
      origin,
      ...(view === null ? {} : { [VIEW_HEADER]: view }),
      ...more,
      ...(passkey
        ? { "cf-access-jwt-assertion": await accessToken("step", { email: who + "@example.com" }) }
        : {}),
    };
    const text = body === undefined ? null : JSON.stringify(body);
    const response = await post(who, at, text, headers, method);
    return { status: response.status, ...(await response.json<Answer>()) };
  };
  return {
    as,
    kernel: () => map,
    sql,
    onPage,
    connect,
    browser,
    told,
    flags,
    workers,
    sites,
    storage: state.storage,
    newLogin: (who: string) => logins.delete(who),
    failNextCertificate: () =>
      vi
        .spyOn(map as unknown as { sshCa(): Promise<unknown> }, "sshCa")
        .mockRejectedValueOnce(new Error("signer unavailable")),
    sessionHolds: (on: string | RunsOn, at: number) =>
      (machine.sessions as unknown as { holds: Holds }).holds(typeof on === "string" ? allOf(on) : on, at),
    awake,
    unguarded,
    /** "Approve once", where a yes could last. */
    approveOnce: async (who: string, askId: string) => {
      const row = (await view(who, askId))!.rows.find(({ actions }) => actions.includes("approve"))!;
      const response = {
        requestId: askId,
        rowId: row.id,
        nonce: row.nonce,
        action: "approve",
        without: "shares",
      };
      expect(await identity(who, "respond", { response })).toEqual({ accepted: true });
    },
    shareAll,
    trust,
    identity,
    releaseOf,
    deployApp,
    thumbprint,
    opens,
    report,
    boots,
    finishBackup: (id: string, ok: boolean) =>
      machine.jobResult(
        { placeId: "box" },
        { type: "jobResult", id: Number(id), result: { ok, output: "done" } },
      ),
    workerPlan,
    deployWorker,
    uploadWorker,
    github,
    run,
    /** What the next version does with this database. */
    update: () => {
      sql.exec("UPDATE meta SET value='older' WHERE key='v3_additions'");
      migrateV3(state.storage);
    },
    /** The alarm runs, and kitshn is done with each run that is due. */
    settle: async () => {
      await map.alarm();
      await background.done();
      expect(sql.exec("SELECT 1 FROM run_restarts WHERE due<=?", Date.now()).toArray().length).toBe(0);
    },
    share,
    post,
    page,
    own,
    confirm,
    mcp,
    unshare: () =>
      changeIdentity(
        state.storage,
        { revision: identitySnapshot(sql).revision, wires: [{ id: "share", delete: true }] },
        { extendedWrites: true, supported: () => true, authorize: () => true },
      ),
    shareWith: (who: string, more: object = {}) =>
      putWire(sql, {
        ...plain,
        id: "to-" + who,
        targetKind: "card",
        targetId: "site",
        who,
        level: "use",
        ...more,
      }),
    /** An ordinary share of a Room for one person. */
    grant: (targetId: string, who: string, more: object = {}) =>
      putWire(sql, { ...plain, id: `${targetId}-${who}`, targetId, who, ...more }),
    /** kitshn restarts, and a message of the machine wakes it. */
    restart: (more: Partial<V3Env> = {}) => {
      map = new Integrated(state, { ...settings, ...more });
      machine = map.machine();
    },
    /** kim owns kitshn instead of the owner. */
    dropOwner: () => putWire(sql, { ...plain, id: "admin", targetId: KITSHN_ROOM_ID, who: "kim" }),
    cameOnline: (placeId: string) =>
      (map as unknown as { machineCameOnline(placeId: string, connected: boolean): void }).machineCameOnline(
        placeId,
        true,
      ),
    /** What every change of the map does. */
    /** The grants go to the machine, as they do after each change. */
    push: () => {
      const bridge = (map as unknown as { bridge(): never }).bridge() as {
        socketOf(place: string): { socket: unknown };
        pushTo(socket: unknown, graph: unknown, now: number): Promise<void>;
      };
      return bridge.pushTo(bridge.socketOf("box").socket, externalFacts(sql), Date.now());
    },
    /** Counts how often kitshn plans to repair Cloudflare, because other addresses are open. */
    repairs: () => vi.spyOn(map as unknown as { exposuresChanged(): Promise<void> }, "exposuresChanged"),
    /** The machine says what its plugin exposes. */
    reports: (plugin: string, exposures: readonly object[]) => {
      const bridge = (map as unknown as { bridge(): never }).bridge() as {
        socketOf(place: string): { socket: unknown; attachment: unknown };
        exposures(...of: unknown[]): void;
      };
      const { socket, attachment } = bridge.socketOf("box");
      bridge.exposures(socket, attachment, exposures, loadGraph(sql), plugin);
    },
    /** What opens a port in the bridge. */
    doorSessions: () =>
      (
        map as unknown as { deployBridge(): { sessions: { opens: (...a: unknown[]) => number } } }
      ).deployBridge().sessions,
    doorCall: (message: object) =>
      (map as unknown as { deployBridge(): ConnectBridge })
        .deployBridge()
        .call("box" as never, message as never),
    /** The alarm finds each Action whose time has come, and somebody calls the address of a webhook. */
    ticks: () => map.runActionSchedules(Date.now()),
    hook: (cardId: string, action: string) =>
      runWebhook(
        (map as unknown as { scheduleDeps(): Parameters<typeof runWebhook>[0] }).scheduleDeps(),
        cardId as never,
        action,
        Date.now(),
      ),
    changed: () => map.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]),
    /** The rows that kitshn reads after a change, to find what nobody stands by any more. */
    readsToEnd: () => readsOf(() => void (map as unknown as { endLooks(): boolean }).endLooks()),
    readsOf,
    events,
    /** What the pages of a Site and its queue ask kitshn at each call. */
    site: () => map,
    /** The rows of one call. What earlier calls left running, such as the copy of the public pages, ends first. */
    costOf: async (work: () => unknown) => {
      await background.done();
      const { storage } = (map as unknown as { ctx: { storage: DurableObjectStorage } }).ctx;
      const plainSql = Object.getOwnPropertyDescriptor(storage, "sql");
      const { sql: value, cost } = trackSql(storage.sql);
      Object.defineProperty(storage, "sql", { value, configurable: true, enumerable: true });
      try {
        await work();
      } finally {
        if (plainSql) Object.defineProperty(storage, "sql", plainSql);
        else Reflect.deleteProperty(storage, "sql");
      }
      return cost();
    },
    /** Whether the people of a request still stand by it, as kitshn asks right before a start. */
    holds: (id: string, at: number) =>
      (
        map as unknown as {
          deployRequests(any: "any"): { holds: Holds } | null;
        }
      )
        .deployRequests("any")
        ?.holds(allOf(id), at) === true,
    /** kitshn hears an event, and a machine works on one. */
    hears: (event: object) => {
      const all = { v: 1, time: Date.now(), seq: 0, causationId: null, depth: 0, source: "test", ...event };
      return events().publish(loadGraph(sql), all as never, Date.now(), () => !sites.gone);
    },
    pause: (on: boolean) => putMeta(sql, PAUSE_MODE_KEY, on ? "pause" : "off"),
    op,
    view,
    approve,
    deploy,
    upload,
    activate,
    everybody,
    /** Asks, and everybody approves at the same moment. */
    approved: async (files = FILES, requestId?: string) => {
      const { askId } = await deploy(files, requestId);
      await everybody(askId);
      return askId!;
    },
    /** What the page of each request says. The first ones are from before combined approvals were on. */
    asks: () =>
      sql
        .exec<{ id: string; spec: string }>(
          `SELECT id, spec FROM asks UNION ALL
            SELECT parent, json_extract(projection,'$.review.spec') FROM request_operation_refs`,
        )
        .toArray()
        .map(({ id, spec }) => ({ id, ...(JSON.parse(spec) as { effects: string[]; kinds: string[] }) })),
    rows: () => sql.exec("SELECT revision FROM site_releases WHERE caller='bot'").toArray().length,
    live: () =>
      sql.exec("SELECT revision FROM site_heads WHERE card_id='site'").toArray()[0]?.["revision"] ?? null,
    requests: () =>
      sql
        .exec("SELECT closed FROM request_parents")
        .toArray()
        .map((row) => row["closed"]),
    askKey: (): Promise<Uint8Array<ArrayBuffer>> =>
      (map as unknown as { askKey(): Promise<Uint8Array<ArrayBuffer>> }).askKey(),
    /** What the alarm deletes of requests that are over. */
    sweeps: () => {
      type Requests = { nextDue(): number | null; sweep(): unknown };
      const { requests } = (
        map as unknown as { identityRuntime(): { requests: Requests } }
      ).identityRuntime();
      const due = requests.nextDue();
      if (due === null || due > Date.now()) return;
      requests.sweep();
      // Else the alarm would come again at once, for ever.
      expect(requests.nextDue() ?? Infinity).toBeGreaterThan(Date.now());
    },
    /** What the map started and did not wait for is done. */
    done: () => background.done(),
    advance: (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    },
  };
}

const inside =
  (mark?: string, before?: (storage: DurableObjectStorage) => Promise<void>) =>
  (name: string, test: (f: Fixture) => Promise<void>) =>
    it(name, () =>
      runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_object, state) =>
        test(await fixture(state, mark, before)),
      ),
    );
export const scenario = inside();
/** The same rows on the database of an older kitshn, which `before` makes. */
export const scenarioOn = (before: (storage: DurableObjectStorage) => Promise<void>) => inside(MARK, before);
/** Without an address in the names, for a test of the words that an owner reads. */
export const plainScenario = inside("");

export const HOUR = 60 * 60 * 1000;

export const DAY = 24 * HOUR;

export const asks = { ok: false, askId: expect.any(String) };

export const opens = async (f: Fixture) =>
  f.op("bot", "release.deploy", {
    cardId: "site",
    manifest: await manifestOf(FILES, { hostnames: [], active: { uploads: { enabled: true } } }),
  });

export const both = async (f: Fixture, askId: string | undefined) => {
  for (const who of ["owner", "jo"]) await f.approve(who, askId);
};

export const byRun = (name: string, test: (f: Fixture) => Promise<void>) =>
  scenario(name, async (f) => {
    f.share(TWO, { who: "shop" });
    await test(f);
  });

export const outcomes = (f: Fixture) =>
  f.sql
    .exec("SELECT outcome FROM request_receipts ORDER BY rowid")
    .toArray()
    .map((row) => row["outcome"]);

/** Everything that the object keeps, except the values themselves. */
export const kept = (f: Fixture) =>
  f.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name <> 'values'",
    )
    .toArray()
    .map(({ name }) => name + JSON.stringify(f.sql.exec(`SELECT * FROM "${name}"`).toArray()))
    .join("\n");

/** The call asks both, runs once after them, and then asks again. */
export const once = async (
  f: Fixture,
  name: string,
  input: object,
  page: RegExp,
  more: { body?: string } = {},
) => {
  const send = () => f.op("bot", name, input, more.body);
  const asked = await send();
  expect(asked, name).toMatchObject({ ...asks, identityRequest: true });
  const seen = await f.view("jo", asked.askId!);
  expect([seen!.text, ...seen!.effects].join("\n"), name).toMatch(page);
  await f.approve("owner", asked.askId);
  expect((await send()).askId, name).toBe(asked.askId);
  await f.approve("jo", asked.askId);
  const done = await send();
  expect(done, name + JSON.stringify(done)).toMatchObject({ ok: true });
  const again = await send();
  // Sent once more it does nothing, or asks anew.
  expect(again.ok && again.data.changeId !== "0", name).toBe(false);
  expect(again.askId, name).not.toBe(asked.askId);
  return done;
};

export const run = ["npm", "run", "x"];

export const command = { title: "X", level: "control", run };

/** Each kind of caller, and what becomes of its detached command. A kind without an entry does not compile. */
export type Kind = CallerVerifier | "site button";

export const REPO = {
  verifier: "repo",
  externalId: "acme/shop",
  oidcRepoId: "777",
  oidcRunId: "1",
  oidcRunAttempt: "1",
  oidcEvent: "push",
  oidcRef: "refs/heads/main",
  oidcActor: "owner",
  oidcOwner: "acme",
};

export const CALLERS: Record<Kind, { who: string; outcome: "starts" | "refused" | "asks"; as?: object }> = {
  person: { who: "kim", outcome: "starts" },
  token: { who: "bot", outcome: "starts", as: { verifier: "token", externalId: "bot-client" } },
  place: { who: "studio", outcome: "starts", as: { verifier: "token", externalId: "studio.access" } },
  repo: { who: "shop", outcome: "starts", as: REPO },
  // Nobody can answer a visitor later, and a connected client has no commands.
  everyone: { who: "everyone", outcome: "refused", as: { verifier: "everyone", externalId: "everyone" } },
  oauth: { who: "client", outcome: "refused", as: { verifier: "oauth", externalId: "client" } },
  // Its page sends it again (`v3-buttons-ask.test.ts`), so it does not start without its button.
  "site button": {
    who: "kim",
    outcome: "asks",
    as: { memberId: "kim", siteButton: { cardId: "tool", grantedBy: "owner" } },
  },
};

/** The machine "box" with a computer of its own, and an Action on it. */
export const machineOf = (f: Fixture, clientId = "studio.access") => {
  const key = { kind: "public", publicKey: "x", fingerprint: "y" };
  const place = { machine: { clientId, key } } as JsonObject;
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place } }));
  putCard(
    f.sql,
    card("tool", { roomId: "garden", placeId: "box", capabilities: { actions: { x: command } } as never }),
  );
  putMember(f.sql, { kind: "leaf", id: "studio", verifier: "place", externalId: "box", body: {} });
};

export const send = (f: Fixture, { who, as }: (typeof CALLERS)[Kind]) => {
  const input = { cardId: "tool", action: "x", detach: true };
  return as ? f.as(as, "action.run", input) : f.own(who, "action.run", input);
};

export const changes: Record<string, { kind: Kind; change: (f: Fixture) => void }> = {
  "another computer is the machine": { kind: "place", change: (f) => machineOf(f, "other.access") },
  "another token is the agent": {
    kind: "token",
    change: (f) =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "other-client", body: {} }),
  },
};

export const RECIPE = {
  source: { commit: "abc1234", sha256: "f".repeat(64) },
  inputs: {
    zone: "example.com",
    zones: ["example.com"],
    repo: { owner: "acme", name: "shop", slug: "shop" },
  },
  apps: { app: { env: {} } },
  cards: { app: "shop" },
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Only the alarm of the object under test runs, when the test asks for it. The one behind it wakes for the alarm that it
// left, also when its test is over, and a thousand of those slow down the tests that still run.
// oxlint-disable-next-line typescript/unbound-method
const { alarm } = ProductionKitshnV3.prototype;

ProductionKitshnV3.prototype.alarm = async function (this: ProductionKitshnV3) {
  if (this.constructor !== ProductionKitshnV3) await alarm.call(this);
};

/** Kim proves with a passkey on the page of a request that it is them. */
export async function kimVerifies(f: Fixture, id: string) {
  const row = (await f.view("kim", id))!.rows.find((r) => r.actions.includes("verify"))!;
  const verify = {
    purpose: "access",
    response: { requestId: id, rowId: row.id, nonce: row.nonce, action: "verify" },
  };
  const browser = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }), {
    origin,
  });
  const headers = { origin, cookie: browser.headers.get("set-cookie")!.split(";")[0]! };
  const challenge = await f.post("kim", "/api/identity/challenge", JSON.stringify(verify), headers);
  const { nonce } = await challenge.json<{ nonce: string }>();
  const verified = await f.post("kim", "/op/passkey/identity/respond", JSON.stringify({ ...verify, nonce }), {
    ...headers,
    "cf-access-jwt-assertion": await accessToken("step", { email: "kim@example.com" }),
  });
  expect(await verified.json()).toMatchObject({ accepted: true });
}

/** Says yes as the page does: where the request wants a passkey for it, that comes first. */
export async function approvesAsPage(f: Fixture, who: string, id: string) {
  // As in `approve`.
  vi.setSystemTime(Date.now() + 1500);
  const row = (await f.view(who, id))!.rows.find((r) => r.actions.includes("approve"))!;
  const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "approve" };
  const opened = await f.post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }), { origin });
  const headers = { origin, cookie: opened.headers.get("set-cookie")!.split(";")[0]! };
  const send = async (path: string, body: object, more: object = {}) =>
    (await f.post(who, path, JSON.stringify(body), { ...headers, ...more })).json<any>();
  const { requirements } = await send("/api/identity/requirements", { response });
  if (requirements?.length > 0) {
    const proof = { purpose: "access", response, requirement: requirements[0].id };
    const { nonce } = await send("/api/identity/challenge", proof);
    const step = await accessToken("step", { email: `${who}@example.com` });
    await send("/op/passkey/identity/respond", { ...proof, nonce }, { "cf-access-jwt-assertion": step });
  }
  const answer = await send("/api/identity/respond", { response });
  expect(answer, JSON.stringify(answer)).toMatchObject({ accepted: true });
}
