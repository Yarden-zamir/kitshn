// Review of #1002: the shared `identitySnapshot` never gives an old answer.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { identitySnapshot, trustSettings } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import {
  addMemberEdge,
  policyGraphRows,
  putCard,
  putMember,
  putRoom,
  putWire,
  insertExtendedWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { V3Env } from "../src/v3/worker.ts";

const text = (value: unknown) =>
  JSON.stringify(value, (_, each) => (each instanceof Map ? [...each] : (each as unknown)));
const fresh = (sql: SqlStorage) => text({ ...policyGraphRows(sql), trust: trustSettings(sql) });
const names = (env as unknown as V3Env).KITSHN;
const within = (test: (state: DurableObjectState) => void | Promise<void>) =>
  runInDurableObject(names.getByName(crypto.randomUUID()), async (object, state) => {
    Object.assign(object, { alarm: async () => {} });
    migrateV3(state.storage, "activate-identity");
    await test(state);
  });
function seed(sql: SqlStorage) {
  for (const id of ["a", "b", "c"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(sql, { kind: "set", id: "team", body: { name: "Team" } } as never);
  addMemberEdge(sql, "team", "a");
  putRoom(sql, { id: "r", name: "R", parentRoomId: null });
  putRoom(sql, { id: "t", name: "T", parentRoomId: null });
  putRoom(sql, { id: "s", name: "S", parentRoomId: null });
  putCard(sql, card("m", { roomId: "r", capabilities: { place: {} } }));
  putCard(
    sql,
    card("x", {
      roomId: "r",
      placeId: "m",
      tags: ["app"],
      capabilities: { actions: { config: {}, grantedBy: null } },
    } as never),
  );
  putCard(
    sql,
    card("z", { roomId: "s", capabilities: { actions: { config: {}, grantedBy: null } } } as never),
  );
  sql.exec("INSERT INTO card_tags(card_id,tag) VALUES('z','archived')");
  putWire(sql, {
    targetKind: "card",
    targetId: "z",
    level: "use",
    ops: null,
    endsAt: null,
    id: "wz",
    who: "b",
    asks: null,
    needsPasskey: false,
  });
  putCard(sql, card("y", { roomId: "s", links: [{ relation: "uses", toCardId: "x", config: {} }] } as never));
  const wire = { targetKind: "room", targetId: "r", level: "control", ops: null, endsAt: null } as const;
  putWire(sql, { ...wire, id: "w", who: "a", asks: null, needsPasskey: false });
  putWire(sql, { ...wire, id: "asks", who: "a", asks: "b", needsPasskey: false });
  insertExtendedWire(sql, { ...wire, id: "e", who: "a" }, [
    { kind: "approval", memberId: "c" as never, self: true },
    { kind: "approval", memberId: "b" as never, self: true },
  ]);
}
const TABLES = [
  "rooms",
  "cards",
  "card_capabilities",
  "card_links",
  "card_tags",
  "members",
  "member_edges",
  "wires",
];

it("each table has all three triggers in an activated database", () =>
  within(({ storage: { sql } }) => {
    const all = sql
      .exec<{ name: string; tbl_name: string; sql: string }>(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger'",
      )
      .toArray()
      .filter((each) => each.sql.includes("key='graph_revision'"));
    for (const table of TABLES)
      expect(all.filter((each) => each.tbl_name === table).length, table).toBeGreaterThanOrEqual(3);
    console.log(
      "@@ trust triggers",
      JSON.stringify(all.filter((e) => e.tbl_name === "trust_settings").map((e) => e.name)),
    );
  }));

const WRITES: Record<string, string> = {
  "room name": "UPDATE rooms SET name='Z' WHERE id='r'",
  "card place": "UPDATE cards SET place_id=NULL WHERE id='x'",
  "a card, with its Wires, tags, links and capabilities": "DELETE FROM cards WHERE id='z'",
  "a room": "DELETE FROM rooms WHERE id='t'",
  "a member, with edges and Wires": "DELETE FROM members WHERE id='a'",
  "an approver of an ordinary Wire": "DELETE FROM members WHERE id='b'",
  "an approver of several": "DELETE FROM members WHERE id='c'",
  "a capability":
    "UPDATE card_capabilities SET config='{\"q\":1}' WHERE card_id='x' AND capability='actions'",
  "all tags at once": "DELETE FROM card_tags",
  "all links at once": "DELETE FROM card_links",
  "all Wires at once": "DELETE FROM wires",
  "an edge": "DELETE FROM member_edges WHERE member_id='a'",
  "replaces a Wire":
    "INSERT OR REPLACE INTO wires SELECT id,target_kind,target_id,'b',level,ops,needs_passkey,asks,ends_at,requirements_id FROM wires WHERE id='w'",
  "the trust": "UPDATE trust_settings SET default_age_ms=1000",
  "many statements": "UPDATE rooms SET name='1' WHERE id='r'; UPDATE rooms SET name='2' WHERE id='r'",
};
for (const [what, statement] of Object.entries(WRITES))
  it("direct SQL: " + what, () =>
    within(({ storage }) => {
      const { sql } = storage;
      seed(sql);
      const before = identitySnapshot(sql);
      expect(identitySnapshot(sql)).toBe(before);
      const was = text(before);
      // Taken back: the same answer as before, whatever a read inside kept.
      expect(() =>
        storage.transactionSync(() => {
          sql.exec(statement);
          expect(text(identitySnapshot(sql))).toBe(fresh(sql));
          expect(text(identitySnapshot(sql))).not.toBe(was);
          throw new Error("back");
        }),
      ).toThrow("back");
      expect(text(identitySnapshot(sql))).toBe(was);
      sql.exec(statement);
      expect(text(identitySnapshot(sql))).toBe(fresh(sql));
      expect(text(identitySnapshot(sql))).not.toBe(was);
    }),
  );

it("a second way after one that was taken back never meets its answer", () =>
  within(({ storage }) => {
    const { sql } = storage;
    seed(sql);
    for (const name of ["one", "two"]) {
      try {
        storage.transactionSync(() => {
          sql.exec("UPDATE rooms SET name=? WHERE id='r'", name);
          expect(identitySnapshot(sql).rooms.find((r) => r.id === "r")!.name).toBe(name);
          throw new Error("back");
        });
      } catch {}
    }
    expect(text(identitySnapshot(sql))).toBe(fresh(sql));
  }));

it("a missing revision throws as before, and never answers from the cache", () =>
  within(({ storage: { sql } }) => {
    seed(sql);
    identitySnapshot(sql);
    sql.exec("DELETE FROM meta WHERE key='graph_revision'");
    expect(() => identitySnapshot(sql)).toThrow("Missing graph revision");
  }));

it("two databases in one process keep to themselves, also with the same revision", async () => {
  await within(({ storage: { sql } }) => {
    seed(sql);
    sql.exec("UPDATE meta SET value='same' WHERE key='graph_revision'");
    expect(identitySnapshot(sql).rooms.length).toBeGreaterThan(2);
  });
  await within(({ storage: { sql } }) => {
    sql.exec("UPDATE meta SET value='same' WHERE key='graph_revision'");
    expect(text(identitySnapshot(sql))).toBe(fresh(sql));
  });
});
