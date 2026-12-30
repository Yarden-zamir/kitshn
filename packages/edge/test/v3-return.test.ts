import "./old-approvals.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID, REQUEST_HEADER, type CardId } from "@kitshn/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { appsOn } from "../src/v3/oauth/connections.ts";
import { awaitsResume, returnedCopy } from "../src/v3/kernel/closed.ts";
import { COPIES_PREFIX } from "../src/v3/kernel/copies.ts";
import { COPY_FORM, openCopy } from "../src/v3/kernel/copy.ts";
import { offByInstaller } from "../src/v3/kernel/identity-switch.ts";
import { moveAgain, moveNever, movesByItself } from "../src/v3/kernel/identity-move.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { currentProjection } from "../src/v3/kernel/external-projection.ts";
import { loadGraph, wholeGraph } from "../src/v3/kernel/graph.ts";
import { seedOwners } from "../src/v3/kernel/owners.ts";
import { holdsData, Returns, type Asked, type ImportStatus } from "../src/v3/kernel/return.ts";
import type { ReturnedCopy } from "@kitshn/core/client";
import { copyOf, ORIGIN, RECOVERY_KEY } from "./copy.ts";
import { fillInstallation, OLD, rights, SECRET, tablesOf } from "./installation.ts";
import { stub, testEnv, wire } from "./kernel.ts";
import worker, {
  ownPages,
  TEST_IDENTITY_HEADER,
  TEST_OBJECT_HEADER,
  testBucket,
  testInstaller,
  TestKitshnV3,
} from "./v3-kernel-worker.ts";

/** kitshn comes back from a copy (kernel/return.ts), through its Durable Object from the first start on. */

const HOST = "https://kit.example.com";
const COPIED_AT = Date.UTC(2026, 11, 22, 3);
/** The key of the kitshn that a copy comes back into. The copies are under `RECOVERY_KEY`, so every return seals again. */
const OWN_KEY = "the-own-key-of-this-kitshn-32-characters";
const RELEASE_BUCKET = (testEnv as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET;
const sameBucket = testBucket.wrap;
beforeEach(() => {
  Object.assign(testInstaller, {
    asked: undefined,
    owners: ["ana@example.com"],
    account: ORIGIN.account,
    key: OWN_KEY,
    copyKey: RECOVERY_KEY,
  });
});
afterEach(() => {
  testBucket.wrap = sameBucket;
  vi.restoreAllMocks();
});

const sealOf = (bytes: Uint8Array) =>
  /"seal":"([0-9a-f]{64})"/.exec(new TextDecoder().decode(bytes.subarray(-100)))?.[1] ?? "0".repeat(64);
let files = 0;
/** What `public/install` does with a file: it puts it into the bucket and names it to the Worker. */
async function install(bytes: Uint8Array, more: Partial<Pick<Asked, "key" | "replace">> = {}) {
  const file = `deploys/kitshn-import-${String(++files).padStart(32, "0")}.json`;
  await RELEASE_BUCKET.put(file, bytes);
  testInstaller.asked = JSON.stringify({
    file,
    seal: sealOf(bytes),
    key: "given",
    replace: false,
    ...more,
  });
  return file;
}
const fileIsThere = async (file: string) => (await RELEASE_BUCKET.head(file)) !== null;

/** A copy of a full installation. */
async function fullCopy(identity = false, account = ORIGIN.account, change?: (sql: SqlStorage) => void) {
  const { asked, owners } = testInstaller;
  Object.assign(testInstaller, { asked: undefined, owners: [] });
  const object = crypto.randomUUID();
  const copy = await runInDurableObject(stub(object), async (instance, { storage }) => {
    await instance.stopReconciler();
    await fillInstallation(storage, identity);
    // The clock of these tests is real, and a kitshn has the card of each of its zones since its start.
    storage.sql.exec("UPDATE wires SET ends_at = 4102444800000 WHERE ends_at IS NOT NULL");
    store.deleteMeta(storage.sql, "publishing_zones");
    change?.(storage.sql);
    return {
      bytes: await copyOf(storage.sql, COPIED_AT, { ...ORIGIN, account }),
      rights: rights(storage.sql),
    };
  });
  Object.assign(testInstaller, { asked, owners });
  return copy;
}

const people = {
  ana: { verifier: "person", externalId: "ana@example.com" },
  bob: { verifier: "person", externalId: "bob@example.com" },
  eve: { verifier: "person", externalId: "eve@example.com" },
  dan: { verifier: "person", externalId: "dan@example.com" },
  new: { verifier: "person", externalId: "new@example.com" },
  phone: { verifier: "token", externalId: `phone-${OLD}` },
  box: { verifier: "token", externalId: `client-box-${OLD}` },
  ci: { verifier: "repo", externalId: "example/shop" },
} as const;
type Who = keyof typeof people;
const request = (object: string, who: Who, path: string, init: RequestInit = {}, passkeyApp = false) =>
  worker.fetch(
    new Request(HOST + path, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        [TEST_OBJECT_HEADER]: object,
        [REQUEST_HEADER]: crypto.randomUUID(),
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...people[who], passkeyApp }),
      },
    }),
    testEnv,
  );
type Answer = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
const op = async (object: string, who: Who, name: string, input: object = {}, passkey = false) =>
  (await (
    await request(
      object,
      who,
      `/op/${passkey ? "passkey/" : ""}${name}`,
      { method: "POST", body: JSON.stringify(input) },
      passkey,
    )
  ).json()) as Answer;
const review = async (object: string, who: Who = "ana") =>
  (await op(object, who, "copies.returned")).data!["returned"] as ReturnedCopy;
const resume = (object: string) => op(object, "ana", "pause.set", { paused: false }, true);

/** The first contact with an object starts it, and with it the import. */
const status = (object: string) =>
  stub(object).importStatus(testInstaller.asked) as unknown as Promise<ImportStatus>;
const inside = <R>(object: string, body: (sql: SqlStorage, state: DurableObjectState) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql, state)) as Promise<R>;
const quiet = (object: string) => runInDurableObject(stub(object), (instance) => instance.stopReconciler());
/**
 * Waits until somebody set an alarm that `alarm` stands in for. One that is due fires at any moment, and is not set any
 * more then. So this looks at the calls last: an alarm that fires between the two looks shows in one of them.
 */
const setsAlarm = (object: string, alarm: { readonly mock: { readonly calls: unknown[] } }) =>
  vi.waitFor(
    async () => {
      const next = await inside(object, (_, { storage }) => storage.getAlarm());
      expect(next !== null || alarm.mock.calls.length > 0).toBe(true);
    },
    { timeout: 5000 },
  );
const kinds = (sql: SqlStorage) =>
  sql
    .exec<{ kind: string }>("SELECT DISTINCT plugin_kind AS kind FROM plugin_kv")
    .toArray()
    .map(({ kind }) => kind);

const DONE = { state: "done", code: null };

describe.each([
  ["without combined approvals", false],
  ["with combined approvals", true],
])("a full installation %s", (_name, identity) => {
  it("comes back closed, and after Resume everybody may do exactly what they could before", async () => {
    const copy = await fullCopy(identity, undefined, (sql) => store.putMeta(sql, "oauth_apps", "off"));
    const file = await install(copy.bytes);
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect(await inside(object, (sql) => store.getMeta(sql, "pause_mode"))).toBe("lockdown");
    // Before Resume nobody but the named owner has a right. What comes back is stored, and shown to that owner. The
    // views of kitshn keep their Wires, because that owner looks at the map through them.
    const [before, whole] = await inside(object, (sql) => [rights(sql), wholeGraph(sql).wires.size] as const);
    expect(new Set(Object.keys(before).map((key) => key.split(" ")[0]))).toEqual(
      new Set(["leaves", "acts", "ana", "view:list", "view:map"]),
    );
    expect(whole).toBeGreaterThan(8);
    // With combined approvals, machines and Cloudflare read another view of the same Wires.
    const projected = await inside(object, (sql) =>
      currentProjection(sql)
        ?.access("shop" as never, Date.now(), "off")
        .allow.map(({ externalId }) => externalId),
    );
    expect(projected).toEqual(identity ? ["ana@example.com"] : undefined);
    expect((await resume(object)).ok).toBe(true);
    expect(await inside(object, (sql) => rights(sql))).toEqual(copy.rights);
    // A copy holds no request, so its Resume brings none back.
    const requests = identity ? ["asks", "request_parents"] : ["asks"];
    for (const table of requests)
      expect(await inside(object, (sql) => sql.exec(`SELECT 1 FROM ${table}`).toArray())).toEqual([]);
    expect(await inside(object, (sql) => store.getMeta(sql, "pause_mode"))).toBe("off");
    // An owner turned connected apps off before the copy, so no address opens by itself.
    expect(await inside(object, (sql) => appsOn(sql))).toBe(false);
    await vi.waitFor(async () => expect(await fileIsThere(file)).toBe(false));
  });
});

it("lets nobody but the named owner in before Resume, also no other owner of the copy", async () => {
  const { bytes } = await fullCopy(false, undefined, (sql) => {
    store.putMember(sql, {
      id: "dan",
      kind: "leaf",
      verifier: "person",
      externalId: "dan@example.com",
      body: { name: "Dan" },
    });
    for (const who of ["dan", "phone", "ci"]) store.putWire(sql, wire(`w-all-${who}`, { who }));
  });
  await install(bytes);
  const object = crypto.randomUUID();
  await status(object);
  await quiet(object);
  const mcp = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };
  const post = { method: "POST", body: "{}" };
  for (const who of ["dan", "bob", "eve", "phone", "box", "ci"] as const) {
    for (const [path, init] of [
      ["/api/state", {}],
      ["/api/installation", {}],
      ["/api/machines", {}],
      ["/api/history", {}],
      ["/api/plugins", {}],
      ["/api/asks/mine", {}],
      ["/api/cards/shop/meta", {}],
      ["/op/state.read", post],
      ["/op/pause.set", { method: "POST", body: '{"paused":false}' }],
      ["/op/copies.returned", post],
      ["/device/machines", {}],
      ["/mcp", mcp],
      ["/ws", { headers: { upgrade: "websocket" } }],
      ["/api/passkey/cli", post],
    ] as const) {
      const answer = await request(object, who, path, init);
      expect(answer.status, `${who} ${path}`).toBe(403);
      expect(await answer.text(), `${who} ${path}`).toContain("the installer named");
    }
    if (people[who].verifier === "person")
      expect((await op(object, who, "pause.set", { paused: false }, true)).error?.message).toContain(
        "the installer named",
      );
  }
  const visitor = await worker.fetch(
    new Request(`${HOST}/public/op/state.read`, { ...post, headers: { [TEST_OBJECT_HEADER]: object } }),
    testEnv,
  );
  expect(visitor.status).toBe(403);
  // The other ways into the object ask the graph, which holds nobody else.
  await runInDurableObject(stub(object), async (instance) => {
    const login = (email: string) => ({ email, passkey: true, issuedAt: Date.now() / 1000 }) as never;
    const page = { kind: "host", hostname: "page.example.com", pathname: "/" } as const;
    expect(instance.publicHost("page.example.com").kind).not.toMatch(/^public/);
    expect((await instance.content(page, login("dan@example.com"))).kind).toBe("private");
    expect((await instance.content(page, null)).kind).toBe("private");
    // A Pause closes private pages for the owner too.
    expect((await instance.content(page, login("ana@example.com"))).kind).toBe("private");
    expect((await instance.actionWebhook("shop", "hook", "token")).status).toBeGreaterThanOrEqual(400);
  });
  await resume(object);
  expect((await request(object, "dan", "/api/state")).status).toBe(200);
  expect((await op(object, "phone", "state.read")).ok).toBe(true);
});

it("shows the named owner everything, and lets them only take access and people away", async () => {
  const { bytes } = await fullCopy(false, undefined, (sql) =>
    store.putWire(sql, wire("w-ci-asks", { who: "ci", targetId: "team", level: "use", asks: "friends" })),
  );
  await install(bytes);
  const object = crypto.randomUUID();
  await status(object);
  await quiet(object);
  const state = (await (await request(object, "ana", "/api/state")).json()) as Record<string, unknown[]>;
  expect(state["returned"]).toBe("waits");
  expect(state["pauseMode"]).toBe("lockdown");
  expect(state["wires"]!.length).toBeGreaterThan(8);
  expect(state["members"]!.map((member) => (member as { id: string }).id)).toEqual(
    expect.arrayContaining(["bob", "eve", "friends", "agent"]),
  );
  const read = (await op(object, "ana", "state.read")).data as { members: { id: string }[] };
  expect(read.members.map(({ id }) => id)).toContain("bob");

  for (const [name, input] of [
    [
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: "shop",
        who: "bob",
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
    ],
    [
      "wire.set",
      {
        wireId: "w-bob",
        targetKind: "card",
        targetId: "shop",
        who: "bob",
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
    ],
    ["room.create", { name: "New", parentRoomId: null }],
    ["card.move", { cardId: "shop", toRoomId: "private" }],
    ["machine.join", { placeId: "box", cutOff: true }],
    ["secrets.set", { cardId: "vault", key: "TOKEN", value: "x", preview: false }],
    ["change.undo", { changeId: "1" }],
    ["pause.set", { paused: true }],
    ["identity.set", { enabled: false }],
    ["files.delete", { cardId: "page", path: "a" }],
  ] as const)
    expect((await op(object, "ana", name, input)).error, name).toMatchObject({
      code: "paused",
      message: expect.stringContaining("waits for Resume"),
    });

  expect((await op(object, "ana", "wire.delete", { wireId: "w-bob" })).ok).toBe(true);
  expect((await op(object, "ana", "member.delete", { memberId: "eve" })).ok).toBe(true);
  // A change of a Wire or a group runs only when it gives nobody anything.
  const friends = {
    wireId: "w-friends",
    targetKind: "room",
    targetId: "team",
    who: "friends",
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const group = { memberId: "friends", kind: "set", name: "Friends" };
  for (const [name, input] of [
    ["wire.set", { ...friends, level: "use" }],
    ["wire.set", { ...friends, who: "agents" }],
    ["wire.set", { ...friends, targetId: "tools" }],
    ["wire.set", { ...friends, wireId: "w-agents", who: "agents", level: "control", asks: null }],
    ["wire.set", { ...friends, wireId: "w-guest", who: "guest", targetKind: "card", targetId: "page" }],
    [
      "wire.set",
      { ...friends, wireId: "w-ci", who: "ci", targetKind: "card", targetId: "shop", level: "control" },
    ],
    ["member.set", { ...group, memberIds: ["bob", "agent"] }],
    ["member.set", { ...group, name: "Others", memberIds: ["bob"] }],
    ["member.set", { ...group, memberId: null, memberIds: [] }],
    [
      "member.set",
      { memberId: "bob", kind: "leaf", name: "bob", verifier: "person", externalId: "x@example.com" },
    ],
  ] as const)
    expect((await op(object, "ana", name, input)).error, JSON.stringify(input)).toMatchObject({
      code: "paused",
      message: expect.stringContaining("waits for Resume"),
    });
  for (const [name, input] of [
    ["wire.set", { ...friends, ops: ["card.read"], needsPasskey: true, endsAt: 4102444800000 }],
    ["member.set", { ...group, memberIds: ["bob"] }],
    ["device.revoke", { memberId: "phone" }],
  ] as const) {
    const answer = await op(object, "ana", name, input);
    expect(answer.ok, JSON.stringify([name, answer])).toBe(true);
  }
  // An approval that nobody could give any more is refused as always, although its Wire gives nothing before Resume.
  for (const [name, input] of [
    ["member.set", { ...group, memberIds: [] }],
    ["member.delete", { memberId: "bob" }],
  ] as const)
    expect((await op(object, "ana", name, input)).error?.message, name).toContain("give every approval");
  // The last owner stays, also before Resume.
  expect((await op(object, "ana", "wire.delete", { wireId: "w-owner" })).error?.code).toBe("k105");
  // Resume needs the passkey, although the Wire of ana asks for none.
  expect((await op(object, "ana", "pause.set", { paused: false })).error?.code).toBe("passkey");
  expect((await request(object, "bob", "/api/state")).status).toBe(403);
  expect((await resume(object)).ok).toBe(true);
  expect(await inside(object, (sql) => [...loadGraph(sql).wires.keys()])).not.toContain("w-bob");
  for (const id of ["eve", "phone"])
    expect(await inside(object, (sql) => store.getMember(sql, id)), id).toBeNull();
  expect(await inside(object, (sql) => store.recentChanges(sql, 9).at(-1)?.summary)).toMatch(
    /^Came back from the copy of 22 Dec 2026/,
  );
});

it("says before Resume who comes back and what needs a hand", async () => {
  const { bytes } = await fullCopy(true, undefined, (sql) => {
    // An Undo brought this card back without its files, so its head names no version.
    sql.exec("INSERT INTO site_heads VALUES ('api', 'detached')");
  });
  await install(bytes);
  const object = crypto.randomUUID();
  await status(object);
  await quiet(object);
  await vi.waitFor(async () =>
    expect(await inside(object, (sql) => returnedCopy(sql)!.sitesChecked)).toBe(true),
  );
  const list = await review(object);
  expect(list).toMatchObject({
    madeAt: COPIED_AT,
    from: { address: ORIGIN.address, sameAccount: true },
    checked: true,
    before: null,
    owners: [{ memberId: "ana", email: "ana@example.com", added: false }],
    combinedApprovals: "off",
    secrets: [],
    webhooks: [{ cardId: "shop", name: "Shop", action: "hook", title: "Hook" }],
    addresses: { state: "unmanaged", unknown: [] },
  });
  expect(list.members[0]).toEqual({
    memberId: "ana",
    name: "ana",
    kind: "person",
    email: "ana@example.com",
    machineId: null,
    fullControl: "yes",
  });
  expect(Object.fromEntries(list.members.map(({ memberId, kind }) => [memberId, kind]))).toMatchObject({
    bob: "person",
    agent: "agent",
    "box-leaf": "machine",
    ci: "repository",
    phone: "token",
  });
  expect(list.members.find(({ memberId }) => memberId === "agent")?.machineId).toBe("box");
  expect(list.machines).toEqual([
    { cardId: "box", name: "box", state: "waiting", sshAgain: true },
    { cardId: "nas", name: "nas", state: "waiting", sshAgain: true },
  ]);
  // The version of this Site is not in the bucket any more.
  expect(list.sites).toEqual([{ cardId: "page", name: "page" }]);
});

it("in another account says which machines connect again and which Sites have no file", async () => {
  const { bytes, rights: before } = await fullCopy(false, "account-of-before");
  await install(bytes);
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  const list = await review(object);
  expect(list.from.sameAccount).toBe(false);
  expect(list.machines.map(({ state }) => state)).toEqual(["connect-again", "connect-again"]);
  expect(list.sites).toEqual([{ cardId: "page", name: "page" }]);
  await resume(object);
  expect(await inside(object, (sql) => rights(sql))).toEqual(before);
});

/** The ID of an installation, and the machine that keeps its copies. */
const keepsCopies = (sql: SqlStorage, installation: string) => {
  store.putMeta(sql, "installation_id", installation);
  store.putMeta(
    sql,
    "copies_machine",
    JSON.stringify({ cardId: "box", computer: "computer-of-box", clientId: `client-box-${OLD}` }),
  );
};

it("goes on in its folder on the same machine after Resume, and an empty new kitshn makes its own ID", async () => {
  const { bytes } = await fullCopy(false, undefined, (sql) => keepsCopies(sql, "the-id"));
  const object = crypto.randomUUID();
  await install(bytes);
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  const serves = (clientId: string) =>
    runInDurableObject(stub(object), (instance) => instance["copies"].servesMachine(clientId));
  /** The computer joins again, so its card has another login, and then it connects. */
  const joins = (clientId: string, computer: string) =>
    runInDurableObject(stub(object), (instance, { storage: { sql } }) => {
      const box = store.getCard(sql, "box")!;
      const machine = { ...(box.capabilities.place!.config["machine"] as object), clientId };
      const key = { kind: "public", publicKey: "k", fingerprint: "f" };
      const config = { ...box.capabilities.place!.config, machine: { ...machine, key } };
      store.putCard(sql, {
        ...box,
        capabilities: { ...box.capabilities, place: { ...box.capabilities.place!, config } },
      });
      instance["copies"].machineConnected("box" as CardId, computer);
    });
  await joins("client-again", "computer-of-box");
  expect(await serves("client-again")).toBe(false);
  await resume(object);
  expect(await serves("client-again")).toBe(true);
  await joins("client-other", "another-computer");
  expect(await serves("client-other")).toBe(false);
  expect(await inside(object, (sql) => store.getMeta(sql, "installation_id"))).toBe("the-id");

  Object.assign(testInstaller, { asked: undefined, owners: [] });
  const own = await Promise.all(
    [crypto.randomUUID(), crypto.randomUUID()].map((name) =>
      runInDurableObject(stub(name), async (instance, { storage: { sql } }) => {
        await instance["copies"].daily(COPIED_AT);
        return store.getMeta(sql, "installation_id");
      }),
    ),
  );
  expect(own[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(own[1]).toMatch(/^[0-9a-f-]{36}$/);
  expect(own[0]).not.toBe(own[1]);
});

describe("the owners that the installer names", () => {
  it("become owners when the copy does not know them, or knows them as a guest", async () => {
    const { bytes } = await fullCopy();
    await install(bytes);
    testInstaller.owners = ["new@example.com", "guest@example.com"];
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    // ana owns the copy, and the installer did not name them.
    expect((await request(object, "ana", "/api/state")).status).toBe(403);
    await inside(object, (sql) => {
      const { owners } = awaitsResume(sql)!;
      expect(owners.map(({ wire, was }) => [wire !== null, was])).toEqual([
        [true, "nobody"],
        [true, "guest"],
      ]);
      expect(owners[1]!.id).toBe("guest");
      const people = [...loadGraph(sql).wires.values()].flatMap(({ who }) =>
        who.startsWith("view:") ? [] : [who],
      );
      expect(people).toEqual(owners.map(({ id }) => id));
      expect(wholeGraph(sql).members.get("guest" as never)).not.toHaveProperty("guest");
    });
  });

  it("can take each other out, but the last one stays", async () => {
    const { bytes } = await fullCopy();
    await install(bytes);
    testInstaller.owners = ["ana@example.com", "new@example.com"];
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    const [, added] = (await review(object)).owners;
    expect((await op(object, "ana", "member.delete", { memberId: added!.memberId })).ok).toBe(true);
    const left = async () => (await review(object)).owners.map(({ email }) => email);
    expect(await left()).toEqual(["ana@example.com"]);
    // The installer still names them, but nobody changed that since. So a restart brings nobody back.
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect(await left()).toEqual(["ana@example.com"]);
    expect((await request(object, "new", "/api/state")).status).toBe(403);
    expect((await resume(object)).ok).toBe(true);
    expect(await inside(object, (sql) => store.leafIdOf(sql, "person", "new@example.com"))).toBeNull();

    // ana owns kitshn too, but the installer named only the new owner. So nobody else gets in before Resume.
    await install(bytes);
    testInstaller.owners = ["new@example.com"];
    const other = crypto.randomUUID();
    await status(other);
    await quiet(other);
    const [only] = await inside(other, (sql) => returnedCopy(sql)!.owners);
    expect((await op(other, "new", "member.delete", { memberId: only!.id })).error?.code).toBe("k105");
  });

  it("get no answer any more once somebody took their full control", async () => {
    const { bytes } = await fullCopy();
    await install(bytes);
    testInstaller.owners = ["ana@example.com", "new@example.com"];
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    expect((await request(object, "new", "/api/state")).status).toBe(200);
    const [, added] = (await review(object)).owners;
    const wires = await inside(object, (sql) =>
      [...wholeGraph(sql).wires.values()].flatMap(({ id, who }) => (who === added!.memberId ? [id] : [])),
    );
    expect(wires).toHaveLength(1);
    expect((await op(object, "ana", "wire.delete", { wireId: wires[0] })).ok).toBe(true);
    expect((await request(object, "new", "/api/state")).status).toBe(403);
    expect((await op(object, "new", "pause.set", { paused: false }, true)).error?.message).toContain(
      "the installer named",
    );
    expect((await review(object)).owners.map(({ email }) => email)).toEqual(["ana@example.com"]);
  });

  it("change with the next run of the installer, so a wrong email locks nobody out", async () => {
    const { bytes } = await fullCopy();
    await install(bytes);
    // The copy knows nobody with the first email, and guest only as a guest.
    testInstaller.owners = ["new@example.com", "guest@example.com"];
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    // An unread body would hold up the next restart.
    expect(await (await request(object, "new", "/api/state")).json()).toHaveProperty("viewer");
    testInstaller.owners = ["ana@example.com"];
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect((await request(object, "ana", "/api/state")).status).toBe(200);
    expect((await review(object)).owners.map(({ email }) => email)).toEqual(["ana@example.com"]);
    // The wrong ones keep nothing that the installer gave them, also after Resume.
    expect((await request(object, "new", "/api/state")).status).toBe(403);
    expect((await resume(object)).ok).toBe(true);
    await inside(object, (sql) => {
      expect(store.leafIdOf(sql, "person", "new@example.com")).toBeNull();
      // A guest again, with their own name. A Member would get everything that all people get.
      expect(store.getMember(sql, "guest")!.body).toEqual({ name: "guest", guest: true });
      const full = [...wholeGraph(sql).wires.values()].filter(({ targetId }) => targetId === KITSHN_ROOM_ID);
      expect(full.map(({ who }) => who)).not.toContain("guest");
    });
  });

  it("stay out once somebody took them out, whomever else the installer names later", async () => {
    const { bytes } = await fullCopy();
    await install(bytes);
    testInstaller.owners = ["ana@example.com", "new@example.com"];
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    const [, added] = (await review(object)).owners;
    expect((await op(object, "ana", "member.delete", { memberId: added!.memberId })).ok).toBe(true);
    testInstaller.owners = ["ana@example.com", "new@example.com", "dan@example.com"];
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect((await review(object)).owners.map(({ email }) => email)).toEqual([
      "ana@example.com",
      "dan@example.com",
    ]);
    // An unread body would hold up the next restart.
    expect(await (await request(object, "new", "/api/state")).json()).toHaveProperty("error");
    expect(await (await request(object, "dan", "/api/state")).json()).toHaveProperty("viewer");

    // Whoever runs the installer controls the account. A run that names only them would else lock everybody out.
    testInstaller.owners = ["new@example.com"];
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect((await review(object, "new")).owners.map(({ email }) => email)).toEqual(["new@example.com"]);
    expect((await request(object, "dan", "/api/state")).status).toBe(403);
  });
});

describe("a copy that does not come back into an empty kitshn", () => {
  const edited = (bytes: Uint8Array, change: (text: string) => string) =>
    new TextEncoder().encode(change(new TextDecoder().decode(bytes)));
  it.each([
    ["seal", (bytes: Uint8Array) => edited(bytes, (text) => text.replace('"Shop"', '"Shoq"'))],
    [
      "newer",
      (bytes: Uint8Array) =>
        edited(bytes, (text) => text.replace(`{"form":${COPY_FORM}`, `{"form":${COPY_FORM + 1}`)),
    ],
    ["not-a-copy", () => new TextEncoder().encode("hello")],
  ] as const)("stays shut and says %s, and the right file goes on", async (code, change) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes, rights: before } = await fullCopy();
    await install(change(bytes));
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual({ state: "failed", code });
    // It is no new kitshn: no table, no owner, and nobody gets an answer.
    expect(await inside(object, tablesOf)).toEqual([]);
    expect(await (await request(object, "ana", "/api/state")).text()).toContain("waits for its copy");
    await inside(object, (_, { storage }) => storage.deleteAlarm());
    await runInDurableObject(stub(object), (instance) => instance.alarm());
    expect(await inside(object, tablesOf)).toEqual([]);
    await install(bytes);
    const alarm = vi.spyOn(TestKitshnV3.prototype, "alarm").mockResolvedValue();
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    // The alarm that fired while kitshn was shut is used up, and the start after it sets the next one.
    await setsAlarm(object, alarm);
    await quiet(object);
    await resume(object);
    expect(await inside(object, (sql) => rights(sql))).toEqual(before);
  });

  it("stays shut with a wrong recovery key, and the right one goes on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes } = await fullCopy();
    await install(bytes);
    testInstaller.copyKey = "another-key-with-at-least-32-characters";
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual({ state: "failed", code: "seal" });
    testInstaller.copyKey = null;
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "failed", code: "no-key" });
    testInstaller.copyKey = RECOVERY_KEY;
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    await resume(object);
    expect((await op(object, "ana", "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
      value: SECRET,
    });
  });

  it("comes back with a note of a moved Site that nobody can read, and keeps it", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const note = "no JSON";
    const { bytes } = await fullCopy(false, ORIGIN.account, (sql) =>
      store.putPluginKv(sql, "moved-sites", "site", new TextEncoder().encode(note).buffer as ArrayBuffer),
    );
    await install(bytes);
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect((await resume(object)).ok).toBe(true);
    const alarm = vi.fn(async () => {});
    await runInDurableObject(stub(object), async (instance, { storage }) => {
      const run = instance.alarm.bind(instance);
      await storage.deleteAlarm();
      Object.assign(instance, { alarm });
      await run();
    });
    await setsAlarm(object, alarm);
    const blob = await inside(object, (sql) => store.getPluginKv(sql, "moved-sites", "site")!);
    expect(new TextDecoder().decode(blob)).toBe(note);
    expect(said.mock.calls.flat().join()).toContain("Invalid note of a moved site");
  });

  it("tries again by itself when the storage did not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes } = await fullCopy();
    await install(bytes);
    testBucket.wrap = (bucket) =>
      new Proxy(bucket, {
        get: (target, name) =>
          name === "get" ? () => Promise.reject(new Error("down")) : Reflect.get(target, name, target),
      });
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual({ state: "waiting", code: "storage" });
    testBucket.wrap = sameBucket;
    // Not at every question.
    expect((await status(object)).state).toBe("waiting");
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 6_000);
    expect(await status(object)).toEqual(DONE);
  });

  it("says when the file is gone, the storage is off or nobody is named", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes } = await fullCopy();
    await RELEASE_BUCKET.delete(await install(bytes));
    expect(await status(crypto.randomUUID())).toEqual({ state: "failed", code: "file-missing" });
    await install(bytes);
    testInstaller.owners = [];
    expect(await status(crypto.randomUUID())).toEqual({ state: "failed", code: "no-owner" });
    testInstaller.owners = ["ana@example.com"];
    testBucket.wrap = () => null;
    expect(await status(crypto.randomUUID())).toEqual({ state: "failed", code: "no-storage" });
  });

  it("never becomes a new kitshn because of a request that it cannot read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    testInstaller.asked = "{";
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual({ state: "failed", code: "failed" });
    expect(await inside(object, tablesOf)).toEqual([]);
  });

  it("holds no half of a copy when its rows do not fit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes } = await fullCopy();
    const broken = JSON.parse(new TextDecoder().decode(bytes)) as {
      tables: Record<string, { rows: unknown[] }>;
    };
    broken.tables["wires"]!.rows[0] = ["w"];
    await install(new TextEncoder().encode(JSON.stringify(broken).replace(/\}$/, "}\n")), {
      key: "lost",
    });
    testInstaller.asked = testInstaller.asked!.replace(/"seal":"[^"]*"/, `"seal":"${"a".repeat(64)}"`);
    const object = crypto.randomUUID();
    expect(await status(object)).toEqual({ state: "failed", code: "not-a-copy" });
    expect(await inside(object, tablesOf)).toEqual([]);
  });
});

it("without the recovery key every secret keeps its name and asks for a new value", async () => {
  const { bytes, rights: before } = await fullCopy();
  testInstaller.copyKey = null;
  await install(bytes, { key: "lost" });
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  const list = await review(object);
  expect(list.checked).toBe(false);
  expect(list.secrets).toEqual([{ cardId: "vault", name: "vault", keys: ["TOKEN"] }]);
  await resume(object);
  expect(await inside(object, (sql) => rights(sql))).toEqual(before);
  const keys = (await op(object, "ana", "secrets.list", { cardId: "vault" })).data!["keys"] as {
    key: string;
  }[];
  expect(keys.map(({ key }) => key)).toEqual(["PORT", "TOKEN"]);
  const missing = await op(object, "ana", "secrets.read", { cardId: "vault", key: "TOKEN" });
  expect(missing.error).toMatchObject({
    code: "not-found",
    message: expect.stringContaining("Set it again"),
  });
  // An app that takes it misses it as any other key.
  const env = {
    TOKEN: { kind: "secret", from: "vault" },
    PORT: { kind: "value", type: "string", from: "vault" },
  };
  const check = await op(object, "ana", "stores.check", { cardId: "shop", env });
  expect(check.data?.["blocksDeploy"], JSON.stringify(check)).toEqual(["TOKEN"]);
  const given = { cardId: "vault", key: "TOKEN", value: "new", preview: false };
  expect((await op(object, "ana", "secrets.set", given)).ok).toBe(true);
  expect((await op(object, "ana", "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
    value: "new",
  });
});

it("asks for a new value of a secret that its own key does not open", async () => {
  const { bytes } = await fullCopy(false, undefined, (sql) => {
    sql.exec(
      "INSERT INTO \"values\" (card_id, key, value, encrypted) VALUES ('vault', 'OLDER', 'v1.AAAA.AAAA', 1)",
    );
  });
  testInstaller.key = RECOVERY_KEY;
  await install(bytes);
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  expect((await review(object)).secrets).toEqual([{ cardId: "vault", name: "vault", keys: ["OLDER"] }]);
});

it("keeps its own key, and seals the secrets of the copy with it", async () => {
  const { bytes } = await fullCopy(false, undefined, (sql) => {
    store.putMeta(sql, "recovery_key_seen", "1");
    // One that an even older key sealed.
    sql.exec(
      "INSERT INTO \"values\" (card_id, key, value, encrypted) VALUES ('vault', 'OLDER', 'v1.AAAA.AAAA', 1)",
    );
  });
  await install(bytes);
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  expect((await review(object)).secrets).toEqual([{ cardId: "vault", name: "vault", keys: ["OLDER"] }]);
  await resume(object);
  const read = async () => (await op(object, "ana", "secrets.read", { cardId: "vault", key: "TOKEN" })).data;
  expect(await read()).toEqual({ value: SECRET });
  // The installer names the key of the copy no more, and nothing needs it.
  Object.assign(testInstaller, { asked: undefined, copyKey: null });
  await evictDurableObject(stub(object));
  expect(await read()).toEqual({ value: SECRET });
  // Its owner saw the key of the kitshn before, never this one. Its own copies need this one.
  await inside(object, async (sql) => {
    expect(store.getMeta(sql, "recovery_key_seen")).toBeNull();
    const own = await copyOf(sql, COPIED_AT, ORIGIN);
    expect((await openCopy(own, RECOVERY_KEY)).tables["values"]!.rows).not.toEqual(
      (await openCopy(bytes, RECOVERY_KEY)).tables["values"]!.rows,
    );
  });
});

describe("a kitshn with data", () => {
  /** ana's kitshn as it came back, and then changed. */
  async function running() {
    const { bytes } = await fullCopy(true);
    const object = crypto.randomUUID();
    await install(bytes);
    await status(object);
    await quiet(object);
    await resume(object);
    await inside(object, (sql) => {
      store.putRoom(sql, { id: "later", name: "Later", parentRoomId: null });
      store.deleteMember(sql, "bob");
      sql.exec(
        "INSERT INTO cf_objects VALUES ('access_app', 'later:later.example.com', '{}', ?, NULL, NULL)",
        JSON.stringify({
          id: "app-later",
          aud: "a",
          body: { name: "kitshn later", domain: "later.example.com" },
        }),
      );
      sql.exec("INSERT INTO secrets VALUES ('ssh-ca', 'the-ca')");
    });
    return { object, bytes };
  }
  const rooms = (object: string) => inside(object, (sql) => [...wholeGraph(sql).rooms.keys()]);

  it("keeps its data when a copy comes without the explicit setting, and gets no second chance later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { object } = await running();
    const other = await fullCopy(false, undefined, (sql) => store.putLayout(sql, "map", { zoom: 9 }));
    const file = await install(other.bytes);
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "refused", code: "not-empty" });
    await quiet(object);
    expect(await rooms(object)).toContain("later");
    // An unread body would hold up the next restart.
    expect(await (await request(object, "ana", "/api/state")).json()).toMatchObject({ viewer: "ana" });
    // A refused request never runs later, whatever its setting says then.
    testInstaller.asked = testInstaller.asked!.replace('"replace":false', '"replace":true');
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "refused", code: "not-empty" });
    expect(await rooms(object)).toContain("later");
    expect(await fileIsThere(file)).toBe(true);
  });

  it("takes only a copy of its own account that its key opens", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { object } = await running();
    const foreign = await fullCopy(false, "account-of-before");
    await install(foreign.bytes, { replace: true });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "refused", code: "other-account" });
    const text = new TextDecoder().decode(foreign.bytes);
    const changed = new TextEncoder().encode(text.replace("account-of-before", ORIGIN.account));
    // Nobody can replace data with a file that nobody can check.
    for (const [key, code] of [
      ["lost", "no-key"],
      ["own", "seal"],
      ["given", "seal"],
    ] as const) {
      await install(changed, { replace: true, key });
      await evictDurableObject(stub(object));
      expect(await status(object), key).toEqual({ state: "refused", code });
    }
    expect(await rooms(object)).toContain("later");
  });

  it("changes nothing when it cannot keep its present state first", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { object } = await running();
    const older = await fullCopy(false, undefined, (sql) => store.putLayout(sql, "map", { zoom: 9 }));
    await install(older.bytes, { replace: true });
    testBucket.wrap = (bucket) =>
      new Proxy(bucket, {
        get: (target, name) =>
          name === "put" ? () => Promise.reject(new Error("full")) : Reflect.get(target, name, target),
      });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "refused", code: "safety-copy" });
    expect(await rooms(object)).toContain("later");
    expect(await inside(object, (sql) => awaitsResume(sql))).toBeNull();
  });

  for (const [what, now, then, moves] of [
    ["keeps a no from after the copy", moveNever, () => {}, false],
    [
      "keeps an off that only History knows",
      (sql) => {
        store.putMeta(sql, "identity-switch", JSON.stringify({ state: "off" }));
        const summary = { says: "Turned off combined approvals and trusted devices" };
        const none = { patch: [], undoes: null, undoBlocked: null };
        store.addChange(sql, { at: Date.now(), member: "ana", summary, ...none });
      },
      () => {},
      false,
    ],
    ["keeps the no of the copy", () => {}, moveNever, false],
    [
      "forgets the no of the copy where somebody turned them on since",
      (sql) => (moveAgain(sql), store.putMeta(sql, "identity-switch", JSON.stringify({ state: "on" }))),
      moveNever,
      true,
    ],
    ["moves by itself where nobody ever said no", () => {}, () => {}, true],
  ] as [string, (sql: SqlStorage) => void, (sql: SqlStorage) => void, boolean][])
    it(`about combined approvals: ${what}`, async () => {
      const { object } = await running();
      // The full installation holds something under every key.
      const nobody = (sql: SqlStorage) =>
        sql.exec("DELETE FROM meta WHERE key IN ('identity-switch', 'identity-move', 'identity-stays-off')");
      const older = await fullCopy(true, undefined, (sql) => (nobody(sql), then(sql)));
      await inside(object, (sql) => (nobody(sql), now(sql)));
      await install(older.bytes, { replace: true });
      await evictDurableObject(stub(object));
      expect(await status(object)).toEqual(DONE);
      expect(await inside(object, movesByItself)).toBe(moves);
    });
  const bare = (sql: SqlStorage) =>
    sql.exec("DELETE FROM meta WHERE key IN ('identity-switch', 'identity-move', 'identity-stays-off')");
  const on = (sql: SqlStorage, member: string) => {
    store.putMeta(sql, "identity-switch", JSON.stringify({ state: "on" }));
    store.addChange(sql, {
      at: Date.now(),
      member,
      summary: { says: "Turned on combined approvals and trusted devices" },
      patch: [],
      undoes: null,
      undoBlocked: null,
    });
  };
  const goesBack = async (object: string, zoom: number, change: (sql: SqlStorage) => void) => {
    const { bytes } = await fullCopy(true, undefined, (sql) => {
      store.putLayout(sql, "map", { zoom });
      bare(sql);
      change(sql);
    });
    await install(bytes, { replace: true });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
  };
  it("keeps the no of a copy where only kitshn itself turned them on", async () => {
    const { object } = await running();
    await inside(object, (sql) => (bare(sql), on(sql, "kitshn")));
    await goesBack(object, 11, moveNever);
    expect(await inside(object, movesByItself)).toBe(false);
  });
  it("keeps the yes of a person through two returns in a row", async () => {
    const { object } = await running();
    await inside(object, (sql) => (bare(sql), moveAgain(sql), on(sql, "ana")));
    await goesBack(object, 12, moveNever);
    expect(await inside(object, movesByItself)).toBe(true);
    await goesBack(object, 13, moveNever);
    expect(await inside(object, movesByItself)).toBe(true);
  });
  it("keeps the yes of a person that only History knew, also once History forgets it", async () => {
    for (const [who, moves] of [
      ["ana", true],
      ["kitshn", false],
    ] as const) {
      const { object } = await running();
      await runInDurableObject(stub(object), (_, { storage }) => {
        const { sql } = storage;
        bare(sql);
        on(sql, who);
        // The update that brings the setting for History.
        sql.exec("DROP TABLE app_noes");
        store.putMeta(sql, "v3_additions", "older");
        migrateV3(storage);
        sql.exec("DELETE FROM changes");
      });
      await goesBack(object, 15, moveNever);
      expect([who, await inside(object, movesByItself)]).toEqual([who, moves]);
    }
  });
  it("keeps the yes of a person whose start still waits or ended without success", async () => {
    const { object } = await running();
    await inside(object, (sql) => (bare(sql), moveAgain(sql)));
    await goesBack(object, 14, moveNever);
    expect(await inside(object, movesByItself)).toBe(true);
  });
  it("keeps a no through two returns in a row", async () => {
    const { object } = await running();
    await inside(object, (sql) => (bare(sql), moveNever(sql)));
    await goesBack(object, 15, () => {});
    await goesBack(object, 16, moveAgain);
    expect(await inside(object, movesByItself)).toBe(false);
  });
  it("goes back to its own copy as a whole, and keeps the state of before", async () => {
    const { object } = await running();
    const older = await fullCopy(false, undefined, (sql) => {
      store.putLayout(sql, "map", { zoom: 9 });
      keepsCopies(sql, "the-id-of-then");
      store.putCard(
        sql,
        card("cut", {
          capabilities: {
            place: {
              kind: "machine",
              machine: { clientId: "gone", serviceTokenId: "gone", tunnelId: "gone" },
            },
          },
        }),
      );
    });
    await inside(object, (sql) => {
      // An owner stopped these two since.
      store.putMeta(sql, "oauth_apps", "off");
      store.putMeta(sql, "installation_id", "the-id-of-now");
      store.deleteMeta(sql, "copies_machine");
      // A computer that connected again after the copy, and a machine that joined after it.
      sql.exec(
        "UPDATE card_capabilities SET config = json_set(config, '$.machine.clientId', 'client-new') WHERE card_id = 'box' AND capability = 'place'",
      );
      store.putCard(
        sql,
        card("late", {
          capabilities: {
            place: {
              kind: "machine",
              machine: { clientId: "c", serviceTokenId: "token-late", tunnelId: "tunnel-late" },
            },
          },
        }),
      );
    });
    await install(older.bytes, { replace: true });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect(await rooms(object)).not.toContain("later");
    const list = await review(object);
    expect(list.members.map(({ memberId }) => memberId)).toContain("bob");
    // Its own SSH key stayed, so no machine needs a command as root.
    expect(list.machines.map(({ cardId, state, sshAgain }) => [cardId, state, sshAgain])).toEqual([
      ["box", "waiting", false],
      ["cut", "connect-again", false],
      ["nas", "waiting", false],
    ]);
    await inside(object, (sql) => {
      const machine = (id: string) => store.getCapability(sql, id, "place")!.config["machine"] as object;
      expect(machine("box")).toHaveProperty("clientId", "client-new");
      expect(machine("cut")).not.toHaveProperty("clientId");
      // The reconciler finds what was made after the copy, and the alarm ends the credentials of the lost machine.
      expect(store.getCfObject(sql, "access_app", "later:later.example.com")?.applied).toHaveProperty("id");
      expect(store.getSecret(sql, "ssh-ca")).toBe("the-ca");
      // The same installation, and no copy goes where no owner wants it any more.
      expect(store.getMeta(sql, "installation_id")).toBe("the-id-of-now");
      expect(store.getMeta(sql, "copies_machine")).toBeNull();
      expect(appsOn(sql)).toBe(false);
    });
    await vi.waitFor(async () =>
      expect(await runInDurableObject(stub(object), (instance) => instance.account.calls)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^DELETE .*\/service_tokens\/token-late$/),
          expect.stringMatching(/^DELETE .*\/cfd_tunnel\/tunnel-late$/),
        ]),
      ),
    );
    const saved = await runInDurableObject(
      stub(object),
      async (_, { id }) =>
        new Uint8Array(
          await (await ownPages(RELEASE_BUCKET, id).get(COPIES_PREFIX + list.before))!.arrayBuffer(),
        ),
    );
    const before = await openCopy(saved, OWN_KEY);
    expect(before.tables["rooms"]!.rows.map(([id]) => id)).toContain("later");
    // The way back is the same way, and it needs no key but the one that kitshn has.
    testInstaller.copyKey = null;
    await install(saved, { replace: true, key: "own" });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect(await rooms(object)).toContain("later");
    await resume(object);
    expect((await op(object, "ana", "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
      value: SECRET,
    });
  });

  it("takes the key of the visitor IDs with the blocks of the copy, and keeps its own for a copy without one", async () => {
    const { object } = await running();
    const key = () => inside(object, (sql) => store.getMeta(sql, "site_visitor_key"));
    const back = async (inCopy: string | null) => {
      const { bytes } = await fullCopy(false, undefined, (sql) => {
        if (inCopy === null) store.deleteMeta(sql, "site_visitor_key");
        else store.putMeta(sql, "site_visitor_key", inCopy);
      });
      await install(bytes, { replace: true });
      await evictDurableObject(stub(object));
      expect(await status(object)).toEqual(DONE);
      await quiet(object);
    };
    await inside(object, (sql) => store.putMeta(sql, "site_visitor_key", "of-now"));
    await back(null);
    expect(await key()).toBe("of-now");
    await back("of-the-copy");
    expect(await key()).toBe("of-the-copy");
  });

  const DAY = 24 * 60 * 60 * 1000;
  /** The name of a version that somebody made that many days from now. */
  const at = (days: number, letter: string) =>
    `${new Date(Date.now() + days * DAY).toISOString().replace(/[-:.TZ]/g, "")}-${letter.repeat(22)}`;
  const live = (sql: SqlStorage, cardId: string, revision: string) => {
    sql.exec("DELETE FROM site_releases WHERE card_id = ?", cardId);
    sql.exec(
      `INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, current, plan)
       VALUES (?, ?, 'ana', ?, '{}', 'confirmed', 1, '{"previous":null}')`,
      revision,
      cardId,
      revision,
    );
    sql.exec("INSERT OR REPLACE INTO site_heads VALUES (?, ?)", cardId, revision);
  };
  const site = (id: string) =>
    card(id, {
      capabilities: { workload: { driver: "site", hostname: `${id}.example.com` } },
    });
  const fileOf = (cardId: string, revision: string) => `site-releases/${cardId}/${revision}/index.html`;
  const comesBack = async (object: string) => {
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    await vi.waitFor(async () =>
      expect(await inside(object, (sql) => returnedCopy(sql)!.sitesChecked)).toBe(true),
    );
  };
  /** No alarm runs by itself, so no other clean-up removes a file that the test just put there, or runs beside `cleanUp`. */
  const holdAlarm = () => vi.spyOn(TestKitshnV3.prototype, "alarm").mockResolvedValue();
  /** What the alarm does with the files of Sites after that many days, as often as it needs. */
  const cleanUp = (object: string, days: number, cards: readonly string[]) =>
    runInDurableObject(stub(object), async (instance, { storage }) => {
      const now = Date.now() + days * DAY;
      // The public pages are not part of this test.
      storage.sql.exec("DELETE FROM public_pages");
      store.putMeta(storage.sql, "pages_known", "1");
      store.deleteMeta(storage.sql, "pages_dirty");
      const purged = await instance.purgeDeletedSites(now);
      for (const id of cards)
        storage.sql.exec(
          "INSERT OR REPLACE INTO plugin_kv (plugin_kind, scope_key, blob) VALUES ('site-prune', ?, CAST('1' AS BLOB))",
          id,
        );
      await instance.pruneReleases(now);
      await instance.pruneReleases(now + 2 * 60 * 1000);
      return purged;
    });
  /** What the alarm does once a day with the copies. */
  const copiesOfDay = (object: string, days: number) =>
    runInDurableObject(stub(object), (instance) => instance["copies"].daily(Date.now() + days * DAY));

  it("keeps the files of every Site as long as the copy of the state before", async () => {
    holdAlarm();
    const [first, second, only, goneFirst, goneSecond] = [
      at(-20, "a"),
      at(-10, "b"),
      at(-9, "c"),
      at(-20, "d"),
      at(-10, "e"),
    ];
    // The test bucket is one for all objects of this file.
    const [page, late, gone] = ["page", `late-${crypto.randomUUID()}`, `gone-${crypto.randomUUID()}`];
    const { object } = await running();
    const older = await fullCopy(false, undefined, (sql) => {
      live(sql, page, first);
      store.putCard(sql, site(gone));
      live(sql, gone, goneFirst);
    });
    await inside(object, (sql) => {
      live(sql, page, second);
      // One that somebody made after the copy, and one that somebody deleted after it.
      store.putCard(sql, site(late));
      live(sql, late, only);
      sql.exec("INSERT INTO site_heads VALUES (?, ?)", gone, goneSecond);
    });
    const files = [
      fileOf(page, first),
      fileOf(page, second),
      fileOf(late, only),
      fileOf(gone, goneFirst),
      fileOf(gone, goneSecond),
    ];
    const stray = fileOf(page, at(-15, "f"));
    for (const file of [...files, stray]) await RELEASE_BUCKET.put(file, "x");
    const there = async () => {
      const found = await Promise.all(files.map(async (file) => ((await fileIsThere(file)) ? [file] : [])));
      return found.flat();
    };
    await install(older.bytes, { replace: true });
    await comesBack(object);
    const { before } = await review(object);
    await resume(object);
    await quiet(object);
    expect(await cleanUp(object, 29, [page, gone])).toEqual([]);
    // Also long after the month, when the daily run could not remove the copy.
    expect(await cleanUp(object, 90, [page, gone])).toEqual([]);
    expect(await there()).toEqual(files);
    // The clean-up runs, and a file that no copy needs goes as always.
    expect(await fileIsThere(stray)).toBe(false);

    // Another old copy in between changes nothing about that.
    const another = await fullCopy(false, undefined, (sql) => {
      store.putLayout(sql, "map", { zoom: 9 });
      live(sql, page, first);
    });
    await install(another.bytes, { replace: true });
    await comesBack(object);
    await resume(object);
    await quiet(object);
    expect(await cleanUp(object, 90, [page, gone])).toEqual([]);
    expect(await there()).toEqual(files);

    // The copy of the state before comes back with the files of all of its Sites.
    const saved = await runInDurableObject(
      stub(object),
      async (_, { id }) =>
        new Uint8Array(await (await ownPages(RELEASE_BUCKET, id).get(COPIES_PREFIX + before))!.arrayBuffer()),
    );
    await install(saved, { replace: true, key: "own" });
    await comesBack(object);
    expect((await review(object)).sites).toEqual([]);
    expect(await inside(object, (sql) => [...wholeGraph(sql).cards.keys()])).toContain(late);
    await resume(object);
    await quiet(object);
    expect(await there()).toEqual(files);

    // Once the copies are gone, only what is live stays, and nothing of the deleted Site.
    await copiesOfDay(object, 32);
    expect(await inside(object, kinds)).not.toContain("site-kept");
    expect((await cleanUp(object, 32, [page, gone])).toSorted()).toEqual([gone, "old-page"]);
    expect(await there()).toEqual([
      fileOf(page, second),
      fileOf(late, only),
      fileOf(gone, goneFirst),
      fileOf(gone, goneSecond),
    ]);
  });

  it("keeps no file for ever when a Site came back without its own", async () => {
    holdAlarm();
    const [first, second] = [at(-20, "a"), at(-10, "b")];
    const page = `empty-${crypto.randomUUID()}`;
    const { object } = await running();
    // The files of the older version are gone already.
    const older = await fullCopy(false, undefined, (sql) => {
      store.putCard(sql, site(page));
      live(sql, page, first);
    });
    await inside(object, (sql) => {
      store.putCard(sql, site(page));
      live(sql, page, second);
    });
    await RELEASE_BUCKET.put(fileOf(page, second), "x");
    await install(older.bytes, { replace: true });
    await comesBack(object);
    expect((await review(object)).sites.map(({ cardId }) => cardId)).toContain(page);
    await resume(object);
    await quiet(object);
    await cleanUp(object, 29, [page]);
    expect(await fileIsThere(fileOf(page, second))).toBe(true);
    await copiesOfDay(object, 32);
    await cleanUp(object, 32, []);
    expect(await fileIsThere(fileOf(page, second))).toBe(false);
  });

  it("leaves no list behind for machines that connect by themselves", async () => {
    const { object } = await running();
    const older = await fullCopy(false, undefined, (sql) => {
      sql.exec("DELETE FROM card_capabilities WHERE capability = 'actions'");
      sql.exec("DELETE FROM cards WHERE id = 'page'");
    });
    // Its key is still the same, and an owner saved it already.
    await inside(object, (sql) => store.putMeta(sql, "recovery_key_seen", "1"));
    await install(older.bytes, { replace: true });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect((await review(object)).machines.map(({ state }) => state)).toEqual(["waiting", "waiting"]);
    await resume(object);
    expect(await (await request(object, "ana", "/api/state")).json()).not.toHaveProperty("returned");
  });

  it("changes nothing for a second run with the same file, or when an earlier version of the Worker comes back", async () => {
    const { object, bytes } = await running();
    const first = testInstaller.asked;
    await install(bytes, { replace: true });
    await evictDurableObject(stub(object));
    // Somebody resumed since, so the installer does not say that kitshn is closed.
    expect(await status(object)).toEqual({ state: "ready", code: null });
    expect(await rooms(object)).toContain("later");
    expect(await inside(object, (sql) => awaitsResume(sql))).toBeNull();
    // Another copy, and then the Worker of before with its older request.
    const other = await fullCopy(false, undefined, (sql) => store.putLayout(sql, "map", { zoom: 9 }));
    await install(other.bytes, { replace: true });
    await evictDurableObject(stub(object));
    await status(object);
    const returnedAt = await inside(object, (sql) => returnedCopy(sql)!.returnedAt);
    testInstaller.asked = first!;
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    expect(await inside(object, (sql) => returnedCopy(sql)!.returnedAt)).toBe(returnedAt);
  });

  it("notes its request before the first step, so a stop in the middle ends it for good", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { object } = await running();
    const asked = JSON.stringify({
      file: `deploys/kitshn-import-${"x".repeat(32)}.json`,
      seal: "b".repeat(64),
      key: "own",
      replace: true,
    });
    const noted = await inside(object, async (sql, { storage }) => {
      let during: string | null = null;
      const returns = new Returns({
        storage: () => storage,
        bucket: () =>
          ({
            get: async () => {
              during = store.getMeta(sql, "copy_requests");
              return null;
            },
          }) as never,
        masterKey: () => OWN_KEY,
        copyKey: () => null,
        account: () => ORIGIN.account,
        copies: () => ({ beforeReturn: async () => "" }),
        owners: () => ["ana@example.com"],
        background: () => {},
      });
      await returns.run(returns.pending(asked)!);
      expect(returns.status(asked)).toEqual({ state: "refused", code: "file-missing" });
      return during;
    });
    expect(noted).toContain('"interrupted"');
  });

  it("keeps its data when the object stops in the middle", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { object } = await running();
    const older = await fullCopy(false, undefined, (sql) => store.putLayout(sql, "map", { zoom: 9 }));
    await install(older.bytes, { replace: true });
    const { file } = JSON.parse(testInstaller.asked!) as { file: string };
    // What a start left that ended after its first step.
    await inside(object, (sql) =>
      store.putMeta(sql, "copy_requests", JSON.stringify([{ file, code: "interrupted" }])),
    );
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "refused", code: "interrupted" });
    expect(await rooms(object)).toContain("later");
  });
});

it("waits less than 30 seconds for the storage in all", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { bytes } = await fullCopy(true);
  const object = crypto.randomUUID();
  await install(bytes);
  await status(object);
  await quiet(object);
  await resume(object);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const start = now;
  const allowed: number[] = [];
  const returns = await inside(object, async (_, { storage }) => {
    const asked = JSON.stringify({
      file: `deploys/kitshn-import-${"y".repeat(32)}.json`,
      seal: "c".repeat(64),
      key: "given",
      replace: true,
    });
    const returns = new Returns({
      storage: () => storage,
      bucket: () =>
        ({
          get: async () => {
            now += 20_000;
            return { size: bytes.length, arrayBuffer: async () => ((now += 3_000), bytes.slice().buffer) };
          },
        }) as never,
      masterKey: () => OWN_KEY,
      copyKey: () => RECOVERY_KEY,
      account: () => ORIGIN.account,
      copies: () => ({
        beforeReturn: async (waitMs) => {
          allowed.push(waitMs);
          throw new Error("late");
        },
      }),
      owners: () => ["ana@example.com"],
      background: () => {},
    });
    await returns.run(returns.pending(asked)!);
    return returns.status(asked).state;
  });
  expect(returns).toBe("refused");
  expect(allowed).toHaveLength(1);
  expect(now - start + allowed[0]!).toBeLessThanOrEqual(25_000);
});

it("deletes the file of the copy, also when the first try fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { bytes } = await fullCopy();
  const file = await install(bytes);
  testBucket.wrap = (bucket) =>
    new Proxy(bucket, {
      get: (target, name) =>
        name === "delete" ? () => Promise.reject(new Error("down")) : Reflect.get(target, name, target),
    });
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  expect(await fileIsThere(file)).toBe(true);
  testBucket.wrap = sameBucket;
  await evictDurableObject(stub(object));
  expect(await status(object)).toEqual(DONE);
  await vi.waitFor(async () => expect(await fileIsThere(file)).toBe(false));
  await vi.waitFor(async () =>
    expect(await inside(object, (sql) => returnedCopy(sql)!.filesGone)).toBe(true),
  );
});

it("deletes nothing for good before Resume", async () => {
  const { bytes } = await fullCopy();
  await install(bytes);
  const object = crypto.randomUUID();
  await status(object);
  await quiet(object);
  const purge = await runInDurableObject(stub(object), async (instance) => {
    const spies = [vi.spyOn(instance, "purgeDeletedSites"), vi.spyOn(instance, "pruneReleases")];
    await instance.alarm();
    return spies.map((spy) => spy.mock.calls.length);
  });
  expect(purge).toEqual([0, 0]);
  await resume(object);
  await quiet(object);
  const after = await runInDurableObject(stub(object), async (instance) => {
    const spy = vi.spyOn(instance, "purgeDeletedSites");
    await instance.alarm();
    return spy.mock.calls.length;
  });
  expect(after).toBeGreaterThan(0);
});

it.each([
  ["with combined approvals", true],
  ["without them", false],
])("ends a share that ran out before Resume, %s, and its alarm rests after that", async (_, identity) => {
  const { bytes } = await fullCopy(identity, ORIGIN.account, (sql) =>
    sql.exec("UPDATE wires SET ends_at = 1000 WHERE ends_at IS NOT NULL"),
  );
  await install(bytes);
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual(DONE);
  await quiet(object);
  const timed = (sql: SqlStorage) =>
    sql.exec("SELECT id FROM wires WHERE ends_at IS NOT NULL").toArray().length;
  await runInDurableObject(stub(object), async (instance, { storage }) => {
    expect(awaitsResume(storage.sql)).not.toBeNull();
    const waits: number[] = [];
    for (let run = 0; run < 4; run++) {
      await storage.deleteAlarm();
      await instance.alarm();
      waits.push((await storage.getAlarm())! - Date.now());
    }
    // The end of a share changes the map, so one more run follows at once. After that, nothing is due.
    expect(waits.at(-1)).toBeGreaterThan(1000);
    expect(timed(storage.sql)).toBe(0);
  });
});

it("an empty kitshn without a copy is a new one", async () => {
  const object = crypto.randomUUID();
  expect(await status(object)).toEqual({ state: "empty", code: null });
  await inside(object, (sql) => {
    store.putMember(sql, {
      id: "ana",
      kind: "leaf",
      verifier: "person",
      externalId: "ana@example.com",
      body: {},
    });
    store.putWire(sql, wire("w", { targetId: KITSHN_ROOM_ID }));
  });
  expect(await status(object)).toEqual({ state: "ready", code: null });
  // The Worker asks for a copy that this object does not know yet, because it still runs the version of before.
  expect(await stub(object).importStatus("{}")).toEqual({ state: "waiting", code: null });
});

describe("a kitshn in which nobody did anything yet", () => {
  /** What the first visit of an owner makes. */
  async function visited() {
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    await runInDurableObject(stub(object), (_, { storage }) =>
      seedOwners(storage, ["ana@example.com", "new@example.com"], Date.now()),
    );
    expect(await status(object)).toEqual({ state: "empty", code: null });
    return object;
  }

  it("takes a copy as an empty one, and keeps a domain that somebody added", async () => {
    const object = await visited();
    const zones = JSON.stringify([{ name: "example.org", id: "zone-new" }]);
    await inside(object, (sql) => store.putMeta(sql, "publishing_zones", zones));
    const { bytes, rights: before } = await fullCopy(false, "account-of-before");
    await install(bytes);
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    expect(await inside(object, (sql) => store.getMeta(sql, "publishing_zones"))).toBe(zones);
    // The owners of the first visit are gone with it.
    expect((await review(object)).owners).toHaveLength(1);
    expect(await inside(object, (sql) => store.leafIdOf(sql, "person", "new@example.com"))).toBeNull();
    await resume(object);
    expect(await inside(object, (sql) => Object.keys(rights(sql)).length)).toBeGreaterThanOrEqual(
      Object.keys(before).length,
    );
  });

  /** What a new kitshn does by itself within minutes (`identity-move.ts`). */
  const movedOver = (object: string) =>
    runInDurableObject(stub(object), (_, { storage }) => {
      const { sql } = storage;
      store.putMeta(sql, "identity-move", JSON.stringify({ due: Date.now(), fresh: Date.now() }));
      for (const summary of ["Started turning on", "Turned on"])
        store.addChange(sql, {
          at: Date.now(),
          member: "kitshn",
          summary: { says: `${summary} combined approvals and trusted devices` },
          patch: [],
          undoes: null,
          undoBlocked: null,
        });
      migrateV3(storage, "activate-identity");
      store.putMeta(sql, "identity-switch", JSON.stringify({ state: "on", since: Date.now() }));
    });
  for (const [what, account, key] of [
    ["of the same account", ORIGIN.account, "given"],
    ["of another account", "account-of-before", "given"],
    ["without its recovery key", ORIGIN.account, "lost"],
  ] as const)
    it(`takes a copy ${what} after it changed over by itself, with the no in it`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const object = await visited();
      await movedOver(object);
      const copy = await fullCopy(false, account, (sql) => {
        sql.exec("DELETE FROM meta WHERE key LIKE 'identity-%'");
        moveNever(sql);
      });
      await install(copy.bytes, { key });
      await evictDurableObject(stub(object));
      expect(await status(object)).toEqual(DONE);
      expect(await inside(object, movesByItself)).toBe(false);
    });

  it("takes a copy of another account after the installer turned them off, and keeps that no", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const object = await visited();
    await movedOver(object);
    await runInDurableObject(stub(object), (_, { storage }) =>
      offByInstaller(storage, "one-value", Date.now()),
    );
    expect(await inside(object, (sql) => [holdsData(sql), movesByItself(sql)])).toEqual([false, false]);
    const copy = await fullCopy(false, "account-of-before", (sql) =>
      sql.exec("DELETE FROM meta WHERE key LIKE 'identity-%'"),
    );
    await install(copy.bytes);
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    expect(await inside(object, movesByItself)).toBe(false);
  });
  it("still holds nothing after four days of its own alarms", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const object = await visited();
    const clock = Date.now.bind(Date);
    let days = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock() + days * 24 * 60 * 60_000);
    for (; days < 4; days++)
      await runInDurableObject(stub(object), async (instance) => {
        await instance.alarm();
        await instance.backgroundDone();
      });
    expect(await inside(object, holdsData)).toBe(false);
  });
  it("keeps a copy of what it replaces, because a setting can be overlooked", async () => {
    const object = await visited();
    await inside(object, (sql) => store.putLayout(sql, "map", { zoom: 7 }));
    expect(await status(object)).toEqual({ state: "empty", code: null });
    await install((await fullCopy(false, undefined, (sql) => keepsCopies(sql, "the-id"))).bytes);
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual(DONE);
    await quiet(object);
    const { before } = await review(object);
    const saved = await runInDurableObject(
      stub(object),
      async (_, { id }) =>
        new Uint8Array(await (await ownPages(RELEASE_BUCKET, id).get(COPIES_PREFIX + before))!.arrayBuffer()),
    );
    const layout = (await openCopy(saved, OWN_KEY)).tables["ui_layout"]!.rows;
    expect(JSON.stringify(layout)).toContain('zoom\\":7');
    // It is the state of another kitshn, so the machine never gets it into the folder of the one that came back.
    await resume(object);
    await runInDurableObject(stub(object), async (instance) => {
      const names = async () =>
        (await instance["copies"].forMachine(`client-box-${OLD}`))!.copies.map(({ name }) => name);
      const own = await names();
      expect(own).not.toContain(before);
      await instance["copies"].daily(Date.now() + 1000);
      expect(await names()).toEqual([expect.stringMatching(/-daily\.json$/), ...own]);
    });
  });

  it("waits for the storage when it cannot keep that copy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const object = await visited();
    const members = () => inside(object, (sql) => [...wholeGraph(sql).members.keys()]);
    const before = await members();
    await install((await fullCopy()).bytes);
    testBucket.wrap = (bucket) =>
      new Proxy(bucket, {
        get: (target, name) =>
          name === "put" ? () => Promise.reject(new Error("full")) : Reflect.get(target, name, target),
      });
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "waiting", code: "storage" });
    expect(await members()).toEqual(before);
  });

  it.each([
    ["a Room", (sql: SqlStorage) => store.putRoom(sql, { id: "r", name: "R", parentRoomId: null })],
    ["a card", (sql: SqlStorage) => store.putCard(sql, card("c", {}))],
    [
      "a secret on a card that kitshn made",
      (sql: SqlStorage) =>
        void sql.exec(
          "INSERT INTO \"values\" (card_id, key, value, encrypted) VALUES ('place-edge', 'K', 'v', 1)",
        ),
    ],
    [
      "another person",
      (sql: SqlStorage) =>
        store.putMember(sql, {
          id: "eve",
          kind: "leaf",
          verifier: "person",
          externalId: "eve@example.com",
          body: {},
        }),
    ],
    [
      "an entry in History",
      (sql: SqlStorage) =>
        void store.addChange(sql, {
          at: 1,
          member: "ana",
          summary: "card.move",
          patch: [],
          undoes: null,
          undoBlocked: null,
        }),
    ],
  ])("holds data with %s", async (_name, change) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const object = await visited();
    await inside(object, (sql) => change(sql));
    expect(await status(object)).toEqual({ state: "ready", code: null });
    const { bytes } = await fullCopy(false, "account-of-before");
    await install(bytes);
    await evictDurableObject(stub(object));
    expect(await status(object)).toEqual({ state: "refused", code: "not-empty" });
  });
});

describe("the list after Resume", () => {
  const mapSays = async (object: string, who: Who = "ana") =>
    ((await (await request(object, who, "/api/state")).json()) as { returned?: string }).returned;
  /** The daemon of a machine connected, with or without the SSH key of before. */
  const heard = (object: string, placeId: string | null, sshAgain: boolean) =>
    runInDurableObject(stub(object), (instance) => {
      Object.assign(instance, {
        bridge: () => ({
          allReports: () => [],
          report: () => ({ protocol: "offline", version: null, os: null, plugins: [] }),
          live: () => null,
          connection: () => ({ agent: "disconnected", generation: null, lastSeen: null, tunnel: null }),
          machinePlugin: () => null,
          pushGrants: async () => {},
          update: () => null,
          heardSince: (id: string) => (placeId === null || id === placeId ? { sshAgain } : null),
        }),
      });
    });

  it("holds only the work that is left, and goes away with the last of it", async () => {
    const { bytes } = await fullCopy();
    testInstaller.key = "a-new-key-that-the-installer-made-now";
    await install(bytes, { key: "lost" });
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    await vi.waitFor(async () =>
      expect(await inside(object, (sql) => returnedCopy(sql)!.sitesChecked)).toBe(true),
    );
    expect(await mapSays(object)).toBe("waits");
    await resume(object);
    expect(await mapSays(object)).toBe("left");
    // Nobody but an owner can do any of it.
    expect(await mapSays(object, "bob")).toBeUndefined();
    expect((await op(object, "bob", "copies.returned")).error?.code).toBe("refused");
    const left = await review(object);
    expect(left).toMatchObject({
      members: [],
      addresses: { state: "closed", unknown: [] },
      machines: [
        { cardId: "box", state: "waiting", sshAgain: true },
        { cardId: "nas", state: "waiting", sshAgain: true },
      ],
      webhooks: [{ cardId: "shop", action: "hook" }],
      secrets: [{ cardId: "vault", keys: ["TOKEN"] }],
      sites: [{ cardId: "page" }],
      keySeen: false,
    });

    // Each entry goes when somebody did it, or deleted what it is about.
    await heard(object, "box", true);
    expect((await review(object)).machines[0]).toEqual({
      cardId: "box",
      name: "box",
      state: "connected",
      sshAgain: true,
    });
    await heard(object, "box", false);
    expect((await review(object)).machines.map(({ cardId }) => cardId)).toEqual(["nas"]);
    const token = await op(object, "ana", "actions.webhook_token", {
      cardId: "shop",
      action: "hook",
      rotate: true,
    });
    expect(token.ok, JSON.stringify(token)).toBe(true);
    expect((await review(object)).webhooks).toEqual([]);
    await op(object, "ana", "secrets.delete", { cardId: "vault", key: "TOKEN", preview: false });
    expect((await review(object)).secrets).toEqual([]);
    await inside(object, (sql) => {
      store.deleteCard(sql, "page");
      store.deleteCard(sql, "site");
      store.deleteCard(sql, "nas");
    });
    // Without its new key, no later copy of this kitshn would come back.
    expect(await review(object)).toMatchObject({ machines: [], webhooks: [], secrets: [], sites: [] });
    expect(await mapSays(object)).toBe("left");
    expect((await op(object, "ana", "copies.recovery_key", {}, true)).data).toEqual({
      key: testInstaller.key,
    });
    expect((await op(object, "ana", "copies.returned")).data).toEqual({ returned: null });
    expect(await mapSays(object)).toBeUndefined();
    // kitshn forgot it: a new Site without a file brings no list back, and neither does a restart.
    await inside(object, (sql) => sql.exec("INSERT INTO site_heads VALUES ('shop', '')"));
    await evictDurableObject(stub(object));
    expect(await mapSays(object)).toBeUndefined();
    // A later Pause is a normal one.
    await op(object, "ana", "pause.set", { paused: true, lockdown: true });
    expect(await mapSays(object)).toBeUndefined();
    expect((await request(object, "bob", "/api/state")).status).toBe(200);
  });

  it("still finds the Sites without files when the bucket answers only after Resume", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { bytes } = await fullCopy(false, undefined, (sql) => {
      sql.exec("DELETE FROM card_capabilities WHERE capability = 'actions'");
      sql.exec("UPDATE cards SET place_id = 'place-edge' WHERE id = 'site'");
      sql.exec("UPDATE wires SET needs_passkey = 0");
    });
    await install(bytes);
    testBucket.wrap = (bucket) =>
      new Proxy(bucket, {
        get: (target, name) =>
          name === "list" ? () => Promise.reject(new Error("down")) : Reflect.get(target, name, target),
      });
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    await heard(object, null, false);
    await inside(object, (sql) => store.putMeta(sql, "recovery_key_seen", "1"));
    await resume(object);
    await quiet(object);
    // No list without an entry, and kitshn did not forget the question.
    expect(await mapSays(object)).toBeUndefined();
    expect(await inside(object, (sql) => returnedCopy(sql))).toMatchObject({
      sitesChecked: false,
      settled: false,
    });
    // While kitshn asks again, somebody publishes one of the two, and begins a release of the other one.
    testBucket.wrap = sameBucket;
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      const alarm = instance.alarm();
      sql.exec("UPDATE site_releases SET current = 0 WHERE card_id = 'site'");
      for (const [card, state, current] of [
        ["site", "confirmed", 1],
        ["page", "staging", 0],
      ])
        sql.exec(
          `INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, current, plan)
           VALUES (?, ?, 'ana', ?, '{}', ?, ?, '{}')`,
          `new-${card}`,
          card,
          `new-${card}`,
          state,
          current,
        );
      sql.exec("UPDATE site_heads SET revision = 'new-site' WHERE card_id = 'site'");
      await alarm;
    });
    await vi.waitFor(async () =>
      expect(await inside(object, (sql) => returnedCopy(sql)!.sitesChecked)).toBe(true),
    );
    expect(await mapSays(object)).toBe("left");
    expect((await review(object)).sites).toEqual([{ cardId: "page", name: "page" }]);
    const rows = await inside(object, (sql) =>
      sql.exec<{ revision: string }>("SELECT revision FROM site_releases ORDER BY revision").toArray(),
    );
    expect(rows.map(({ revision }) => revision)).toEqual(["new-page", "new-site", "r-site"]);
  });

  it("names every secret without a value, whatever copy came last", async () => {
    // A copy of a kitshn that came back without its key, and that has a new one now.
    const { bytes } = await fullCopy(false, undefined, (sql) => {
      sql.exec("UPDATE \"values\" SET value = '' WHERE encrypted = 1");
      sql.exec(
        "INSERT INTO \"values\" (card_id, key, value, encrypted) VALUES ('vault', 'preview:TOKEN', '', 1)",
      );
    });
    await install(bytes);
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    const answer = await op(object, "ana", "copies.returned");
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    const list = await review(object);
    expect(list.checked).toBe(true);
    expect(list.secrets).toEqual([{ cardId: "vault", name: "vault", keys: ["TOKEN", "TOKEN (preview)"] }]);
  });

  it("names combined approvals while a share still needs them", async () => {
    const on = await fullCopy(true, undefined, (sql) =>
      store.putMeta(sql, "identity-switch", JSON.stringify({ state: "on" })),
    );
    await install(on.bytes);
    const object = crypto.randomUUID();
    await status(object);
    await quiet(object);
    expect((await review(object)).combinedApprovals).toBe("on");
    await resume(object);
    expect((await review(object)).combinedApprovals).toBe("on");
    // The Wire of bob asks for a passkey of the last two minutes, which only combined approvals can check.
    await inside(object, (sql) =>
      sql.exec("DELETE FROM wires WHERE requirements_id IS NOT NULL OR needs_passkey = 1"),
    );
    expect((await review(object)).combinedApprovals).toBe("off");
  });
});

describe("Cloudflare after a return", () => {
  /** What the reconciler last wrote: the policies by name, and the Access applications by domain with their policies. */
  const cloudflare = (object: string) =>
    runInDurableObject(stub(object), async (instance) => {
      await instance.alarm();
      await instance.backgroundDone();
      const calls = instance.cf.calls.filter((call) => call.op === "put") as unknown as {
        kind: string;
        id: string | null;
        body: {
          name: string;
          domain?: string;
          include?: { email?: { email: string } }[];
          policies?: { id: string }[];
        };
      }[];
      const last = (kind: string) =>
        new Map(calls.filter((call) => call.kind === kind).map((call) => [call.body.name, call]));
      return { policies: last("access_policy"), apps: last("access_app"), calls: [...instance.cf.calls] };
    });
  const emails = (include: { email?: { email: string } }[] = []) =>
    include.map((rule) => rule.email?.email ?? "").sort();
  const policy = (key: string, include: string[]) => ({
    kind: "access_policy",
    key,
    applied: {
      id: `cf-${key}`,
      aud: "",
      body: {
        name: `kitshn page ${key}`,
        decision: "allow",
        include: include.map((email) => ({ email: { email } })),
        require: [],
        exclude: [],
      },
    },
  });
  const put = (sql: SqlStorage, kind: string, key: string, applied: object) =>
    sql.exec(
      "INSERT INTO cf_objects VALUES (?, ?, ?, ?, NULL, NULL)",
      kind,
      key,
      JSON.stringify((applied as { body: object }).body),
      JSON.stringify(applied),
    );

  it("closes every address but for the named owner, also what the copy does not know, and Resume opens it again", async () => {
    const { bytes } = await fullCopy(false, undefined, (sql) => {
      sql.exec("DELETE FROM cf_objects");
      // What Cloudflare held when the copy was made. Meanwhile somebody let more people in there.
      const { kind, key, applied } = policy("page:people", ["ana@example.com"]);
      put(sql, kind, key, applied);
      put(sql, "access_app", "page:page.example.com", {
        id: "app-page",
        aud: "aud-page",
        body: { name: "kitshn page.example.com", domain: "page.example.com" },
      });
      store.putWire(sql, wire("w-page", { who: "bob", targetKind: "card", targetId: "page", level: "view" }));
      sql.exec("DELETE FROM wires WHERE id = 'w-public'");
    });
    await install(bytes);
    const object = crypto.randomUUID();
    await status(object);
    await runInDurableObject(stub(object), (instance) => {
      instance.cf.accessApps = [
        {
          id: "app-page",
          name: "kitshn page.example.com",
          domain: "page.example.com",
          aud: "aud-page",
          policies: [{ id: "x", decision: "allow" }],
        },
        {
          id: "app-later",
          name: "kitshn later.example.com",
          domain: "later.example.com",
          aud: "a",
          policies: [{ id: "y", decision: "bypass" }],
        },
      ];
    });
    const closed = await cloudflare(object);
    // The same body as in the copy goes out again, because nobody knows what Cloudflare holds now.
    expect(emails(closed.policies.get("kitshn page people")?.body.include)).toEqual(["ana@example.com"]);
    expect(closed.calls).toContainEqual({ op: "revoke", id: "app-page" });
    for (const { body } of closed.policies.values())
      expect(emails(body.include)).toEqual(["ana@example.com"]);
    expect(closed.apps.get("kitshn later.example.com")).toMatchObject({
      id: "app-later",
      body: { policies: [] },
    });
    await vi.waitFor(async () =>
      expect((await review(object)).addresses.unknown).toEqual(["later.example.com"]),
    );
    await resume(object);
    const open = await cloudflare(object);
    // The friends hold the Room, and the guest a share.
    expect(emails(open.policies.get("kitshn page people")?.body.include)).toEqual([
      "ana@example.com",
      "bob@example.com",
      "eve@example.com",
      "guest@example.com",
    ]);
    // Resume knows no card for this one, so it stays closed.
    expect(open.apps.get("kitshn later.example.com")).toMatchObject({ body: { policies: [] } });
  });
});
