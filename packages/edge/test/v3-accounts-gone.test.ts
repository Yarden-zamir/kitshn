// What accounts left behind (#909): an update, a copy that comes back and Undo bring none of it back, open without an
// error, and never turn a right to an account into a wider one.
import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core";
import { beforeEach, describe, expect, it } from "vitest";
import { TABLES, migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { stubAccessCerts } from "./access.ts";
import { copyOf, returnInto } from "./copy.ts";
import { dev, kernel, made, op, v3Env, wire } from "./worker.ts";

beforeEach(() => stubAccessCerts());

const inEmpty = <R>(body: (storage: DurableObjectStorage) => R | Promise<R>) =>
  runInDurableObject(v3Env.KITSHN.getByName(crypto.randomUUID()), async (_, { storage }) => {
    await storage.deleteAll();
    return body(storage);
  });

/** The rights of each Wire before the update. */
const WIRES: Readonly<Record<string, readonly string[] | null>> = {
  "one-slot": ["accounts.use.max"],
  "all-of-it": ["accounts.*", "event:accounts.*"],
  "an-event": ["event:accounts.ready"],
  mixed: ["accounts.use.max", "card.look", "event:accounts.ready"],
  plugin: ["manager.*"],
  // Not of accounts, only alike.
  alike: ["accounts-of-mine.read"],
  everything: null,
  star: ["*"],
};
const LEFT = {
  mixed: ["card.look"],
  plugin: ["manager.*"],
  alike: ["accounts-of-mine.read"],
  everything: null,
  star: ["*"],
};

/** The table as it was, with the capability of the card in it. */
function widen(sql: SqlStorage): void {
  const triggers = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND sql LIKE '%card_capabilities%'",
    )
    .toArray();
  for (const { name } of triggers) sql.exec(`DROP TRIGGER "${name}"`);
  sql.exec("CREATE TABLE kept AS SELECT * FROM card_capabilities");
  sql.exec("DROP TABLE card_capabilities");
  sql.exec(TABLES.card_capabilities.replace("'expose'", "'expose', 'accounts'"));
  sql.exec("INSERT INTO card_capabilities SELECT * FROM kept");
  sql.exec("DROP TABLE kept");
  for (const trigger of triggers) sql.exec(trigger.sql);
  sql.exec(
    `INSERT INTO card_capabilities (card_id, capability, version, config, granted_by)
     VALUES ('seats', 'accounts', 3, '{"slots":[{"id":"max","provider":"example","label":"Max","required":true}]}', 'owner')`,
  );
  // The stamp of another version, so that the next start updates.
  store.putMeta(sql, "v3_additions", "additions-before");
}

/** A request that waits for several people. */
function request(sql: SqlStorage, id: string, name: string) {
  const frozen = { id, op: name, expiresAt: 9e12, origin: { caller: "mixed-person" } };
  sql.exec(
    "INSERT INTO request_parents (id, caller, frozen, attempt, expires_at) VALUES (?, 'mixed-person', ?, '{}', 9e12)",
    id,
    JSON.stringify(frozen),
  );
  sql.exec("INSERT INTO request_rows VALUES (?, 'row', '{}', 'nonce')", id);
  sql.exec("INSERT INTO request_prompts VALUES (?, 'row', 'owner', 'nonce', '[]', 5)", id);
}
/** A kitshn from before the update, with everything that accounts kept in it. */
function old(storage: DurableObjectStorage, identity: boolean): void {
  const { sql } = storage;
  migrateV3(storage, identity ? "activate-identity" : undefined);
  store.putRoom(sql, { id: "work", parentRoomId: null, name: "work" });
  const person = (id: string, guest = false) =>
    store.putMember(sql, {
      id,
      kind: "leaf",
      verifier: "person",
      externalId: `${id}@example.com`,
      body: { name: id, ...(guest && { guest }) },
    });
  for (const id of Object.keys(WIRES)) person(`${id}-person`);
  person("owner");
  person("guest-of-slot", true);
  person("guest-of-both", true);
  const place = { kind: "machine", ingress: "none" };
  store.putCard(sql, card("mac", { roomId: "work", capabilities: { place } }));
  store.putCard(
    sql,
    card("seats", { roomId: "work", placeId: "mac", capabilities: { "external:manager": { type: "x" } } }),
  );
  const put = (id: string, who: string, ops: readonly string[] | null) => {
    const each = { id, targetKind: "card" as const, targetId: "seats", who, level: "use" as const, ops };
    store.putWire(sql, { ...each, needsPasskey: false, asks: null, endsAt: null });
  };
  for (const [id, ops] of Object.entries(WIRES)) put(id, `${id}-person`, ops);
  put("guest-slot", "guest-of-slot", ["accounts.use.max"]);
  put("guest-slot-2", "guest-of-both", ["accounts.use.max"]);
  put("guest-look", "guest-of-both", ["card.look"]);
  if (identity) {
    request(sql, "sign-in", "accounts.login");
    request(sql, "look", "card.look");
    for (const [id, ops] of [
      ["asks-slot", ["accounts.use.max"]],
      ["asks-both", ["accounts.login", "card.look"]],
      ["asks-all", null],
    ] as const) {
      const each = {
        id,
        targetKind: "card" as const,
        targetId: "seats",
        who: "owner",
        level: "use" as const,
      };
      store.insertExtendedWire(sql, { ...each, ops, endsAt: null }, [
        { kind: "approval", memberId: "mixed-person" as never, self: true },
      ]);
    }
  }

  widen(sql);
  sql.exec(
    "INSERT INTO capability_sync (card_id, capability, desired_version) VALUES ('seats', 'accounts', 3)",
  );
  for (const type of ["accounts.ready", "job.ended"])
    sql.exec(
      `INSERT INTO event_subscriptions (id, owner, event_type, subject_kind, subject_id, spec, created_at, updated_at)
       VALUES (?1, 'owner', ?1, 'card', 'seats', '{}', 1, 1)`,
      type,
    );
  const mutes = {
    ask: "forever",
    "accounts.stale@seats": 9e12,
    "accounts.error": "forever",
    "camera.off": 9e12,
  };
  store.putMeta(sql, "notify_mutes:owner", JSON.stringify(mutes));
  store.putMeta(sql, "notify_mutes:mixed-person", JSON.stringify({ job: "forever" }));
  for (const name of ["accounts.login", "card.look"])
    sql.exec(
      `INSERT INTO asks (id, caller, shape, target, spec, args_hash, approver, state, created_at, expires_at)
       VALUES (?1, 'mixed-person', ?1, 'card:seats', json_object('op', ?1), ?1, 'owner', 'pending', 1, 9e12)`,
      name,
    );
}

const opsOf = (sql: SqlStorage) =>
  Object.fromEntries(
    store
      .policyGraphRows(sql)
      .wires.filter(({ id }) => id in WIRES)
      .map(({ id, ops }) => [id, ops]),
  );
const capabilitiesOf = (sql: SqlStorage) => Object.keys(store.getCard(sql, "seats")!.capabilities);

describe.each([
  ["without combined approvals", false],
  ["with combined approvals", true],
])("an update %s", (_name, identity) => {
  it("drops what only accounts used, and makes no Wire wider", () =>
    inEmpty((storage) => {
      const { sql } = storage;
      old(storage, identity);
      // Without the update this version could read nothing.
      expect(() => store.getCard(sql, "seats")).toThrow("bad capability accounts");
      migrateV3(storage);

      expect(capabilitiesOf(sql)).toEqual(["external:manager"]);
      expect(opsOf(sql)).toEqual(LEFT);
      const graph = loadGraph(sql);
      expect(graph.cards.get("seats" as never)?.capabilities).toEqual({
        "external:manager": { version: 1, config: { type: "x" }, grantedBy: null },
      });
      if (identity) {
        const all = store.policyGraphRows(sql).wires;
        const asks = Object.fromEntries(
          all.flatMap((each) => (each.id.startsWith("asks-") ? [[each.id, each]] : [])),
        );
        expect(Object.keys(asks)).toEqual(["asks-all", "asks-both"]);
        expect(asks["asks-all"]).toMatchObject({ ops: null });
        // It still asks the same person.
        expect(asks["asks-both"]).toMatchObject({
          ops: ["card.look"],
          requirements: [{ kind: "approval", memberId: "mixed-person" }],
        });
        expect(() => sql.exec("UPDATE wire_requirements SET scoped_ops = NULL")).toThrow("requires revision");
        expect(sql.exec("SELECT count(*) AS n FROM wire_requirements").one()["n"]).toBe(2);
        expect(
          sql
            .exec("SELECT id, closed, closed_at > 1 AS at, attempt FROM request_parents ORDER BY id")
            .toArray(),
        ).toEqual([
          { id: "look", closed: null, at: null, attempt: "{}" },
          { id: "sign-in", closed: "stale", at: 1, attempt: null },
        ]);
        expect(sql.exec("SELECT parent FROM request_prompts").toArray()).toEqual([{ parent: "look" }]);
      }
      const guests = sql.exec("SELECT id FROM members WHERE json_extract(body,'$.guest')=1").toArray();
      expect(guests).toEqual([{ id: "guest-of-both" }]);
      expect(sql.exec("SELECT id FROM event_subscriptions").toArray()).toEqual([{ id: "job.ended" }]);
      expect(JSON.parse(store.getMeta(sql, "notify_mutes:owner")!)).toEqual({
        ask: "forever",
        "camera.off": 9e12,
      });
      expect(store.getMeta(sql, "notify_mutes:mixed-person")).toBe('{"job":"forever"}');
      expect(sql.exec("SELECT id, state FROM asks ORDER BY id").toArray()).toEqual([
        { id: "accounts.login", state: "expired" },
        { id: "card.look", state: "pending" },
      ]);
      expect(sql.exec("SELECT 1 FROM capability_sync WHERE capability='accounts'").toArray()).toEqual([]);
      expect(() =>
        sql.exec(
          "INSERT INTO card_capabilities (card_id, capability, config) VALUES ('seats', 'accounts', '{}')",
        ),
      ).toThrow("CHECK");
    }));

  it("leaves nothing of them in a kitshn that comes back from an older copy", async () => {
    const copy = await inEmpty(async (storage) => {
      old(storage, identity);
      return copyOf(storage.sql);
    });
    expect(new TextDecoder().decode(copy)).toContain("accounts.use.max");
    await inEmpty(async (storage) => {
      await returnInto(storage, copy);
      expect(capabilitiesOf(storage.sql)).toEqual(["external:manager"]);
      expect(opsOf(storage.sql)).toEqual(LEFT);
    });
  });
});

describe.each([
  ["without combined approvals", false],
  ["with combined approvals", true],
])("the guests of an update %s", (_name, identity) => {
  const share = (sql: SqlStorage, id: string, who: string, ops: readonly string[], asks: string | null) => {
    const each = { id, targetKind: "card" as const, targetId: "seats", who, level: "use" as const, ops };
    if (identity && asks !== null)
      store.insertExtendedWire(sql, { ...each, endsAt: null }, [
        { kind: "approval", memberId: asks as never, self: true },
      ]);
    else store.putWire(sql, { ...each, needsPasskey: false, asks, endsAt: null });
  };

  it("takes along only a guest who loses their last share by it, and never the share of somebody else", () =>
    inEmpty((storage) => {
      const { sql } = storage;
      old(storage, identity);
      const guests = ["approver", "asked-for-gone", "had-approvals", "had-nothing"];
      for (const id of guests)
        store.putMember(sql, {
          id,
          kind: "leaf",
          verifier: "person",
          externalId: `${id}@example.com`,
          body: { name: id, guest: true },
        });
      const slot = ["accounts.use.max"];
      share(sql, "slot-of-approver", "approver", slot, null);
      share(sql, "asks-approver", "plugin-person", ["card.look"], "approver");
      share(sql, "slot-of-asked", "asked-for-gone", slot, null);
      share(sql, "gone-asks-asked", "plugin-person", slot, "asked-for-gone");
      share(sql, "slot-with-approval", "had-approvals", slot, "owner");
      migrateV3(storage);

      const ids = (table: string) =>
        sql
          .exec<{ id: string }>(`SELECT id FROM ${table}`)
          .toArray()
          .map(({ id }) => id);
      expect(ids("members").filter((id) => guests.includes(id))).toEqual(["approver", "had-nothing"]);
      expect(ids("wires")).toContain("asks-approver");
      expect(ids("wires").filter((id) => /slot-|gone-/.test(id))).toEqual([]);
      expect(store.policyGraphRows(sql).wires.find(({ id }) => id === "asks-approver")?.ops).toEqual([
        "card.look",
      ]);
    }));
});

it("cleans up again after an older version came back and somebody used accounts there", () =>
  inEmpty((storage) => {
    const { sql } = storage;
    old(storage, false);
    migrateV3(storage);
    const table = () => sql.exec("SELECT sql FROM sqlite_master WHERE name='card_capabilities'").one()["sql"];
    const narrow = table();
    widen(sql);
    expect(table()).not.toBe(narrow);
    migrateV3(storage);
    expect(table()).toBe(narrow);
    expect(capabilitiesOf(sql)).toEqual(["external:manager"]);
  }));

describe("History from before", () => {
  const sql = <T>(run: (sql: SqlStorage) => T) =>
    runInDurableObject(kernel(), (_, state) => run(state.storage.sql));
  const accounts = { version: 2, config: { slots: [] }, grantedBy: null };

  /** A card of a plugin with two Wires, as the owner made it. */
  async function seats() {
    await dev("/api/state");
    const roomId = await made("room.create", { name: "Seats", parentRoomId: null }, "roomId");
    const capabilities = { workload: { driver: "site" } };
    const cardId = await made(
      "card.create",
      { name: "seats", roomId, placeId: null, capabilities },
      "cardId",
    );
    const narrow = await wire(cardId, "everyone", "view", ["card.look"]);
    const mixed = await wire(cardId, "everyone", "view", ["card.look", "state.read"]);
    return { cardId, narrow, mixed };
  }
  /** Writes the change as the older version did, with accounts in it. */
  const rewrite = (changeId: string, change: (patch: Record<string, any>[]) => object[]) =>
    sql((db) => {
      const { patch } = db
        .exec<{ patch: string }>("SELECT patch FROM changes WHERE id = ?", Number(changeId))
        .one();
      db.exec(
        "UPDATE changes SET patch = ? WHERE id = ?",
        JSON.stringify(change(JSON.parse(patch))),
        Number(changeId),
      );
    });
  const detail = async (changeId: string) =>
    (await (await dev(`/api/changes/${changeId}`)).json()) as {
      undoable: boolean;
      undoBlockedReason: string | null;
    };

  it("gives a deleted card back without its accounts, and no right that named only them", async () => {
    const { cardId, narrow, mixed } = await seats();
    const changeId = await made("card.delete", { cardId }, "changeId");
    await rewrite(changeId, (patch) => [
      ...patch.map((entry) =>
        entry["id"] === narrow
          ? { ...entry, before: { ...entry["before"], ops: ["accounts.use.max"] } }
          : entry["id"] === mixed
            ? { ...entry, before: { ...entry["before"], ops: ["accounts.use.max", "card.look"] } }
            : entry,
      ),
      {
        table: "card_capabilities",
        id: `${cardId}/accounts`,
        cardId,
        capability: "accounts",
        before: accounts,
        after: null,
      },
    ]);
    expect(await detail(changeId)).toMatchObject({ undoable: true });
    expect((await dev("/api/history")).status).toBe(200);
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    await sql((db) => {
      expect(Object.keys(store.getCard(db, cardId)!.capabilities)).toEqual(["workload"]);
      expect(store.getWire(db, narrow)).toBeNull();
      expect(store.getWire(db, mixed)?.ops).toEqual(["card.look"]);
    });
    expect((await dev("/api/state")).status).toBe(200);
  });

  it("takes a Wire away when the change before it named only accounts", async () => {
    const { cardId, narrow } = await seats();
    const input = { wireId: narrow, targetKind: "card", targetId: cardId, who: "everyone", level: "view" };
    const more = { ops: ["state.read"], needsPasskey: false, asks: null, endsAt: null };
    const changeId = await made("wire.set", { ...input, ...more }, "changeId");
    await rewrite(changeId, (patch) =>
      patch.map((entry) => ({ ...entry, before: { ...entry["before"], ops: ["accounts.use.max"] } })),
    );
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    expect(await sql((db) => store.getWire(db, narrow))).toBeNull();
  });

  it("offers no Undo for a deleted Wire that named only accounts, also when its guest left with it", async () => {
    const { cardId, narrow, mixed } = await seats();
    const shared = await op("wire.share", {
      targetKind: "card",
      targetId: cardId,
      who: [{ create: { verifier: "person", externalId: "guest@example.com" } }],
      level: "view",
      ops: ["card.look"],
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const { wires } = shared.data as { wires: { wireId: string }[] };
    const offered = async (changeId: string) => {
      const page = (await (await dev("/api/history")).json()) as {
        items: { changeId?: string; undoable?: boolean }[];
      };
      return page.items.find((item) => item.changeId === changeId)?.undoable;
    };
    for (const wireId of [narrow, wires[0]!.wireId]) {
      const changeId = await made("wire.delete", { wireId }, "changeId");
      // Without accounts in it, the same change can be undone.
      expect(await offered(changeId)).toBe(true);
      await rewrite(changeId, (patch) =>
        patch.map((entry) =>
          entry["table"] === "wires"
            ? { ...entry, before: { ...entry["before"], ops: ["accounts.use.max"] } }
            : entry,
        ),
      );
      expect(await offered(changeId)).toBe(false);
      const reason = expect.stringContaining("Undo would bring nothing back");
      expect(await detail(changeId)).toMatchObject({ undoable: false, undoBlockedReason: reason });
      expect(await op("change.undo", { changeId })).toMatchObject({
        ok: false,
        error: { code: "invalid", message: reason },
      });
    }
    // One that keeps another right comes back with it.
    const changeId = await made("wire.delete", { wireId: mixed }, "changeId");
    await rewrite(changeId, ([entry]) => [
      { ...entry, before: { ...entry!["before"], ops: ["accounts.use.max", "card.look"] } },
    ]);
    expect(await offered(changeId)).toBe(true);
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    expect(await sql((db) => store.getWire(db, mixed)?.ops)).toEqual(["card.look"]);
  });

  it("shows a change of accounts alone, which nobody can undo", async () => {
    const { cardId } = await seats();
    const changeId = await made("card.set_data", { cardId, notes: "x" }, "changeId");
    await rewrite(changeId, () => [
      {
        table: "card_capabilities",
        id: `${cardId}/accounts`,
        cardId,
        capability: "accounts",
        before: null,
        after: accounts,
      },
    ]);
    await sql((db) =>
      db.exec(
        "UPDATE changes SET summary = ? WHERE id = ?",
        `accounts.configure ${cardId}`,
        Number(changeId),
      ),
    );
    expect(await detail(changeId)).toMatchObject({ undoable: false });
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: false, error: { code: "invalid" } });
  });
});

it("says to an older client that the operations are gone", async () => {
  await dev("/api/state");
  for (const name of ["configure", "login", "logout"])
    expect(await op(`accounts.${name}`, { cardId: PRIVATE_ROOM_ID })).toMatchObject({
      ok: false,
      error: { code: "not-found", message: expect.stringContaining("kitshn keeps no accounts any more") },
    });
});

it("refuses a new Wire that names only accounts, and says why", async () => {
  await dev("/api/state");
  const roomId = await made("room.create", { name: "New", parentRoomId: null }, "roomId");
  const more = { level: "view", needsPasskey: false, asks: null, endsAt: null };
  const on = { targetKind: "room", targetId: roomId, ...more };
  const refused = {
    ok: false,
    error: {
      code: "invalid",
      message: expect.stringContaining("kitshn has no accounts and no proxies any more"),
    },
  };
  const ops = ["accounts.use.max", "event:accounts.*"];
  expect(await op("wire.set", { ...on, wireId: null, who: "everyone", ops })).toMatchObject(refused);
  expect(await op("wire.share", { ...on, who: [{ memberId: "everyone" }], ops })).toMatchObject(refused);
  expect(
    await op("wire.set", { ...on, wireId: null, who: "everyone", ops: ["accounts-of-mine.read"] }),
  ).toMatchObject({ ok: true });
});
