// What a share does for every operation when only combined approvals can check its requirements. Each operation either
// asks through combined approvals, or says why it is refused, or never depends on a share. A new operation fails here
// until one of them holds.
import {
  combinedOperations,
  deployOperations,
  DEPLOY_SET_ID,
  mapOperations,
  KITSHN_ROOM_ID,
  type MemberId,
  type WireRequirement,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { samples } from "../../core/src/op-samples.ts";
import { contracts } from "../scripts/operations.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { NO_ASK_HINT, runOp, type OpOutcome, type PluginRun } from "../src/v3/kernel/op.ts";
import { onCard, PluginError, type Need, type PluginOp } from "../src/v3/plugins/contract.ts";
import { createRegistry, type Registry } from "../src/v3/plugins/registry.ts";
import type { V3Env } from "../src/v3/worker.ts";

const now = Date.now();
const HOLDS = "You hold a share here";
const LIMIT = `${HOLDS}, but its requirements allow only these changes: making, changing, moving or deleting its Rooms and Cards`;
const CANNOT_ASK = `${HOLDS}, but this call cannot ask for its approvals.`;
const ASKS = `${CANNOT_ASK} Make this change in the map.`;
const approval = (id: string) => ({ kind: "approval", memberId: id as MemberId, self: true }) as const;
const verification = (maxAgeMs: number | null, ...methods: string[]) =>
  ({ kind: "verification", methods, maxAgeMs }) as const;
const TWO = [approval("jo"), approval("owner")];

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const key = "a".repeat(43);
const subscription = {
  on: "place.boot",
  where: { subject: "m1" },
  runOn: "m1",
  handler: { kind: "command", run: "true" },
};
/** The input of each operation that needs more than a card. */
const inputs: Record<string, object> = {
  ...samples,
  "card.create": { name: "Keys", roomId: "r1", placeId: null, capabilities: {} },
  "card.set_place": { cardId: "c1", placeId: "m1" },
  "card.stage_icon": { cardId: "c1", contentType: "image/png", base64: PNG },
  "change.undo": { changeId: "1" },
  "room.create": { name: "Games", parentRoomId: "r1" },
  "wire.delete": { wireId: "admin" },
  "exec.run": { cardId: "m1", argv: ["ls"] },
  "exec.ssh": { cardId: "m1", sshPublicKey: "ssh-ed25519 AAAAC3Nz me@laptop", key },
  "exec.forward": { cardId: "m1", port: 5432, key },
  "action.run": { cardId: "c1", action: "restart" },
  "ports.connect": { cardId: "c1", key },
  "jobs.get": { cardId: "c1", jobId: "j1" },
  "jobs.output": { cardId: "c1", jobId: "j1" },
  "jobs.attach": { cardId: "c1", jobId: "j1", key },
  "jobs.stop": { cardId: "c1", jobId: "j1" },
  "place.update": { cardId: "m1", jobIds: ["j1"] },
  "subscriptions.create": subscription,
  "github.resolve_repo": { repo: "acme/shop" },
  "secrets.inject": { cardId: "c1", keys: null },
  "secrets.set": { cardId: "c1", key: "TOKEN", value: "x", preview: false },
  "secrets.delete": { cardId: "c1", key: "TOKEN", preview: false },
  "values.set": { cardId: "c1", key: "PORT", value: "1", preview: false },
  "values.delete": { cardId: "c1", key: "PORT", preview: false },
  "files.drop_offline": { cardId: "c1", filename: "a.txt", size: 1, sha256: "0".repeat(64) },
  "site.configure": { cardId: "c1", active: {} },
  "site.upload_add": {
    cardId: "c1",
    filename: "a.txt",
    contentType: "text/plain",
    sizeBytes: 1,
    sha256: "0".repeat(64),
  },
  "site.upload_read": { cardId: "c1", id: "u1" },
  "site.replay": { cardId: "c1", deliveryId: "d1" },
  "site.block_visitor": { cardId: "c1", visitorId: `visitor-${"0".repeat(40)}` },
  "site.unblock_visitor": { cardId: "c1", visitorId: `visitor-${"0".repeat(40)}` },
  "site.go_back": { cardId: "c1", to: "2026-12-20T10:00:00Z" },
  "site.rows_mutate": { cardId: "c1", collection: "items", action: "insert", values: {} },
  "site.sql": { cardId: "c1", sql: "SELECT 1" },
  "site.kv_set": { cardId: "c1", key: "a", value: 1 },
  "site.kv_patch": { cardId: "c1", key: "a", patch: {} },
  "site.kv_delete": { cardId: "c1", key: "a" },
  "proxy.configure": { cardId: "c1", proxy: { endpoints: {} } },
  "proxy.issue_token": { cardId: "c1", name: "laptop" },
  "accounts.login": { cardId: "c1", slotId: "a" },
  "accounts.logout": { cardId: "c1", slotId: "a" },
  "deploy.start": { cardId: "c1", key: "app", hostnames: [] },
  "deploy.recipe_save": { source: "acme/shop", inputs: {}, apps: {}, cards: { app: "c1" }, params: {} },
  "device.invite": { name: "Phone", memberSetId: DEPLOY_SET_ID },
  "identity.set": { enabled: true },
  "copies.list": {},
  "copies.make": {},
  "copies.recovery_key": {},
  "copies.returned": {},
  "copies.machines": {},
  "copies.keep_on": { cardId: null },
  "copies.read": { name: "2026-12-22T03-00-00-000Z-daily.json" },
  "pause.set": { paused: false },
};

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
};

/** Its refusal must not answer "sharing" to a person who just tried to share. */
const ASK_OWNER = `${HOLDS}, but it cannot add a person to kitshn. Ask an owner to share this.`;
const OWN_REASON: Record<string, string> = { "wire.share": ASK_OWNER };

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
  const ops = new Map(plugins.map(([name, op]) => [name, { name, op }]));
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
  exec: { connected: () => true, osUser: () => "kitshn", sshCertificate: async () => "cert" },
  stats: { connected: () => true, stats: async () => ({}) },
  events: { engine: { subscription: () => null, delivery: () => null, allSubscriptions: () => [] } },
} as unknown as Pick<PluginRun, "exec" | "stats" | "events">;

const call = (storage: DurableObjectStorage, name: string, input: unknown, who = "sam"): Promise<OpOutcome> =>
  runOp(
    storage,
    { memberId: who as MemberId, plugin: null, preview: false, ask: NO_ASK_HINT, passkey: false },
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
async function everyRefusal(storage: DurableObjectStorage) {
  // Undo needs a change that exists.
  const { result } = await call(storage, "room.rename", { roomId: "r2", name: "Shed" }, "owner");
  if (!result.ok) throw new Error(JSON.stringify(result));
  const { changeId } = result.data as { changeId: string };
  const all = { ...inputs, "change.undo": { changeId } };
  const refusals = new Map<string, string>();
  for (const name of Object.keys(contracts(storage).all))
    refusals.set(name, reason(await call(storage, name, all[name as keyof typeof all] ?? { cardId: "c1" })));
  return refusals;
}

inside("every operation asks, says why a limited share refuses it, or needs no share", async (storage) => {
  const { share } = setup(storage);
  share(TWO);
  const refusals = await everyRefusal(storage);
  const unexplained = [...refusals].filter(([name, message]) => {
    if (Object.hasOwn(WITHOUT_SHARE, name)) return message.includes(HOLDS);
    if (Object.hasOwn(OWN_REASON, name))
      return !message.includes(OWN_REASON[name]!) || message.includes(LIMIT);
    // A deploy asks by itself, so no step of it blames the share.
    if (name.startsWith("release.") || deployOperations.some((op) => op === name))
      return message.includes(HOLDS);
    return combinedOperations.some((op) => op === name)
      ? !message.includes(CANNOT_ASK)
      : !message.includes(LIMIT);
  });
  expect(unexplained).toEqual([]);
  expect(Object.keys(WITHOUT_SHARE).filter((name) => !refusals.has(name))).toEqual([]);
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
    const named = [...(await everyRefusal(storage))].filter(([, message]) => message.includes(HOLDS));
    expect(named, `${who} ${JSON.stringify(requirements)}`).toEqual([]);
    unshare();
  }
});

inside("the limit follows the requirements, the level and the operations of the share", async (storage) => {
  const { share, unshare } = setup(storage);
  const refusal = async (
    requirements: readonly WireRequirement[],
    scope: object = {},
    need = "secrets.delete",
  ) => {
    share(requirements, scope);
    const message = reason(await call(storage, need, inputs[need] ?? { cardId: "c1" }));
    unshare();
    return message;
  };
  const some =
    "making, changing, moving or deleting its Rooms and Cards, deploying to a Site that exists already, or turning another app into one, deploying to a Worker that exists already, deploying to a Compose app that exists already, making a new app, sharing";
  const forMost = `${some}, and removing a share`;
  const forOwner = `${some}, removing a share, and changing the default verification time`;
  for (const requirements of [
    TWO,
    [verification(0, "trusted-device")],
    [verification(60_000, "access-passkey")],
    [verification(null, "trusted-device")],
    [{ kind: "signed-check", predicate: "passed", subject: "build", issuers: ["ci"], parameters: {} }],
  ] as const)
    expect(await refusal(requirements), JSON.stringify(requirements)).toBe(
      `Refused: needs control on card:c1. ${HOLDS}, but its requirements allow only these changes: ${requirements[0].kind === "verification" ? forOwner : forMost}. Nobody was asked.`,
    );
  expect(await refusal(TWO, { ops: ["secrets.delete", "card.set_tags"] })).toContain(
    "allow only these changes: setting a Card's tags. Nobody",
  );
  expect(await refusal(TWO, { ops: ["secrets.delete"] })).toContain("allow no changes. Nobody");
  expect(await refusal(TWO, { level: "view" }, "backup.list")).not.toContain(HOLDS);
  expect(await refusal(TWO, { level: "view" }, "jobs.list")).toContain("allow no changes. Nobody");
  // Without its requirements, this share would refuse these calls too.
  for (const need of ["exec.run", "exec.ssh", "ports.connect", "action.run", "jobs.stop"])
    expect(await refusal(TWO, { level: "view" }, need), need).not.toContain(HOLDS);
  expect(await refusal(TWO, { targetKind: "card", targetId: "entry" })).not.toContain(HOLDS);
  expect(await refusal(TWO, { endsAt: now - 1 })).not.toContain(HOLDS);
});

inside("a share of a Card names exactly the changes that it can ask for", async (storage) => {
  const { share } = setup(storage);
  share(TWO, { targetKind: "card", targetId: "c1" });
  const asked: string[] = [];
  for (const op of mapOperations)
    if (reason(await call(storage, op, inputs[op] ?? { cardId: "c1" })).includes(CANNOT_ASK)) asked.push(op);
  expect(asked).toEqual([
    "card.set_tags",
    "card.set_data",
    "card.stage_icon",
    "card.delete",
    "card.set_capability",
    "card.remove_capability",
  ]);
  expect(reason(await call(storage, "secrets.delete", inputs["secrets.delete"]))).toContain(
    "allow only these changes: changing, moving or deleting the Card, deploying to a Site that exists already, or turning another app into one, deploying to a Worker that exists already, deploying to a Compose app that exists already, sharing, and removing a share. Nobody",
  );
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

inside("several limited shares of one Card say what they allow together, in any order", async (storage) => {
  const { share } = setup(storage);
  const none = { targetKind: "card", targetId: "c1", ops: ["secrets.delete"] };
  const tags = { ...none, ops: ["secrets.delete", "card.set_tags"] };
  for (const [first, second] of [
    [none, tags],
    [tags, none],
  ]) {
    share(TWO, { ...first, id: "share" });
    share(TWO, { ...second, id: "share2" });
    expect(reason(await call(storage, "secrets.delete", inputs["secrets.delete"]))).toContain(
      "You hold shares here, but their requirements allow only these changes: setting a Card's tags. Nobody",
    );
  }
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
