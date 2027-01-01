import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID, REQUEST_HEADER } from "@kitshn/core";
import type { WireRequirement } from "@kitshn/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity } from "./change-identity.ts";
import { DEFAULT_SHARES_KEY, migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { COPIES_PREFIX, COPY_WAIT_MS } from "../src/v3/kernel/copies.ts";
import { openCopy, type Copy } from "../src/v3/kernel/copy.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { ownersPush, VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import type { InstallationRead } from "../src/v3/shared/reads.ts";
import { inDb, publishSeed, stub, testEnv, wire } from "./kernel.ts";
import worker, {
  ownPages,
  TEST_IDENTITY_HEADER,
  TEST_MASTER_KEY,
  TEST_OBJECT_HEADER,
  testBucket,
} from "./v3-kernel-worker.ts";

/** The copies that kitshn keeps of itself (kernel/copies.ts), through the Worker and its Durable Object. */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 22, 3);
const people = {
  ana: { verifier: "person", externalId: "ana@example.com" },
  bob: { verifier: "person", externalId: "bob@example.com" },
  agent: { verifier: "token", externalId: "agent.access" },
  ci: { verifier: "repo", externalId: "example/app" },
  eve: { verifier: "person", externalId: "eve@example.com" },
} as const;
type Who = keyof typeof people;

const sameBucket = testBucket.wrap;
afterEach(() => {
  testBucket.wrap = sameBucket;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** ana owns kitshn. bob, the agent, the repository and eve hold as much of it as a Wire can give anybody else. */
async function seed(): Promise<string> {
  const name = crypto.randomUUID();
  await runInDurableObject(stub(name), async (instance, state) => {
    await instance.stopReconciler();
    const { sql } = state.storage;
    for (const [id, { verifier, externalId }] of Object.entries(people))
      store.putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
    store.putRoom(sql, { id: "team", name: "Team", parentRoomId: null });
    store.putCard(sql, card("app", { roomId: "team" }));
    store.putMember(sql, { id: "owners", kind: "set", body: { name: "Owners" } });
    for (const id of ["ana", "agent", "ci"]) store.addMemberEdge(sql, "owners", id);
    store.putWire(sql, wire("w-owners", { who: "owners" }));
    // Its first share came with an earlier version, so no start changes the map.
    store.putMeta(sql, DEFAULT_SHARES_KEY, "made");
    store.putWire(sql, wire("w-bob", { who: "bob", endsAt: Date.now() + DAY }));
    store.putWire(sql, wire("w-bob-copies", { who: "bob", ops: ["copies.*"] }));
    store.putWire(sql, wire("w-eve", { who: "eve", asks: "ana" }));
    await publishSeed(state);
  });
  return name;
}

const request = (object: string, who: Who, path: string, init: RequestInit = {}, more: object = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [REQUEST_HEADER]: crypto.randomUUID(),
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...people[who], passkeyApp: false, ...more }),
      },
    }),
    testEnv,
  );
const call = (
  object: string,
  who: Who,
  name: string,
  input: object = {},
  more: object = { passkeyApp: true },
) =>
  request(
    object,
    who,
    `/op/${"passkeyApp" in more ? "passkey/" : ""}${name}`,
    { method: "POST", body: JSON.stringify(input) },
    more,
  );
type Answer = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
const op = async (...args: Parameters<typeof call>) => (await (await call(...args)).json()) as Answer;

const settings = async (object: string) =>
  ((await (await request(object, "ana", "/api/installation")).json()) as InstallationRead).copies;
const daily = (object: string, now: number) =>
  runInDurableObject(stub(object), (instance) => instance["copies"].daily(now));

/** The copies in the bucket of the object, the oldest first. */
const inBucket = (object: string) =>
  runInDurableObject(stub(object), async (_, { id }) => {
    const bucket = ownPages((testEnv as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET, id);
    const { objects } = await bucket.list({ prefix: COPIES_PREFIX });
    return Promise.all(
      objects.map(async ({ key }) => ({
        name: key.slice(COPIES_PREFIX.length),
        bytes: new Uint8Array(await (await bucket.get(key))!.arrayBuffer()),
      })),
    );
  });
const roomsOf = (copy: Copy) => copy.tables["rooms"]!.rows.map(([id]) => id);
const failing =
  (message = "down") =>
  (bucket: R2Bucket) =>
    new Proxy(bucket, {
      get: (target, name) =>
        name === "put" || name === "list"
          ? () => Promise.reject(new Error(message))
          : Reflect.get(target, name, target),
    });
/** A bucket that takes a copy and does not answer before `go`. */
function hanging() {
  const state = { reached: false, free: false };
  testBucket.wrap = (bucket) =>
    new Proxy(bucket, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name, target);
        if (name !== "put") return value;
        return async (key: string, ...rest: unknown[]) => {
          if (key.startsWith(COPIES_PREFIX)) {
            state.reached = true;
            // An object can only wait for itself, so it looks again and again.
            while (!state.free) await scheduler.wait(2);
          }
          return (value as (...args: unknown[]) => unknown)(key, ...rest);
        };
      },
    });
  return {
    state,
    reached: () => vi.waitFor(() => expect(state.reached).toBe(true)),
    go: () => void (state.free = true),
  };
}

/** One device of `id` that takes notifications. */
const giveDevice = (sql: SqlStorage, id: string) =>
  writeDevices(sql, id, [
    {
      id,
      endpoint: `https://push.example/${id}`,
      keys: { p256dh: "k", auth: "a" },
      label: id,
      createdAt: 1,
    } as never,
  ]);

const OPS = [
  ["copies.read", { name: "2026-12-22T03-00-00-000Z-daily.json" }],
  ["copies.recovery_key", {}],
  ["copies.keep_on", { cardId: null }],
] as const;

describe("who gets a copy or the key", () => {
  it.each(OPS)("%s: only an owner in person with a fresh passkey", async (name, input) => {
    const object = await seed();
    await daily(object, NOW);
    expect((await call(object, "ana", name, input)).status).toBe(200);
    for (const more of [{}, { passkeyApp: true, issuedAt: Math.floor(Date.now() / 1000) - 11 * 60 }])
      expect(await op(object, "ana", name, input, more)).toMatchObject({
        ok: false,
        error: { code: "passkey" },
      });
    // Full control of everything, forever or for a day, by name, through a set or after an approval: none of it helps.
    for (const who of ["bob", "agent", "ci", "eve"] as const)
      for (const more of [{}, { passkeyApp: true }])
        expect(await op(object, who, name, input, more), who).toMatchObject({
          ok: false,
          error: {
            code: "refused",
            message: expect.stringContaining("Only an owner of kitshn does this, in person"),
          },
        });
    expect(await inDb(object, (sql) => sql.exec("SELECT id FROM asks").toArray())).toEqual([]);
  });

  it("gives listing and making by a share, to an agent as to a person, and never the copy itself", async () => {
    const object = await seed();
    const share = (fields: Parameters<typeof wire>[1]) =>
      inDb(object, (sql) => store.putWire(sql, wire("w-eve", { who: "eve", ...fields })));
    // Full control of all of kitshn that asks nobody, for good or for a day, without a passkey.
    for (const who of ["ana", "bob", "agent", "ci"] as const) {
      const made = await op(object, who, "copies.make", {}, {});
      expect(made, who).toMatchObject({ ok: true });
      expect(Object.keys(made.data!).sort()).toEqual(["at", "bytes", "name", "reason"]);
      expect((await op(object, who, "copies.list", {}, {})).data, who).toEqual({ copies: [made.data] });
    }
    await share({ needsPasskey: true });
    expect(await op(object, "eve", "copies.make", {}, {})).toMatchObject({ error: { code: "passkey" } });
    expect(await op(object, "eve", "copies.make")).toMatchObject({ ok: true });
    // One can name a single one of them.
    await share({ ops: ["copies.make"] });
    const made = await op(object, "eve", "copies.make", {}, {});
    expect(made).toMatchObject({ ok: true });
    expect(await op(object, "eve", "copies.list", {}, {})).toMatchObject({ error: { code: "refused" } });
    // Its name opens nothing for anybody but an owner.
    for (const who of ["eve", "bob", "agent"] as const)
      expect(await op(object, who, "copies.read", { name: made.data!["name"] }), who).toMatchObject({
        error: { code: "refused" },
      });
    await share({ targetId: "team" });
    for (const name of ["copies.list", "copies.make"])
      expect(await op(object, "eve", name), name).toMatchObject({ error: { code: "refused" } });
  });

  it("makes no second copy while nothing changed, and names in History who made one", async () => {
    const object = await seed();
    const first = await op(object, "agent", "copies.make", {}, {});
    expect(await op(object, "ana", "copies.make", {}, {})).toEqual(first);
    expect(await inBucket(object)).toHaveLength(1);
    await inDb(object, (sql) => store.putRoom(sql, { id: "new", name: "New", parentRoomId: null }));
    const second = await op(object, "ana", "copies.make", {}, {});
    expect(second.data!["name"]).not.toBe(first.data!["name"]);
    expect(await inBucket(object)).toHaveLength(2);
    expect(
      await inDb(object, (sql) =>
        store.recentChanges(sql, 5).map(({ member, summary }) => `${member}: ${summary}`),
      ),
    ).toEqual(["ana: Made a copy of this kitshn", "agent: Made a copy of this kitshn"]);
    // Somebody deleted the last one.
    await runInDurableObject(stub(object), (_, { id }) =>
      ownPages((testEnv as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET, id).delete(
        COPIES_PREFIX + String(second.data!["name"]),
      ),
    );
    await scheduler.wait(2);
    expect((await op(object, "ana", "copies.make", {}, {})).data!["name"]).not.toBe(second.data!["name"]);
  });

  it("makes one copy of one state, however many ask for it at the same moment", async () => {
    const object = await seed();
    const all = await Promise.all(
      Array.from({ length: 20 }, () => op(object, "agent", "copies.make", {}, {})),
    );
    expect(all).toEqual(all.map(() => all[0]));
    expect(all[0]).toMatchObject({ ok: true });
    expect(await inBucket(object)).toHaveLength(1);
  });

  it("copies.machines: only an owner reads who could read the files on a machine", async () => {
    const object = await seed();
    expect(await op(object, "ana", "copies.machines", {}, {})).toEqual({ ok: true, data: { machines: [] } });
    for (const who of ["bob", "agent", "ci", "eve"] as const)
      expect(await op(object, who, "copies.machines"), who).toMatchObject({
        ok: false,
        error: { code: "refused", message: "Only an owner of kitshn reads this." },
      });
  });

  it("works while kitshn is paused", async () => {
    const object = await seed();
    await inDb(object, (sql) => store.putMeta(sql, "pause_mode", "lockdown"));
    expect(await op(object, "ana", "copies.make")).toMatchObject({ ok: true });
  });

  it("tells every owner who shortened History, and from what to what, and nobody of a longer time", async () => {
    const object = await seed();
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => {
      store.putMember(sql, {
        id: "olga",
        kind: "leaf",
        verifier: "person",
        externalId: "olga@example.com",
        body: {},
      });
      store.addMemberEdge(sql, "owners", "olga");
      store.putMeta(sql, VAPID_META_KEY, jwk);
      for (const id of ["ana", "olga", "bob"]) giveDevice(sql, id);
    });
    const set = (input: object) => op(object, "ana", "diagnostics.set_history", input as never);
    expect(await set({ days: 365 })).toMatchObject({ ok: true });
    // The same numbers again change nothing.
    expect(await set({ days: 365 })).toMatchObject({ ok: true });
    expect(await set({ days: 30, jobDays: 60, changes: 100 })).toMatchObject({ ok: true });
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      await instance.backgroundDone();
      const steps = "365 to 30 days, Jobs 30 to 60 days, changes 5000 to 100";
      const told = instance.pushes.map(
        ({ endpoint, message }) => `${endpoint} ${(message as { title: string }).title}`,
      );
      expect(told.sort()).toEqual(
        ["ana", "olga"].map((id) => `https://push.example/${id} ana shortened History: ${steps}`),
      );
      expect(store.recentChanges(sql, 2).map(({ summary }) => summary)).toEqual([
        `diagnostics.set_history ${steps}`,
        "diagnostics.set_history 90 to 365 days",
      ]);
    });
  });

  it("stands in History, and every owner hears of it", async () => {
    const object = await seed();
    const jwk = await generateVapidJwk();
    await runInDurableObject(stub(object), (_, { storage: { sql } }) => {
      store.putMember(sql, {
        id: "olga",
        kind: "leaf",
        verifier: "person",
        externalId: "olga@example.com",
        body: { name: "olga" },
      });
      store.addMemberEdge(sql, "owners", "olga");
      store.putMeta(sql, VAPID_META_KEY, jwk);
      // A mute of every kind stops no such push.
      store.putMeta(sql, "notify_mutes:olga", JSON.stringify({ ask: null, job: null, machine: null }));
      for (const id of ["ana", "olga", "bob"]) giveDevice(sql, id);
    });
    expect(await settings(object)).toMatchObject({ keySeen: false });
    const { data } = await op(object, "ana", "copies.make");
    const shown = await call(object, "ana", "copies.recovery_key");
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(await shown.json()).toEqual({ ok: true, data: { key: TEST_MASTER_KEY } });
    const file = await call(object, "ana", "copies.read", { name: data!["name"] });
    await file.arrayBuffer();
    expect(await settings(object)).toMatchObject({ keySeen: true });
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      await instance.backgroundDone();
      expect(store.recentChanges(sql, 3).map(({ member, summary }) => `${member}: ${summary}`)).toEqual([
        expect.stringMatching(/^ana: Downloaded the copy of this kitshn from .* UTC$/),
        "ana: Looked at the recovery key of this kitshn",
        "ana: Made a copy of this kitshn",
      ]);
      const told = instance.pushes.map(
        ({ endpoint, message }) => `${endpoint} ${(message as { title: string }).title}`,
      );
      expect(told.sort()).toEqual(
        ["ana", "olga"].flatMap((id) => [
          `https://push.example/${id} ana downloaded a copy of this kitshn`,
          `https://push.example/${id} ana looked at the recovery key of this kitshn`,
        ]),
      );
      // Whoever lost an answer reads again.
      expect(sql.exec("SELECT op FROM command_receipts").toArray()).toEqual([{ op: "copies.make" }]);
      // No row at all keeps the key.
      for (const table of ["command_receipts", "changes", "meta"])
        expect(JSON.stringify(sql.exec(`SELECT * FROM ${table}`).toArray())).not.toContain(TEST_MASTER_KEY);
    });
  });

  it("tells an owner whose Wire asks for more than a passkey too, and nobody who needs an approval", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, { storage }) => {
      const { sql } = storage;
      migrateV3(storage, "activate-identity");
      const owns = (who: string, requirements: readonly WireRequirement[]) => {
        const { asks: _asks, needsPasskey: _passkey, ...own } = wire(`w-${who}-top`, { who });
        return { ...own, requirements } as never;
      };
      changeIdentity(
        storage,
        {
          revision: identitySnapshot(sql).revision,
          wires: [
            owns("bob", [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: 60_000 }]),
            owns("eve", [{ kind: "approval", memberId: "ana" as never, self: true }]),
          ],
        },
        { extendedWrites: true, supported: () => true, authorize: () => true },
      );
      for (const id of ["ana", "bob", "eve"]) giveDevice(sql, id);
      const { targets } = ownersPush(sql, loadGraph(sql), "ana" as never, "did this", Date.now());
      expect(targets.map(({ device }) => device.id).sort()).toEqual(["ana", "bob"]);
    });
  });

  it("downloads the file as it is stored", async () => {
    const object = await seed();
    const { data } = await op(object, "ana", "copies.make");
    const name = data!["name"] as string;
    expect((await op(object, "ana", "copies.list")).data).toEqual({ copies: [data] });
    const response = await call(object, "ana", "copies.read", { name });
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="kitshn-${name}"`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.length).toBe(data!["bytes"]);
    expect(roomsOf(await openCopy(bytes, TEST_MASTER_KEY))).toContain("team");
    expect(
      await op(object, "ana", "copies.read", { name: "2020-01-01T00-00-00-000Z-daily.json" }),
    ).toMatchObject({
      error: { code: "not-found" },
    });
    // The name reaches nothing else in the bucket.
    expect(await op(object, "ana", "copies.read", { name: "../site-releases/app/index.html" })).toMatchObject(
      {
        error: { code: "invalid" },
      },
    );
  });
});

describe("the daily copy", () => {
  it("comes only after a change, and costs one row", async () => {
    const object = await seed();
    await daily(object, NOW);
    const [first] = await inBucket(object);
    expect(first!.name).toBe("2026-12-22T03-00-00-000Z-daily.json");
    expect(await settings(object)).toEqual({
      missing: null,
      last: { at: NOW, bytes: first!.bytes.length, unknown: [] },
      problem: null,
      keySeen: false,
      machine: null,
    });
    const quiet = await inDb(object, (sql) => store.totalChanges(sql));
    await daily(object, NOW + DAY);
    expect(await inDb(object, (sql) => store.totalChanges(sql))).toBe(quiet);
    expect(await inBucket(object)).toHaveLength(1);

    await inDb(object, (sql) => store.putLayout(sql, "map", { zoom: 2 }));
    const before = await inDb(object, (sql) => store.totalChanges(sql));
    await daily(object, NOW + 2 * DAY);
    expect(await inDb(object, (sql) => store.totalChanges(sql))).toBe(before + 1);
    expect((await inBucket(object)).map(({ name }) => name)).toEqual([
      "2026-12-22T03-00-00-000Z-daily.json",
      "2026-12-24T03-00-00-000Z-daily.json",
    ]);
  });

  it("removes copies older than 30 days, and never the newest", async () => {
    const object = await seed();
    const change = (zoom: number) => inDb(object, (sql) => store.putLayout(sql, "map", { zoom }));
    await daily(object, NOW);
    await change(1);
    await daily(object, NOW + DAY);
    await daily(object, NOW + 200 * DAY);
    expect((await inBucket(object)).map(({ name }) => name.slice(0, 10))).toEqual(["2026-12-23"]);
    await change(2);
    await daily(object, NOW + 201 * DAY);
    expect((await inBucket(object)).map(({ name }) => name.slice(0, 10))).toEqual(["2027-07-11"]);
  });

  it("knows only names that it gives itself, so an odd one never takes the place of the newest", async () => {
    const object = await seed();
    await daily(object, NOW);
    // The second one reads as a day in March.
    const odd = ["0000-99-99", "2027-02-31"].map((day) => `${COPIES_PREFIX}${day}T00-00-00-000Z-daily.json`);
    const inOwn = <R>(use: (bucket: R2Bucket) => Promise<R>) =>
      runInDurableObject(stub(object), (_, { id }) =>
        use(ownPages((testEnv as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET, id)),
      );
    await inOwn((bucket) => Promise.all(odd.map((key) => bucket.put(key, "x"))));
    await daily(object, NOW + 31 * DAY);
    expect((await op(object, "ana", "copies.list")).data).toMatchObject({
      copies: [{ name: "2026-12-22T03-00-00-000Z-daily.json" }],
    });
    // They are not kitshn's, so they stay.
    for (const key of odd) expect(await inOwn(async (bucket) => (await bucket.get(key))?.text())).toBe("x");
  });

  it("writes one again when somebody emptied the bucket", async () => {
    const object = await seed();
    await daily(object, NOW);
    await runInDurableObject(stub(object), (_, { id }) =>
      ownPages((testEnv as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET, id).delete(
        `${COPIES_PREFIX}2026-12-22T03-00-00-000Z-daily.json`,
      ),
    );
    await daily(object, NOW + DAY);
    expect((await inBucket(object)).map(({ name }) => name.slice(0, 10))).toEqual(["2026-12-23"]);
  });

  it("runs with the alarm that measures the storage, and sets no alarm of its own", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (instance, { storage }) => {
      const { sql } = storage;
      const next = () => instance["nextAlarm"](sql, Date.now(), null);
      const before = next();
      await instance["copies"].daily(Date.now());
      expect(next()).toBe(before);
      const daily = vi.spyOn(instance["copies"], "daily");
      instance["backupBucket"] = () => ({ list: async () => ({ objects: [], truncated: false }) }) as never;
      await instance.alarm();
      await instance.alarm();
      expect(daily).toHaveBeenCalledTimes(1);
      const measured = store.getMeta(sql, store.BUCKET_MEASURED_KEY);
      store.putMeta(sql, store.BUCKET_MEASURED_KEY, String(Number(measured) - 2 * DAY));
      await instance.alarm();
      expect(daily).toHaveBeenCalledTimes(2);

      // A bucket that never answers holds up the alarm for seconds, and the copy says so itself.
      store.putMeta(sql, store.BUCKET_MEASURED_KEY, String(Number(measured) - 2 * DAY));
      const asked = vi.fn(() => new Promise<never>(() => {}));
      instance["backupBucket"] = () => ({ list: asked }) as never;
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const run = instance.alarm();
      while (asked.mock.calls.length === 0) await scheduler.wait(1);
      vi.advanceTimersByTime(COPY_WAIT_MS);
      await run;
      vi.useRealTimers();
      expect(daily).toHaveBeenCalledTimes(3);
    });
  });

  it("holds the state of one moment, whatever changes while it is written", async () => {
    const object = await seed();
    const bucket = hanging();
    const making = op(object, "ana", "copies.make");
    await bucket.reached();
    await inDb(object, (sql) => {
      store.putRoom(sql, { id: "later", name: "Later", parentRoomId: null });
      store.putCard(sql, card("later-app", { roomId: "later" }));
      store.deleteCard(sql, "app");
    });
    bucket.go();
    expect(await making).toMatchObject({ ok: true });
    const [stored] = await inBucket(object);
    const { tables } = await openCopy(stored!.bytes, TEST_MASTER_KEY);
    const ids = ["rooms", "cards"].flatMap((table) => tables[table]!.rows.map(([id]) => id));
    expect(ids).toEqual(expect.arrayContaining(["team", "app"]));
    for (const id of ["later", "later-app"]) expect(ids).not.toContain(id);
    // The next daily one has the change.
    await daily(object, Date.now() + DAY);
    expect(await inBucket(object)).toHaveLength(2);
  });

  it("leaves a note when the bucket fails, hangs or is missing, and the alarm goes on", async () => {
    const object = await seed();
    vi.spyOn(console, "error").mockImplementation(() => {});
    testBucket.wrap = failing();
    await daily(object, NOW);
    expect(await settings(object)).toMatchObject({
      last: null,
      problem: { at: NOW, beforeUpdate: false, message: "The storage refused the copy." },
    });

    const bucket = hanging();
    await runInDurableObject(stub(object), async (instance) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const late = instance["copies"].daily(NOW + DAY);
      while (!bucket.state.reached) await scheduler.wait(1);
      vi.advanceTimersByTime(COPY_WAIT_MS);
      await late;
    });
    vi.useRealTimers();
    // It counts from the first failure.
    expect(await settings(object)).toMatchObject({
      problem: { at: NOW + DAY, since: NOW, message: "The storage did not answer within 10 seconds." },
    });
    // The write itself went on, and its end counts.
    bucket.go();
    await vi.waitFor(async () =>
      expect(await settings(object)).toMatchObject({ last: { at: NOW + DAY }, problem: null }),
    );

    // One that hung for days does not take the place of a newer one.
    const stuck = hanging();
    await runInDurableObject(stub(object), async (instance, { storage }) => {
      store.putLayout(storage.sql, "map", { zoom: 1 });
      void instance["copies"].daily(NOW + 2 * DAY);
      while (!stuck.state.reached) await scheduler.wait(1);
    });
    testBucket.wrap = sameBucket;
    await inDb(object, (sql) => store.putLayout(sql, "map", { zoom: 2 }));
    await daily(object, NOW + 3 * DAY);
    stuck.go();
    await vi.waitFor(async () => expect(await inBucket(object)).toHaveLength(3));
    expect(await settings(object)).toMatchObject({ last: { at: NOW + 3 * DAY } });

    // Nor does an older one that ends late hide that a newer one failed.
    const slow = hanging();
    await runInDurableObject(stub(object), async (instance, { storage }) => {
      store.putLayout(storage.sql, "map", { zoom: 3 });
      void instance["copies"].daily(NOW + 4 * DAY);
      while (!slow.state.reached) await scheduler.wait(1);
    });
    testBucket.wrap = failing();
    await daily(object, NOW + 5 * DAY);
    slow.go();
    await vi.waitFor(async () =>
      expect(await settings(object)).toMatchObject({
        last: { at: NOW + 4 * DAY },
        problem: { at: NOW + 5 * DAY, since: NOW + 5 * DAY, message: "The storage refused the copy." },
      }),
    );

    testBucket.wrap = () => null;
    await daily(object, NOW + 6 * DAY);
    expect(await settings(object)).toMatchObject({ missing: "storage" });
    expect(await op(object, "ana", "copies.make")).toMatchObject({ error: { code: "offline" } });
  });
});

describe("the copy before an update", () => {
  /** The next start brings another form of the stored data. */
  const update = async (object: string, zoom = 0) => {
    await inDb(object, (sql) => {
      sql.exec("UPDATE meta SET value = 'older' WHERE key = 'v3_additions'");
      // The new version adds this table.
      sql.exec("DROP TABLE site_drops");
      store.putLayout(sql, "map", { zoom });
      store.putRoom(sql, { id: "of-the-old-form", name: "Old", parentRoomId: null });
    });
    await evictDurableObject(stub(object));
  };

  it("holds the old form, and a start without such a change makes none", async () => {
    const object = await seed();
    await evictDurableObject(stub(object));
    expect(await settings(object)).toMatchObject({ last: null, problem: null });
    await update(object);
    await vi.waitFor(async () =>
      expect(await settings(object)).toMatchObject({ last: { at: expect.any(Number) }, problem: null }),
    );
    const copies = await inBucket(object);
    expect(copies.map(({ name }) => name)).toEqual([expect.stringMatching(/-update\.json$/)]);
    expect(roomsOf(await openCopy(copies[0]!.bytes, TEST_MASTER_KEY))).toContain("of-the-old-form");
    // The same state needs no second one on that day.
    await daily(object, Date.now());
    expect(await inBucket(object)).toHaveLength(1);
    // Before an update there is always a new one, because the last one may be gone from the bucket.
    await inDb(object, (sql) => sql.exec("UPDATE meta SET value = 'older' WHERE key = 'v3_additions'"));
    await evictDurableObject(stub(object));
    await settings(object);
    await vi.waitFor(async () => expect(await inBucket(object)).toHaveLength(2));
  });

  it("starts also when the database takes no note", async () => {
    const object = await seed();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await inDb(object, (sql) =>
      sql.exec(
        `CREATE TRIGGER full BEFORE INSERT ON meta WHEN NEW.key = 'installation_copy'
         BEGIN SELECT RAISE(ABORT, 'storage full'); END`,
      ),
    );
    await update(object, 3);
    expect(await settings(object)).toMatchObject({ last: null });
  });

  it("never stops a start, and kitshn says that it is missing", async () => {
    const object = await seed();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bucket = hanging();
    await update(object, 1);
    const began = Date.now();
    // kitshn answers while the bucket still hangs, and an object that stops now leaves this note.
    expect(await settings(object)).toMatchObject({
      last: null,
      problem: { beforeUpdate: true, message: "It did not reach the storage." },
    });
    expect(Date.now() - began).toBeLessThan(COPY_WAIT_MS / 2);
    bucket.go();
    await vi.waitFor(async () => expect((await settings(object)).problem).toBeNull());

    testBucket.wrap = failing();
    await update(object, 2);
    await vi.waitFor(async () =>
      expect(await settings(object)).toMatchObject({
        problem: { beforeUpdate: true, message: "The storage refused the copy." },
      }),
    );
    testBucket.wrap = sameBucket;
    await daily(object, Date.now());
    expect((await settings(object)).problem).toBeNull();
  });

  it("starts also when the map cannot be read", async () => {
    const object = await seed();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await inDb(object, (sql) => {
      sql.exec("UPDATE meta SET value = 'older' WHERE key = 'v3_additions'");
      sql.exec("ALTER TABLE ui_layout RENAME COLUMN scope TO other");
    });
    await evictDurableObject(stub(object));
    expect((await settings(object)).problem).toMatchObject({ beforeUpdate: true });
  });
});

it("counts who owns kitshn, not who holds a Wire of the call", async () => {
  const object = await seed();
  await inDb(object, (sql) => store.addMemberEdge(sql, "owners", "bob"));
  expect(await op(object, "bob", "copies.recovery_key")).toMatchObject({ ok: true });
  await inDb(object, (sql) =>
    sql.exec("DELETE FROM wires WHERE target_id = ? AND who = 'owners'", KITSHN_ROOM_ID),
  );
  expect(await op(object, "bob", "copies.recovery_key")).toMatchObject({ ok: false });
});
