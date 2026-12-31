// History with very many requests of several people: what a page costs, who hears of a change, and one that does not read.
import type { HistoryAskItem, HistoryItem, HistoryResponse } from "@kitshn/core/history";
import { describe, expect } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { REQUEST_HISTORY_REPAIR } from "../src/v3/db/request-schema.ts";
import { putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { card } from "../src/v3/db/testkit.ts";
import {
  approval,
  disown,
  input,
  named,
  owner,
  scenario,
  second,
  type Fixture,
  type Login,
} from "./identity-login.ts";

const isAsk = (item: HistoryItem): item is HistoryAskItem => item.kind === "ask";
const rows = (page: HistoryResponse) => page.items.filter(isAsk);

/** Sam asks, Jo and the owner decide. Kim holds the whole map, and nobody asks them. */
async function start(f: Fixture) {
  putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops: ["room.rename"] });
  await f.grant([second, approval]);
  const terminal = await f.login("sam", false, 9);
  named(f);
  const [sam, jo] = [await f.login("sam", true), await f.login("jo", true)];
  putMember(f.sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  putWire(f.sql, { ...owner, id: "kims", who: "kim" });
  const kim = await f.login("kim", true);
  let count = 0;
  const ask = async () => {
    const name = "Name" + ++count;
    const reply = await terminal.op("room.rename", { ...input, name }, undefined, name);
    return (await reply.json<{ askId: string }>()).askId;
  };
  const answer = async (who: Login, id: string, action: "approve" | "deny") =>
    expect((await who.post("respond", { response: await who.action(id, action) })).status).toBe(200);
  return { sam, jo, kim, ask, answer };
}
/** The same request again and again, each `gap` ms older. */
function clone(f: Fixture, id: string, more: number, gap: number) {
  for (let n = 1; n <= more; n++) {
    const [next, by] = [crypto.randomUUID(), n * gap];
    f.sql.exec(
      `INSERT INTO request_parents SELECT ?, caller, json_set(frozen,'$.id',?,'$.expiresAt',expires_at-?), attempt,
        expires_at-?, closed, closed_at FROM request_parents WHERE id=?`,
      next,
      next,
      by,
      by,
      id,
    );
    for (const [table, columns] of [
      ["request_rows", "id, requirement, nonce"],
      ["request_answers", "row_id, principal, decision"],
      ["request_operation_refs", "projection"],
    ])
      f.sql.exec(`INSERT INTO ${table} SELECT ?, ${columns} FROM ${table} WHERE parent=?`, next, id);
  }
  for (const statement of REQUEST_HISTORY_REPAIR.run) f.sql.exec(statement);
}
async function measured<T>(f: Fixture, run: () => Promise<T>) {
  const plain = Object.getOwnPropertyDescriptor(f.storage, "sql");
  const { sql: value, cost } = trackSql(f.storage.sql);
  Object.defineProperty(f.storage, "sql", { value, configurable: true, enumerable: true });
  try {
    return { result: await run(), ...cost() };
  } finally {
    if (plain) Object.defineProperty(f.storage, "sql", plain);
    else Reflect.deleteProperty(f.storage, "sql");
  }
}

describe("a thousand requests", () => {
  scenario("cost little for who sees all of them, and nothing for who sees none", async (f) => {
    const { jo, kim, ask, answer } = await start(f);
    const alone = await measured(f, () => kim.history());
    const id = await ask();
    await answer(jo, id, "deny");
    clone(f, id, 999, 1);
    const [all, more, none] = [
      await measured(f, () => jo.history()),
      await measured(f, () => jo.history("?limit=50&counts=false&before=" + "9".repeat(13) + ":1:x")),
      await measured(f, () => kim.history()),
    ];
    console.log(
      "HISTORY of 1,000 requests, rows read:",
      JSON.stringify({ before: alone.rowsRead, all: all.rowsRead, page: more.rowsRead, none: none.rowsRead }),
    );
    expect(rows(all.result)).toHaveLength(50);
    expect(all.result.counts).toEqual({ running: 0, failed: 99, moreFailed: true });
    expect(all.rowsRead).toBeLessThan(2000);
    expect(more.rowsRead).toBeLessThan(1200);
    // Nothing in the answer says that there is anything, and it costs as much as without them.
    expect({ ...none.result, items: rows(none.result) }).toMatchObject({
      items: [],
      next: null,
      counts: { running: 0, failed: 0 },
    });
    expect(none.rowsRead - alone.rowsRead).toBeLessThan(20);
    for (const each of [all, more, none]) expect(each.rowsWritten).toBe(0);
    // A search looks at the words of each request that is for the reader.
    const search = await measured(f, () => jo.history("?q=nothingmatches"));
    console.log("HISTORY of 1,000 requests, a search without a match, rows read:", search.rowsRead);
    expect(search.rowsRead).toBeLessThan(9000);
    // Whoever was asked and may not open them any more is the dearest: each one has to be looked at.
    f.sql.exec("DELETE FROM request_answers");
    f.sql.exec("DELETE FROM wires WHERE who='jo'");
    f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
    const lost = await measured(f, () => jo.history());
    console.log("HISTORY of 1,000 requests that were for this reader once, rows read:", lost.rowsRead);
    expect(rows(lost.result)).toEqual([]);
    expect(lost.rowsRead).toBeLessThan(8000);
  });

  scenario("each comes once at one moment, page by page", async (f) => {
    const { sam, jo, ask, answer } = await start(f);
    const id = await ask();
    await answer(jo, id, "deny");
    clone(f, id, 60, 0);
    const every = f.sql.exec<{ id: string }>("SELECT id FROM request_parents").toArray();
    const seen: string[] = [];
    for (let next: string | null = ""; next !== null;) {
      const page: HistoryResponse = await sam.history(
        "?limit=7&category=access&counts=false" + (next && "&before=" + encodeURIComponent(next)),
      );
      seen.push(...page.items.map(({ key }) => key));
      next = page.next;
    }
    expect(seen).toHaveLength(every.length);
    expect(new Set(seen)).toEqual(new Set(every.map((each) => "ask:" + each.id)));
  });
});

scenario("the index goes with its requests, and an update adds what an older kitshn left out", async (f) => {
  const { jo, kim, ask, answer } = await start(f);
  const [open, denied] = [await ask(), await ask()];
  await answer(jo, denied, "deny");
  const index = () => f.sql.exec("SELECT * FROM request_history ORDER BY id").toArray();
  const [before, people] = [index(), f.sql.exec("SELECT * FROM request_audiences").toArray()];
  expect(before).toHaveLength(2);
  f.sql.exec("DELETE FROM request_history");
  for (const statement of REQUEST_HISTORY_REPAIR.run) f.sql.exec(statement);
  expect(index()).toEqual(before);
  // An older kitshn names no audience, so each request is looked at, and its page still decides.
  f.sql.exec("DELETE FROM request_history");
  f.sql.exec("UPDATE request_parents SET frozen=json_remove(frozen,'$.audience')");
  for (const statement of REQUEST_HISTORY_REPAIR.run) f.sql.exec(statement);
  expect(new Set(rows(await jo.history()).map(({ askId }) => askId))).toEqual(new Set([open, denied]));
  expect(rows(await kim.history())).toEqual([]);
  f.sql.exec("DELETE FROM request_parents");
  expect(index()).toEqual([]);
  expect(people.length).toBeGreaterThan(0);
});

describe("an open map", () => {
  const CHANGED = '{"type":"requests.changed"}';
  scenario("hears of each change only where its page opens", async (f) => {
    const { sam, jo, kim, ask, answer } = await start(f);
    const tabs: Record<string, string[]> = {};
    for (const [name, who] of Object.entries({ sam, jo, owner: await f.login("owner", true), kim })) {
      const list: string[] = (tabs[name] = []);
      (await who.listen("/ws")).addEventListener("message", ({ data }) => list.push(String(data)));
    }
    /** Does it, and waits until these tabs heard. The event names no request. */
    const heard = async (names: readonly string[], work: () => Promise<unknown>) => {
      for (const list of Object.values(tabs)) list.length = 0;
      await work();
      for (const name of names) await expect.poll(() => tabs[name]).toContain(CHANGED);
    };
    const all = ["sam", "jo", "owner"];
    let id = "";
    await heard(all, async () => (id = await ask()));
    await heard(all, () => answer(jo, id, "approve"));
    await heard(all, () => answer(f.admin, id, "deny"));
    await heard(all, async () => (id = await ask()));
    await heard(all, () => sam.op("ask.cancel", { askId: id }, undefined, "back"));
    // A read tells nobody, or each tab would read again and again. The next change is the first that they hear of.
    let read = -1;
    await heard(all, async () => {
      await jo.history();
      read = tabs["jo"]!.length;
      id = await ask();
    });
    expect(read).toBe(0);
    expect(tabs["jo"]).toEqual([CHANGED]);
    await heard(["jo", "owner"], () => disown(sam, id));
    // Kim hears that somebody signed a login out, as everybody does, and nothing of any request.
    expect(tabs["kim"]).not.toContain(CHANGED);
  });
});

scenario("one request that does not read hides no other one", async (f) => {
  const { jo, ask, answer } = await start(f);
  const [bad, good] = [await ask(), await ask()];
  for (const id of [bad, good]) await answer(jo, id, "approve");
  f.sql.exec(
    "UPDATE request_operation_refs SET projection=json_remove(projection,'$.review') WHERE parent=?",
    bad,
  );
  for (const who of [jo, f.admin])
    expect(rows(await who.history()).map(({ askId }) => askId)).toEqual([good]);
});

scenario("Expired is only for time that ran out", async (f) => {
  const { sam, jo, ask, answer } = await start(f);
  const [late, other] = [await ask(), await ask()];
  await answer(jo, other, "approve");
  f.sql.exec("UPDATE request_parents SET closed='expired',closed_at=? WHERE id=?", Date.now(), late);
  f.sql.exec("DELETE FROM wires WHERE who='jo'");
  f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
  const found = new Map(rows(await sam.history()).map((row) => [row.askId, row]));
  expect(found.get(late)).toMatchObject({ state: "expired" });
  expect(found.get(late)).not.toHaveProperty("changed");
  expect(found.get(other)).toMatchObject({ state: "expired", changed: true });
  expect((await sam.inbox(other))[0]).toMatchObject({ state: "stale" });
  expect(rows(await sam.history("?q=changed")).map(({ askId }) => askId)).toEqual([other]);
});

scenario("an ordinary request says Changed when another one or the app itself took its place", async (f) => {
  putWire(f.sql, { ...owner, id: "sams", who: "sam", targetId: "garden", asks: "owner" });
  const sam = await f.login("sam", true);
  // It is from before combined approvals were on.
  const says = (state: string) => putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state }));
  f.flags.enabled = false;
  says("off");
  expect((await sam.legacy("/op/room.rename", input)).ok).toBe(true);
  f.flags.enabled = true;
  says("on");
  const row = async () => rows(await f.admin.history())[0];
  expect(await row()).toMatchObject({ state: "pending" });
  const [{ id }] = f.sql.exec<{ id: string }>("SELECT id FROM asks").toArray() as [{ id: string }];
  f.sql.exec("UPDATE asks SET state='expired' WHERE id=?", id);
  expect(await row()).not.toHaveProperty("changed");
  for (const mark of ["replaced", "exists", "changed"]) {
    f.sql.exec(`UPDATE asks SET spec=json_set(spec,'$.${mark}',json('true')) WHERE id=?`, id);
    expect(await row()).toMatchObject({ state: "expired", changed: true });
    f.sql.exec(`UPDATE asks SET spec=json_remove(spec,'$.${mark}') WHERE id=?`, id);
  }
});

scenario("the Room filter finds a request about a card that the person sees", async (f) => {
  putRoom(f.sql, { id: "cellar", name: "Cellar", parentRoomId: null });
  putCard(f.sql, { ...card("shop"), roomId: "garden" });
  const ops = ["card.set_data"];
  putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops });
  await f.grant([second, approval]);
  const sam = await f.login("sam", true);
  const jo = await f.login("jo", true);
  const reply = await sam.op("card.set_data", { cardId: "shop", name: "Shop two" });
  const { askId } = await reply.json<{ askId: string }>();
  expect(askId).toEqual(expect.any(String));
  for (const who of [sam, jo, f.admin]) {
    expect(rows(await who.history("?roomId=garden"))).toMatchObject([{ askId, roomId: "garden" }]);
    expect(rows(await who.history("?roomId=cellar"))).toEqual([]);
  }
});
