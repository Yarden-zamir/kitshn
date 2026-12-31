// What proxies left behind: an update, a copy that comes back and Undo keep the cards and bring nothing else back.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { TABLES, migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { stubAccessCerts } from "./access.ts";
import { copyOf, returnInto } from "./copy.ts";
import worker from "../src/v3/worker.ts";
import { DEV_ENV, dev, kernel, made, op, v3Env } from "./worker.ts";

beforeEach(() => stubAccessCerts());

const SAYS =
  "This card was a proxy. kitshn has no proxies any more, so it does nothing now. You can delete it.";
const inEmpty = <R>(body: (storage: DurableObjectStorage) => R | Promise<R>) =>
  runInDurableObject(v3Env.KITSHN.getByName(crypto.randomUUID()), async (_, { storage }) => {
    await storage.deleteAll();
    return body(storage);
  });

/** The table of a kitshn that still has proxies, with two of them. */
function widen(sql: SqlStorage): void {
  const triggers = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND sql LIKE '%card_capabilities%'",
    )
    .toArray();
  for (const { name } of triggers) sql.exec(`DROP TRIGGER "${name}"`);
  sql.exec("CREATE TABLE kept AS SELECT * FROM card_capabilities");
  sql.exec("DROP TABLE card_capabilities");
  sql.exec(TABLES.card_capabilities.replace("'expose'", "'expose', 'proxy'"));
  sql.exec("INSERT INTO card_capabilities SELECT * FROM kept");
  sql.exec("DROP TABLE kept");
  for (const trigger of triggers) sql.exec(trigger.sql);
  for (const id of ["api", "noted"])
    sql.exec(
      `INSERT INTO card_capabilities (card_id, capability, version, config, granted_by)
       VALUES (?, 'proxy', 1, '{"baseUrl":"https://api.example.org"}', 'owner')`,
      id,
    );
  store.putMeta(sql, "v3_additions", "additions-before");
}

/** A kitshn from before the update: two proxies, an app that calls one, an issued token, and shares. */
function old(storage: DurableObjectStorage, identity: boolean): void {
  const { sql } = storage;
  migrateV3(storage, identity ? "activate-identity" : undefined);
  store.putRoom(sql, { id: "work", parentRoomId: null, name: "work" });
  const leaf = (id: string, verifier: string, body: object = { name: id }) =>
    store.putMember(sql, {
      id,
      kind: "leaf",
      verifier,
      externalId: `${id}@example.com`,
      body: body as never,
    });
  leaf("owner", "person");
  leaf("kim", "person");
  leaf("token", "proxy_token", { name: "token", proxyCardId: "api", issuedBy: "owner" });
  store.putCard(sql, card("api", { roomId: "work" }));
  store.putCard(sql, { ...card("noted", { roomId: "work" }), notes: "Ask Kim." });
  const links = [{ relation: "uses" as const, toCardId: "api", config: { grantedBy: "owner" } }];
  store.putCard(sql, card("app", { roomId: "work", capabilities: { workload: { driver: "site" } }, links }));
  const put = (id: string, who: string, ops: readonly string[] | null) =>
    store.putWire(sql, {
      id,
      targetKind: "card",
      targetId: "api",
      who,
      level: "use",
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    } as never);
  put("of-token", "token", ["proxy.call"]);
  put("calls", "kim", ["proxy.call"]);
  put("mixed", "kim", ["proxy.call", "card.look"]);
  put("all", "kim", null);
  widen(sql);
  sql.exec("INSERT INTO capability_sync (card_id, capability, desired_version) VALUES ('api', 'proxy', 1)");
}

const left = (sql: SqlStorage) => {
  const graph = loadGraph(sql);
  const cards = ["api", "noted", "app"].map((id) => graph.cards.get(id as never)!);
  return {
    notes: cards.map(({ notes }) => notes),
    capabilities: cards.map(({ capabilities }) => Object.keys(capabilities)),
    links: cards.flatMap((each) => each.links),
    // Without the shares that kitshn makes by itself.
    wires: Object.fromEntries(
      [...graph.wires.values()].filter(({ targetId }) => targetId === "api").map(({ id, ops }) => [id, ops]),
    ),
    tokens: [...graph.members.values()].filter(({ id }) => id === "token"),
  };
};
const LEFT = {
  notes: [SAYS, `Ask Kim.\n\n${SAYS}`, ""],
  capabilities: [[], [], ["workload"]],
  links: [],
  wires: { mixed: ["card.look"], all: null },
  tokens: [],
};

describe.each([
  ["without combined approvals", false],
  ["with combined approvals", true],
])("%s", (_name, identity) => {
  it("an update keeps the card with a note, and ends each token and its share", () =>
    inEmpty((storage) => {
      old(storage, identity);
      migrateV3(storage);
      expect(left(storage.sql)).toEqual(LEFT);
      expect(
        storage.sql.exec("SELECT 1 FROM capability_sync WHERE capability='proxy'").toArray(),
      ).toHaveLength(0);
      // Also when the table is wide again, a second update leaves the note there once.
      widen(storage.sql);
      migrateV3(storage);
      expect(left(storage.sql)).toEqual(LEFT);
    }));

  it("a copy from before comes back the same way", async () => {
    const copy = await inEmpty(async (storage) => {
      old(storage, identity);
      return copyOf(storage.sql);
    });
    await inEmpty(async (storage) => {
      await returnInto(storage, copy);
      expect(left(storage.sql)).toEqual(LEFT);
    });
  });
});

it("gives a deleted card back without its proxy, and brings back no token", async () => {
  await dev("/api/state");
  const roomId = await made("room.create", { name: "Work", parentRoomId: null }, "roomId");
  const cardId = await made(
    "card.create",
    { name: "api", roomId, placeId: null, capabilities: {} },
    "cardId",
  );
  const changeId = await made("card.delete", { cardId }, "changeId");
  const db = <T>(run: (sql: SqlStorage) => T) =>
    runInDurableObject(kernel(), (_, { storage }) => run(storage.sql));
  await db((sql) => {
    const { patch } = sql
      .exec<{ patch: string }>("SELECT patch FROM changes WHERE id = ?", Number(changeId))
      .one();
    const rows = (JSON.parse(patch) as Record<string, any>[]).map((entry) =>
      entry["table"] === "cards"
        ? {
            ...entry,
            before: { ...entry["before"], links: [{ relation: "uses", toCardId: "gone", config: {} }] },
          }
        : entry,
    );
    const member = {
      id: "token",
      kind: "leaf",
      verifier: "proxy_token",
      externalId: `${cardId}:nonce`,
      body: {},
    };
    rows.push(
      {
        table: "card_capabilities",
        id: `${cardId}/proxy`,
        cardId,
        capability: "proxy",
        before: { version: 1, config: {}, grantedBy: null },
        after: null,
      },
      { table: "members", id: "token", before: { member, memberIds: [] } },
    );
    sql.exec("UPDATE changes SET patch = ? WHERE id = ?", JSON.stringify(rows), Number(changeId));
  });
  expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
  await db((sql) => {
    expect(store.getCard(sql, cardId)).toMatchObject({ capabilities: {}, links: [] });
    expect(store.getMember(sql, "token")).toBeNull();
  });
});

it("says to an older client what to use in place of a proxy", async () => {
  await dev("/api/state");
  for (const name of ["configure", "issue_token", "revoke_token", "list_tokens"])
    expect(await op(`proxy.${name}`, { cardId: "api" })).toMatchObject({
      ok: false,
      error: { code: "not-found", message: expect.stringContaining("Give the key to the app as a secret") },
    });
});

it("answers an app that still calls a proxy with an error, never with the page of the map", async () => {
  const ASSETS = { fetch: async () => new Response("<html>") };
  for (const path of ["/proxy/api/v1", "/join/proxy/api/v1"]) {
    const answer = await worker.fetch(new Request("http://localhost" + path), {
      ...DEV_ENV,
      ASSETS,
    } as never);
    expect(answer.status, path).toBe(410);
    expect(await answer.text()).toContain("kitshn has no proxies any more");
  }
});
