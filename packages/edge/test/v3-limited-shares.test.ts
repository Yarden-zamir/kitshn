// What a share does for every operation when only combined approvals can check its requirements. Each operation either
// asks through combined approvals, or is in the list of what is refused, or never depends on a share. A new operation
// fails here until one of them holds.
import {
  deployOperations,
  kernelRequirements,
  LEADS_TO_EVERYTHING,
  OPERATION_LEVELS,
  mapOperations,
  notAsked,
  unseenApprover,
  KITSHN_ROOM_ID,
  type MemberId,
  type WireRequirement,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { generateKeyPair, SignJWT } from "jose";
import { expect, it } from "vitest";
import { inputs, samples, subscription } from "./op-inputs.ts";
import { contracts } from "../scripts/operations.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { NO_ASK_HINT, runOp, type Caller, type OpOutcome, type PluginRun } from "../src/v3/kernel/op.ts";
import { deployRequests } from "../src/v3/kernel/operation-requests.ts";
import { Sessions } from "../src/v3/identity/session.ts";
import { policyAccess } from "../src/v3/kernel/introspect.ts";
import { OWN_SHARES } from "../src/v3/kernel/passes.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { onCard, PluginError, type Need, type PluginOp } from "../src/v3/plugins/contract.ts";
import { createRegistry, type Registry } from "../src/v3/plugins/registry.ts";
import type { V3Env } from "../src/v3/worker.ts";

const now = Date.now();
const HOLDS = "You hold a share here";
/** What kitshn says for a line of the list. */
const limitOf = (op: string) => {
  const { what, why } = notAsked(op)!;
  return `${HOLDS}, but with its requirements kitshn refuses ${what}: ${why}. Nobody was asked.`;
};
const CANNOT_ASK = `${HOLDS}, but this call cannot ask for its approvals.`;
const ASKS = `${CANNOT_ASK} Make this change in the map.`;
const approval = (id: string) => ({ kind: "approval", memberId: id as MemberId, self: true }) as const;
const verification = (maxAgeMs: number | null, ...methods: string[]) =>
  ({ kind: "verification", methods, maxAgeMs }) as const;
const TWO = [approval("jo"), approval("owner")];

const OWN_APP = "finds only what the caller connects or connected, or manages";
const OWN_CONNECTION = "finds only a connection of the caller";
const OWN_ASK = "finds only an Ask that the caller made or answers";
const MACHINE = "takes only the service token of a machine";
const UNATTENDED = "runs later, so it can never collect approvals";
const IN_PERSON = "takes only an owner in person, whatever anybody shared";
const UNSEEN = "never tells that a subscription of somebody else exists";
/** The operations that no share refuses, with the reason. A listed operation that a share does refuse fails too. */
const WITHOUT_SHARE: Record<string, string> = {
  "client.propose": OWN_CONNECTION,
  "client.status": OWN_CONNECTION,
  "client.disconnect": OWN_CONNECTION,
  "client.review": OWN_CONNECTION,
  "client.preview": OWN_CONNECTION,
  "client.grant": OWN_CONNECTION,
  "client.revoke": OWN_CONNECTION,
  "ask.answer": OWN_ASK,
  "ask.cancel": OWN_ASK,
  "ask.read": OWN_ASK,
  "command.status": "finds only a call of the caller",
  "events.publish": MACHINE,
  "deliveries.claim": MACHINE,
  "deliveries.heartbeat": MACHINE,
  "deliveries.credentials": MACHINE,
  "deliveries.report": MACHINE,
  "deliveries.stopped": MACHINE,
  "deliveries.complete": MACHINE,
  "deliveries.list": UNSEEN,
  "deliveries.replay": UNSEEN,
  "deliveries.cancel": UNSEEN,
  "subscriptions.list": UNSEEN,
  "subscriptions.update": UNSEEN,
  "subscriptions.delete": UNSEEN,
  "subscriptions.end": UNSEEN,
  "subscriptions.create": UNATTENDED,
  "subscriptions.replace": UNATTENDED,
  "state.readiness": "reads what the caller may see",
  "copies.list": IN_PERSON,
  "copies.make": IN_PERSON,
  "copies.read": IN_PERSON,
  "copies.recovery_key": IN_PERSON,
  "copies.returned": IN_PERSON,
  "copies.machines": IN_PERSON,
  "copies.keep_on": IN_PERSON,
  "oauth.review": OWN_APP,
  "oauth.grant": OWN_APP,
  "oauth.deny": OWN_APP,
  "oauth.list": OWN_APP,
  "oauth.disconnect": OWN_APP,
};

/** The plugin operations that ask. `v3-two-approvals-*.test.ts` send them to two people, except the ones of GitHub. */
const PLUGIN_ASKS = [
  "site.go_back",
  "site.undo_go_back",
  ...["secrets", "values"].flatMap((kind) => [kind + ".read", kind + ".set", kind + ".delete"]),
  "secrets.inject",
  "secrets.list",
  "stores.env",
  "stores.set_bindings",
  "actions.configure",
  "files.delete",
  "files.drop_offline",
  ...["configure", "issue_token", "revoke_token"].map((name) => "proxy." + name),
  "ports.set",
  "ports.remove",
  "backup.run",
  "backup.restore",
  ...["restart", "rollback", "remove"].map((name) => "compose." + name),
  ...["start", "stop", "remove"].map((name) => "service." + name),
  "site.rollback",
  "site.remove",
  "cf-app.teardown",
  // It belongs to a deploy, and none started.
  "cf-app.assets_upload",
  "deploy.redeploy",
  "deploy.recipe_save",
  "site.releases",
  "ssh-agent.identities",
  "github.resolve_repo",
  "plugins.list",
  "identity.status",
  "diagnostics.set_plan",
  "oauth.set",
  "place.update",
  "device.invite",
  "device.revoke",
  "exec.run",
  "exec.forward",
  ...["link_repo", "mint_token", "set_check_run", "dispatch", "rerun_on_allow", "delete_run_logs"].map(
    (name) => "github." + name,
  ),
  ...["configure", "import", "kv_set", "kv_patch", "kv_delete", "rows_mutate", "upload_add"].map(
    (name) => "site." + name,
  ),
  "site.replay",
  "site.approvals",
  "site.block_visitor",
  "site.unblock_visitor",
  "site.sql",
  "site.export",
  "site.upload_read",
  "proxy.list_tokens",
  "backup.list",
  "actions.schedules",
  "actions.webhook_token",
  "beam.send",
  "localhost.stop",
  "ports.open_door",
  "localhost.share",
  // The key asks, and a signature runs on its approvals.
  "exec.ssh_key",
  "ssh-agent.sign",
  "service.publish",
  "service.apply",
  ...["write", "read", "clear"].map((name) => "clipboard." + name),
];

/** Reads that need no share, and show what the shares of the caller show. Here their handler refuses on purpose. */
const SHOWS_WHAT_ONE_SEES = [
  "secrets.names",
  "deploy.context",
  "deploy.recipe_read",
  "deploy.recipe_list",
  "state.access",
  "state.read",
];
/** Its refusal must not answer "sharing" to a person who just tried to share. */
const ASK_OWNER = `${HOLDS}, but it cannot add a person to kitshn. Ask an owner to share this.`;
const OWN_REASON: Record<string, string> = {
  "wire.share": ASK_OWNER,
  // The card is on the map of the caller, who learns that it has no such Action.
  "action.run": "has no Action restart",
  "jobs.stop": "has no Job j1",
  "jobs.attach": "has no Job j1",
  "exec.ssh": "The SSH public key",
  "ports.connect": "is no port workload",
};

function setup(storage: DurableObjectStorage, on = true) {
  const { sql } = storage;
  migrateV3(storage, "activate-identity");
  if (on) putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  for (const id of ["owner", "sam", "jo", "alice"])
    putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id + "@example.com", body: {} });
  for (const id of ["r1", "r2"]) putRoom(sql, { id, name: id, parentRoomId: null });
  putRoom(sql, { id: "f1", name: "f1", parentRoomId: "r1" });
  for (const id of ["c1", "entry"]) putCard(sql, card(id, { roomId: "r1" }));
  putCard(sql, card("m1", { roomId: "r1", capabilities: { place: {} } }));
  const admin = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ops: null } as const;
  putWire(sql, { ...admin, id: "admin", who: "owner", endsAt: null, asks: null, needsPasskey: false });
  const share = (requirements: readonly WireRequirement[], scope: object = {}) =>
    changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [
          {
            ...admin,
            endsAt: null,
            id: "share",
            who: "sam" as MemberId,
            ...scope,
            requirements,
          },
        ],
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  const unshare = () =>
    changeIdentity(
      storage,
      { revision: identitySnapshot(sql).revision, wires: [{ id: "share", delete: true }] },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  return { share, unshare };
}

/**
 * The contracts of every operation with input that needs no decoding, so a new operation needs a sample here only when
 * its requirements read more than a card. A handler refuses as `release.deploy` does, with a reason of its own.
 */
function looseRegistry(storage: DurableObjectStorage): Registry {
  const { adapters } = contracts(storage);
  const { prepare, ...registry } = createRegistry([]);
  const plugins = Object.entries(adapters) as unknown as [string, PluginOp][];
  // Only a Site with data has a time to go back to. `v3-go-back-asks.test.ts` asks with a real one.
  const time = { already: () => null, oneTimeReview: () => [] };
  const ops = new Map(
    plugins.map(([name, op]) => [name, { name, op: op.already ? { ...op, ...time } : op }]),
  );
  return {
    ...registry,
    ops,
    prepare(name, input) {
      const { op } = ops.get(name) ?? prepare(name, input);
      // The Worker takes the target of a machine operation from its level, like `onCard`.
      const needs: readonly Need[] = (op.requires ?? onCard(op.level).requires)(input as never);
      return {
        name,
        op,
        input,
        requirements: needs.map((need) => ({ ...need, op: need.op === undefined ? name : need.op })),
      };
    },
    run: () => Promise.reject(new PluginError("refused", "The handler has a reason of its own.")),
  };
}

const runtime = {
  exec: {
    zone: "example.com",
    host: "kit.example.com",
    connected: () => true,
    osUser: () => "kitshn",
    sshCertificate: async () => "cert",
    update: () => ({ why: "open", since: 1, count: 1, open: [{ jobId: "j1" }] }),
    closeForUpdate: () => true,
  },
  stats: { connected: () => true, stats: async () => ({}) },
  events: { engine: { subscription: () => null, delivery: () => null, allSubscriptions: () => [] } },
} as unknown as Pick<PluginRun, "exec" | "stats" | "events">;

const call = (
  storage: DurableObjectStorage,
  name: string,
  input: unknown,
  who = "sam",
  ask = NO_ASK_HINT,
  {
    login,
    oidcPr,
    wrongRef,
    ...plugins
  }: Partial<PluginRun> & Pick<Caller, "login" | "oidcPr" | "wrongRef"> = {},
): Promise<OpOutcome> =>
  runOp(
    storage,
    {
      memberId: who as MemberId,
      plugin: null,
      preview: oidcPr !== undefined,
      ask,
      passkey: false,
      ...(login && { login }),
      ...(oidcPr !== undefined && { oidcPr }),
      ...(wrongRef && { wrongRef }),
    },
    name,
    input,
    now,
    {
      requestId: crypto.randomUUID(),
      askKey: new Uint8Array(32),
      registry: looseRegistry(storage),
      body: null,
      publish: () => {},
      joinsMachines: true,
      ...runtime,
      ...plugins,
    },
  );
const reason = ({ result }: OpOutcome) => (!result.ok && "error" in result ? result.error.message : "");

const inside = (name: string, test: (storage: DurableObjectStorage) => Promise<void>) =>
  it(name, () =>
    runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), (_, state) =>
      test(state.storage),
    ),
  );
/** The refusal of every operation for the holder of the share. */
async function everyRefusal(storage: DurableObjectStorage, plugins: Partial<PluginRun> = {}) {
  // Undo needs a change that exists.
  const { result } = await call(storage, "room.rename", { roomId: "r2", name: "Shed" }, "owner");
  if (!result.ok) throw new Error(JSON.stringify(result));
  const { changeId } = result.data as { changeId: string };
  const all = { ...inputs, "change.undo": { changeId } };
  const refusals = new Map<string, string>();
  for (const name of Object.keys(contracts(storage).all))
    refusals.set(
      name,
      reason(
        await call(
          storage,
          name,
          all[name as keyof typeof all] ?? { cardId: "c1" },
          "sam",
          NO_ASK_HINT,
          plugins,
        ),
      ),
    );
  return refusals;
}

inside("every operation asks, says why a limited share refuses it, or needs no share", async (storage) => {
  const { share } = setup(storage);
  share(TWO);
  const refusals = await everyRefusal(storage);
  const asks: readonly string[] = [
    ...mapOperations,
    "wire.set",
    "wire.delete",
    "machine.join",
    ...PLUGIN_ASKS,
    ...SHOWS_WHAT_ONE_SEES,
  ];
  const unexplained = [...refusals].filter(([name, message]) => {
    if (Object.hasOwn(WITHOUT_SHARE, name)) return message.includes(HOLDS);
    if (Object.hasOwn(OWN_REASON, name)) return !message.includes(OWN_REASON[name]!);
    // A deploy asks by itself, so no step of it blames the share.
    if (name.startsWith("release.") || deployOperations.some((op) => op === name))
      return notAsked(name) !== undefined || message.includes(HOLDS);
    // A pull request asks for these itself (`v3-preview-asks.test.ts`).
    if (name.startsWith("deploy.preview_")) return !message.includes(CANNOT_ASK);
    return notAsked(name)
      ? !message.includes(limitOf(name))
      : !asks.includes(name) || !message.includes(CANNOT_ASK);
  });
  expect(unexplained).toEqual([]);
  expect(Object.keys(WITHOUT_SHARE).filter((name) => !refusals.has(name))).toEqual([]);
});

inside("a pull request run uses only its own preview, with every operation", async (storage) => {
  setup(storage);
  const { sql } = storage;
  const link = { relation: "preview_of", toCardId: "c1", config: { pr: 42 } } as const;
  // `action.run` and `ports.connect` look at the app before they ask.
  const app = {
    roomId: "r1",
    placeId: "m1",
    capabilities: {
      workload: { driver: "port", port: 8080, protocol: "http" },
      actions: { restart: { title: "Restart", level: "use", run: ["true"] } },
    },
  } as never as object;
  putCard(sql, card("c1", app));
  putCard(sql, card("mine", { ...app, links: [link] }));
  const registry = plainRegistry(storage);
  const only = "can use only its own preview card, not ";
  const refused = async (name: string, cardId: string, oidcPr?: number | null, wrongRef?: string) => {
    const more = name === "action.run" ? inputs["ports.connect"] : {};
    const input = { ...inputs[name as keyof typeof inputs], ...more, cardId };
    const pr = { ...(oidcPr !== undefined && { oidcPr }), ...(wrongRef && { wrongRef }) };
    return reason(await call(storage, name, input, "owner", NO_ASK_HINT, { registry, ...pr }));
  };
  const uses = Object.keys(contracts(storage).all).filter((name) => OPERATION_LEVELS[name] === "use");
  expect(uses).toContain("action.run");
  const open: string[] = [];
  for (const name of uses) {
    const other = await refused(name, "c1", 42);
    if (!other.includes(only)) open.push(name);
    else {
      // It looks at all repositories of kitshn, and at no card.
      const all = name === "github.resolve_repo";
      expect(other).toContain(`A pull request run (#42) ${only}${all ? "kitshn" : "c1"}.`);
      if (all) continue;
      expect(other).toContain(
        name.includes(".logs") ? "Read the logs of its preview, or" : "Use its preview, or",
      );
      expect(await refused(name, "mine", 99), name).toContain(only);
      // A run that a comment started, and a push to another branch.
      const production = "Only a run that may deploy production can use mine.";
      expect(await refused(name, "mine", null), name).toContain(production);
      expect(await refused(name, "mine", null, "feat/a deploys nothing."), name).toBe(
        "feat/a deploys nothing.",
      );
    }
    // Its own preview, and a run of the main branch.
    expect(await refused(name, "mine", 42), name).not.toContain(only);
    expect(await refused(name, "c1"), name).not.toContain(only);
  }
  // It only reads the code, and refuses anything more itself.
  expect(open).toEqual(["github.mint_token"]);
  // Level `view` stays as the shares of the repository say.
  const views = Object.keys(contracts(storage).all).filter((name) => OPERATION_LEVELS[name] === "view");
  for (const name of views) expect(await refused(name, "c1", 42), name).not.toContain(only);
});

/** What an operation checks and says on its page needs the real app, and changes nothing about who asks. */
function plainRegistry(storage: DurableObjectStorage): Registry {
  const registry = looseRegistry(storage);
  return {
    ...registry,
    prepare(name, given) {
      const { op, ...prepared } = registry.prepare(name, given);
      const { input, output, level, description, mode, gate } = op as PluginOp & {
        readonly gate?: "handler";
      };
      const only = { input, output, level, description, mode, ...(gate && { gate }) };
      return { ...prepared, op: only as unknown as PluginOp };
    },
  };
}

/** sam signs in, and calls with that login. */
async function signedIn(storage: DurableObjectStorage) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const sessions = new Sessions(storage, {
    installation: "home",
    origin: "https://kit.example.com",
    issuer: "https://team.example.com",
    adminAudience: "admin",
    passkeyAudience: "step",
    keys: async () => publicKey,
    person: (email) => ({ member: email.split("@")[0]!, generation: "1" }),
    trustVersion: () => "1",
    passkeyPolicyConfirmed: () => true,
  });
  const token = await new SignJWT({ email: "sam@example.com" })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience("admin")
    .setIssuer(sessions.auth.issuer)
    .setIssuedAt(Date.now() / 1000 - 1)
    .setExpirationTime(Date.now() / 1000 + 600)
    .sign(privateKey);
  const { session } = await sessions.authenticate(token);
  const login = { sessionRef: session.id, device: "CLI" };
  const hooks = { sessions, enabled: () => true, stage: () => undefined };
  return {
    login: sessions.starter(session.id),
    plugins: { identityRequest: { ...hooks, login }, combined: () => deployRequests(hooks, login) },
  };
}

/** As a kitshn with combined approvals serves a call that no login names. */
const withRequests = async (storage: DurableObjectStorage) => {
  const { login: _, ...hooks } = (await signedIn(storage)).plugins.identityRequest;
  return { combined: () => deployRequests(hooks) };
};

inside("each request that the login of a person starts names that login", async (storage) => {
  const { sql } = storage;
  const { share } = setup(storage);
  share(TWO);
  putWire(sql, {
    id: "jo",
    who: "jo",
    targetKind: "room",
    targetId: KITSHN_ROOM_ID,
    level: "control",
    ops: null,
    endsAt: null,
    asks: null,
    needsPasskey: false,
  });
  const { login, plugins } = await signedIn(storage);
  const registry = plainRegistry(storage);
  const started = new Map<string, unknown>();
  // The samples of these end in the past, or name nobody of this map.
  const access = { targetKind: "card", targetId: "c1", level: "view", ops: null, endsAt: null } as const;
  const conditions = { asks: null, needsPasskey: false };
  const live: Record<string, object> = {
    "wire.share": { ...access, ...conditions, who: [{ memberId: "alice" }] },
    "wire.set": { ...access, ...conditions, wireId: null, who: "alice" },
  };
  for (const name of Object.keys(contracts(storage).all)) {
    const input = live[name] ?? inputs[name as keyof typeof inputs] ?? { cardId: "c1" };
    await call(storage, name, input, "sam", NO_ASK_HINT, { ...plugins, login, registry });
    const rows = sql
      .exec<{ op: string; by: string | null }>(
        "SELECT json_extract(frozen,'$.op') AS op, json_extract(frozen,'$.startedBy.login') AS by FROM request_parents",
      )
      .toArray();
    for (const { op, by } of rows) started.set(op, by);
    sql.exec("DELETE FROM request_parents");
  }
  expect([...started].filter(([, by]) => by !== login.login)).toEqual([]);
  const missing = [...mapOperations, ...PLUGIN_ASKS].filter((name) => !started.has(name));
  expect(missing).toEqual([
    // The map of this test has not what they are about.
    "card.look_end",
    "card.set_place",
    "card.remove_capability",
    "room.delete",
    "change.undo",
    // Here it would resume, and nobody is asked for that.
    "pause.set",
    // It has no Site with data (`v3-go-back-asks.test.ts`).
    "site.go_back",
    "site.undo_go_back",
    // It reads names, and asks only with a real store.
    "secrets.list",
    // It asks for a look.
    "actions.schedules",
    // The machine has no such key.
    "exec.ssh_key",
    "ssh-agent.sign",
  ]);
});

inside(
  "tells a viewer of each approver, and of one whom they do not see only that there is one",
  async (storage) => {
    const { sql } = storage;
    const { share, unshare } = setup(storage);
    const sam = "sam" as MemberId;
    const all = () => {
      const map = policyMap(identitySnapshot(sql), sam, now);
      const caller = { memberId: sam, preview: false, plugin: null, basis: OWN_SHARES };
      return {
        approvers: readState(sql, loadGraph(sql), sam, now, undefined, map).approvers,
        sources: map.sources,
        access: policyAccess(sql, caller, now, { _passive: true, roomId: "r1" }, map),
      };
    };
    share(TWO, { targetId: "r1" });
    const seen = all();
    expect(seen.approvers).toEqual({ share: ["jo", unseenApprover(1)] });
    // The page and the command line read each of these.
    for (const [what, each] of Object.entries(seen)) {
      expect(JSON.stringify(each), what).toContain(unseenApprover(1));
      expect(JSON.stringify(each), what).not.toContain('"owner"');
    }
    unshare();
    share([approval("owner"), verification(600_000, "access-passkey")], { targetId: "r1" });
    expect(all().approvers).toEqual({});
    unshare();
    // Whoever reads the whole map after an approval may name everybody.
    share(TWO);
    expect(all().approvers).toEqual({ share: ["jo", "owner"] });
  },
);

inside("a page that only looks asks nobody, whatever it calls", async (storage) => {
  const { share } = setup(storage);
  share([approval("owner")]);
  const asks = () =>
    storage.sql.exec("SELECT id FROM asks UNION ALL SELECT id FROM request_parents").toArray().length;
  const look = { ...NO_ASK_HINT, noAsk: true };
  let needs = 0;
  for (const name of Object.keys(contracts(storage).all)) {
    const input = inputs[name as keyof typeof inputs] ?? { cardId: "c1" };
    const { result } = await call(storage, name, input, "sam", look);
    expect("askId" in result, name).toBe(false);
    if (!result.ok && "error" in result && result.error.code === "approval") needs++;
  }
  expect(needs).toBeGreaterThan(20);
  expect(asks()).toBe(0);
  await call(storage, "backup.list", { cardId: "c1" }, "sam", NO_ASK_HINT, await withRequests(storage));
  expect(asks()).toBe(1);
});

inside("an ordinary share, no share and the share of somebody else never name the limit", async (storage) => {
  const { share, unshare } = setup(storage);
  for (const [requirements, who] of [
    [[approval("owner")], "sam"],
    [[approval("owner"), verification(600_000, "access-passkey")], "sam"],
    [TWO, "alice"],
    [TWO, "everyone"],
  ] as const) {
    share(requirements, { who });
    const all = await everyRefusal(storage, who === "sam" ? await withRequests(storage) : {});
    const named = [...all].filter(([, message]) => message.includes(HOLDS));
    expect(named, `${who} ${JSON.stringify(requirements)}`).toEqual([]);
    unshare();
  }
});

inside("the limit follows the requirements and the level of the share", async (storage) => {
  const { share, unshare } = setup(storage);
  const refusal = async (
    requirements: readonly WireRequirement[],
    scope: object = {},
    need = "cf-app.logs_live",
  ) => {
    share(requirements, scope);
    const message = reason(await call(storage, need, inputs[need] ?? { cardId: "c1" }));
    unshare();
    return message;
  };
  for (const requirements of [
    TWO,
    [verification(0, "trusted-device")],
    [verification(60_000, "access-passkey")],
    [verification(null, "trusted-device")],
    [{ kind: "signed-check", predicate: "passed", subject: "build", issuers: ["ci"], parameters: {} }],
  ] as const)
    expect(await refusal(requirements), JSON.stringify(requirements)).toContain(
      `Refused: needs use on card:c1. ${limitOf("cf-app.logs_live")}`,
    );
  expect(await refusal(TWO, { level: "view" }, "backup.list")).not.toContain(HOLDS);
  expect(await refusal(TWO, { level: "view" }, "jobs.list")).toContain(limitOf("jobs.list"));
  // Without its requirements, this share would refuse these calls too.
  for (const need of ["exec.run", "exec.ssh", "ports.connect", "action.run", "jobs.stop"])
    expect(await refusal(TWO, { level: "view" }, need), need).not.toContain(HOLDS);
  expect(await refusal(TWO, { ops: ["card.set_tags"] })).not.toContain(HOLDS);
  expect(await refusal(TWO, { targetKind: "card", targetId: "entry" })).not.toContain(HOLDS);
  expect(await refusal(TWO, { endsAt: now - 1 })).not.toContain(HOLDS);
});

inside("a refused share says what works instead, and only when it works for this share", async (storage) => {
  const { share } = setup(storage);
  const card = { targetKind: "card", targetId: "c1" };
  const wires = (who: object) => ({ ...samples["wire.share"], who: [who], endsAt: null });
  const add = wires({ create: { verifier: "person", externalId: "dana@example.com" } });
  const known = wires({ memberId: "sam" });
  const refused = async (input: object) => reason(await call(storage, "wire.share", input));
  const MAP = "In the map you can share it with somebody whom you see there.";

  // The holder does not see the second approver, so the map cannot keep both approvals for them.
  share(TWO, card);
  expect(await refused(add)).toMatch(/Ask an owner to share this\.$/);
  expect(await refused(known)).toMatch(
    /You hold a share here, but this call cannot ask for its approvals\. Ask an owner to share this\.$/,
  );
  // With requirements that name nobody hidden, the map works.
  share([verification(60_000, "access-passkey")], card);
  expect(await refused(add)).toContain(`${ASK_OWNER} ${MAP}`);
  expect(await refused(known)).toContain(ASKS);
  // This share never covered sharing.
  share(TWO, { ...card, ops: ["card.set_tags"] });
  expect(await refused(add)).not.toContain(HOLDS);
  // The owner whom the text names can do it.
  const { result } = await call(storage, "wire.share", add, "owner");
  expect(result).toMatchObject({ ok: true });
});

inside("a limited share changes no answer to a subscription, for a missing Card either", async (storage) => {
  const { share, unshare } = setup(storage);
  const missing = { ...subscription, where: { subject: "gone" } };
  const answers = async () => {
    const all = [];
    for (const who of ["owner", "sam", "alice"])
      for (const input of [subscription, missing])
        all.push((await call(storage, "subscriptions.create", input, who)).result);
    return all;
  };
  const before = await answers();
  share(TWO);
  expect(await answers()).toEqual(before);
  unshare();
});

inside("while combined approvals are off, a limited share says that it gives no access", async (storage) => {
  const { share } = setup(storage, false);
  share(TWO);
  for (const name of ["room.rename", "card.delete", "release.deploy"])
    expect(reason(await call(storage, name, inputs[name] ?? { cardId: "c1" }))).toMatch(
      /You hold a share here, but it gives no access while combined approvals are off\.$/,
    );
});

inside(
  "a visible machine under combined approvals can receive a share of a separately controlled card",
  async (storage) => {
    const { share } = setup(storage);
    const { sql } = storage;
    putMember(sql, {
      id: "machine-leaf",
      kind: "leaf",
      verifier: "place",
      externalId: "m1",
      body: { name: "Den" },
    });
    putWire(sql, {
      id: "direct",
      targetKind: "card",
      targetId: "c1",
      who: "sam",
      level: "control",
      endsAt: null,
      asks: null,
      needsPasskey: false,
      ops: null,
    });
    share(TWO, { targetKind: "card", targetId: "m1", level: "view" });
    const map = policyMap(identitySnapshot(sql), "sam" as MemberId, now);
    expect(map.visible.cards.some((c) => c.id === "m1")).toBe(true);
    const input = { ...samples["wire.share"], who: [{ machine: "m1" }], endsAt: null };
    const checked = await call(storage, "wire.share", input);
    const direct = await call(storage, "wire.share", { ...input, who: [{ memberId: "machine-leaf" }] });
    expect(direct.result).toMatchObject({ ok: true });
    expect(checked.result, reason(checked)).toMatchObject({
      ok: true,
      data: { wires: [{ memberId: "machine-leaf" }] },
    });
  },
);

inside(
  "a visible machine recipient gives no way around two approvals on the share target",
  async (storage) => {
    const { share } = setup(storage);
    const { sql } = storage;
    putMember(sql, {
      id: "machine-leaf",
      kind: "leaf",
      verifier: "place",
      externalId: "m1",
      body: { name: "Den" },
    });
    putWire(sql, {
      id: "direct",
      targetKind: "card",
      targetId: "m1",
      who: "sam",
      level: "view",
      endsAt: null,
      asks: null,
      needsPasskey: false,
      ops: null,
    });
    share(TWO, { targetKind: "card", targetId: "c1" });
    const attempt = (who: object) =>
      call(storage, "wire.share", { ...samples["wire.share"], who: [who], endsAt: null });
    const result = await attempt({ machine: "m1" });
    expect(reason(result)).toContain(HOLDS);
    expect(reason(result)).toEqual(reason(await attempt({ memberId: "machine-leaf" })));
  },
);

it("says for each operation on all of kitshn whether it leads to everything", () =>
  runInDurableObject(env.KITSHN.get(env.KITSHN.newUniqueId()), (_, state) => {
    setup(state.storage);
    const { sql } = state.storage;
    putWire(sql, {
      targetKind: "room",
      targetId: "r1",
      level: "view",
      ops: null,
      endsAt: null,
      asks: null,
      id: "w1",
      who: "alice",
      needsPasskey: false,
    });
    const graph = loadGraph(sql);
    const { ops } = looseRegistry(state.storage);
    /** The operations that a share of all of kitshn is asked for, whatever their input names. */
    const top = Object.keys(OPERATION_LEVELS).filter((op) => {
      const input = inputs[op] ?? { cardId: "c1" };
      const needs: readonly Pick<Need, "targetId">[] =
        op in samples
          ? (kernelRequirements(graph, { op, input } as never) ?? [])
          : (ops.get(op)?.op.requires?.(input as never) ?? []);
      return (
        OPERATION_LEVELS[op as keyof typeof OPERATION_LEVELS] === "control" &&
        needs.some(({ targetId }) => targetId === KITSHN_ROOM_ID)
      );
    });
    expect(top).toContain("member.set");
    expect(top.filter((op) => !(op in LEADS_TO_EVERYTHING))).toEqual([]);
    // No name that kitshn does not have any more.
    expect(Object.keys(LEADS_TO_EVERYTHING).filter((op) => !(op in OPERATION_LEVELS))).toEqual([]);
  }));

/** One share that asks the owner. What each operation then asks, whom, and in which system. */
async function whomEachAsks(by: "an agent" | "a person", on: boolean) {
  const asked = new Map<string, string>();
  const silent = new Map<string, string>();
  await runInDurableObject(
    (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
    async (_, { storage }) => {
      const { sql } = storage;
      setup(storage, on);
      putRoom(sql, { id: "empty", name: "Empty", parentRoomId: null });
      const app = (id: string, driver: string, placeId: string, rest: object = {}) =>
        putCard(
          sql,
          card(id, { roomId: "r1", placeId, capabilities: { workload: { driver }, ...rest } as never }),
        );
      app("site", "site", "place-edge", { data: { kv: true }, "external:t3": {} });
      app("compose", "compose", "m1");
      app("service", "service", "m1");
      app("worker", "cf-worker", "place-edge", { workload: { driver: "cf-worker", script: "api" } });
      putCard(sql, card("vault", { roomId: "r1", capabilities: { values_meta: {} } as never }));
      putCard(sql, card("m2", { roomId: "r1", capabilities: { place: {} } }));
      const { result } = await call(storage, "room.rename", { roomId: "r2", name: "Shed" }, "owner");
      if (!result.ok) throw new Error(JSON.stringify(result));
      putWire(sql, {
        id: "one",
        who: "sam",
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        level: "control",
        ops: null,
        endsAt: null,
        asks: "owner",
        needsPasskey: false,
      });
      // The one of the sample keeps the owner in, so kitshn asks nobody about it.
      putWire(sql, {
        id: "spare",
        who: "alice",
        targetKind: "room",
        targetId: "r1",
        level: "view",
        ops: null,
        endsAt: null,
        asks: null,
        needsPasskey: false,
      });
      const more: Record<string, object> = {
        ...inputs,
        "change.undo": { changeId: (result.data as { changeId: string }).changeId },
        "card.set_place": { cardId: "compose", placeId: "m2" },
        "card.remove_capability": { cardId: "site", capability: "external:t3" },
        "card.look": { cardId: "compose", ops: ["compose.logs"] },
        "stores.check": { cardId: "compose" },
        "stores.consumers": { cardId: "vault" },
        "room.delete": { roomId: "empty" },
        "pause.set": { paused: true },
        "wire.set": {
          ...samples["wire.set"],
          id: undefined,
          targetId: "r1",
          targetKind: "room",
          endsAt: null,
        },
        "wire.share": { ...samples["wire.share"], endsAt: null },
        "wire.delete": { wireId: "spare" },
      };
      const { login, plugins } = await signedIn(storage);
      const registry = plainRegistry(storage);
      const how = !on ? {} : by === "a person" ? { ...plugins, login } : await withRequests(storage);
      for (const name of Object.keys(contracts(storage).all)) {
        const own = { compose: "compose", service: "service", site: "site", "cf-app": "worker", place: "m1" };
        const of = own[name.split(".")[0] as keyof typeof own];
        const given = more[name] ?? { cardId: "c1" };
        const input = of && (given as { cardId?: string }).cardId === "c1" ? { ...given, cardId: of } : given;
        const outcome = await call(storage, name, input, "sam", NO_ASK_HINT, { ...how, registry });
        const [old] = sql.exec<{ approver: string }>("SELECT approver FROM asks").toArray();
        const rows = sql.exec<{ who: string }>(
          "SELECT json_extract(requirement,'$.label') AS who FROM request_rows",
        );
        const fresh = on ? rows.toArray().map(({ who }) => who) : [];
        if (old) asked.set(name, "old: " + old.approver);
        else if (fresh.length > 0) asked.set(name, "new: " + fresh.sort().join());
        else silent.set(name, outcome.result.ok ? "runs" : reason(outcome));
        sql.exec("DELETE FROM asks");
        if (on) sql.exec("DELETE FROM request_parents");
      }
    },
  );
  return { asked, silent };
}

/** What still asks one approver in the old way. It has to be empty before the old way goes. */
const OLD_WAY: Record<string, string> = {
  "identity.set": "it turns the new way on or off",
};
/** With a card, they ask for a look at it. Before, they answered with less, or that there is no such Job. */
const LOOKS = ["card.look", "jobs.output", "subscriptions.list", "deliveries.list"];
/** What this test never gets to ask for. Another test does, with the real thing. */
const NOT_REACHED = [
  // It needs an Access application, a LAN gateway, an open look, a Job, an Action, a port or a key of a machine.
  "routes.configure",
  "card.look_end",
  "wire.set",
  "exec.ssh",
  "exec.ssh_key",
  "ssh-agent.sign",
  "cf-app.logs_live",
  "action.run",
  "ports.connect",
  "jobs.attach",
  "jobs.stop",
  // Subscriptions and what they started.
  "events.publish",
  ...["create", "replace", "update", "delete", "end"].map((name) => "subscriptions." + name),
  ...["replay", "cancel", "claim", "heartbeat", "credentials", "report", "stopped", "complete"].map(
    (name) => "deliveries." + name,
  ),
  // These gate themselves: `v3-two-approvals-deploys` and `v3-two-approvals-machines` have a test with one approver.
  "secrets.list",
  "deploy.ensure_card",
  "deploy.preview_remove",
  ...["inspect", "missing", "cancel", "revise", "deploy", "upload", "bundle", "activate"].map(
    (name) => "release." + name,
  ),
  // They ask nobody, whoever calls.
  ...["deny", "disconnect", "grant", "list", "review"].map((name) => "oauth." + name),
  ...["propose", "status", "disconnect", "review", "preview", "grant", "revoke"].map(
    (name) => "client." + name,
  ),
  "ask.answer",
  "ask.cancel",
  "ask.read",
  "command.status",
  "state.readiness",
  // It needs a Site with data (`v3-go-back-asks.test.ts`).
  "site.undo_go_back",
  ...SHOWS_WHAT_ONE_SEES,
  ...["machines", "keep_on", "returned", "list", "make", "read", "recovery_key"].map(
    (name) => "copies." + name,
  ),
].sort();

for (const by of ["an agent", "a person"] as const)
  it(`one approver: ${by} asks the same person in the new way as in the old one, for every operation`, async () => {
    const [off, on] = await Promise.all([whomEachAsks(by, false), whomEachAsks(by, true)]);
    const [before, after] = [Object.fromEntries(off.asked), Object.fromEntries(on.asked)];
    expect(Object.keys(before).filter((name) => before[name] !== "old: owner")).toEqual([]);
    expect(Object.keys(after).filter((name) => after[name] !== "new: owner")).toEqual(
      Object.keys(after).filter((name) => Object.hasOwn(OLD_WAY, name)),
    );
    expect(Object.keys(OLD_WAY).filter((name) => after[name] !== "old: owner")).toEqual([]);
    // The key is asked for once (`exec.ssh_key`), and no signature by itself. Nobody could close live logs for hours.
    expect(
      Object.keys(before)
        .filter((name) => !Object.hasOwn(after, name) && name !== "site.undo_go_back")
        .sort(),
    ).toEqual(["cf-app.logs_live", "ssh-agent.sign"]);
    expect(on.silent.get("cf-app.logs_live")).toContain("Ask for a look at it instead.");
    expect(
      Object.keys(after)
        .filter((name) => !Object.hasOwn(before, name))
        .sort(),
    ).toEqual([...LOOKS].sort());
    expect([...on.silent.keys()].sort()).toEqual(NOT_REACHED);
  });
