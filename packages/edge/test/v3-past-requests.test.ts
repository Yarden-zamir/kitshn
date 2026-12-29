// A request of several people keeps its page and its row in History for 90 days, and nothing that could start something.
import type { RequestView } from "@kitshn/core";
import type { HistoryAskItem, HistoryItem } from "@kitshn/core/history";
import { expect } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { REQUEST_HISTORY_REPAIR } from "../src/v3/db/request-schema.ts";
import { HISTORY_KEPT_KEY, putMeta, putMember, putWire } from "../src/v3/db/store.ts";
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

const DAY = 24 * 60 * 60 * 1000;
const isAsk = (item: HistoryItem): item is HistoryAskItem => item.kind === "ask";
const rows = async (who: Login, query?: string) => (await who.history(query)).items.filter(isAsk);
/** The page of one request, or null for whoever may not open it. */
const page = async (who: Login, id: string) =>
  (await who.inbox(id)).find((view: RequestView) => view.id === id) ?? null;
/** So many days go by since each request ended, and kitshn cleans up. */
const later = async (f: Fixture, days: number) => {
  for (const table of ["request_parents", "past_requests"])
    f.sql.exec(`UPDATE ${table} SET closed_at=closed_at-?`, days * DAY);
  f.sql.exec("DELETE FROM meta WHERE key='history_retention_due'");
  await f.map.alarm();
};
const count = (f: Fixture, table: string) =>
  f.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;

/** Sam asks from a terminal. Jo and the owner decide. Kim may decide too, as one of a group, and owns nothing. */
async function start(f: Fixture) {
  const ops = ["room.rename", "wire.set", "wire.delete"];
  putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops });
  await f.grant([second, approval]);
  const terminal = await f.login("sam", false, 9);
  named(f);
  const [sam, jo] = [await f.login("sam", true, 9, Date.now() - 60_000), await f.login("jo", true)];
  let made = 0;
  const ask = async () => {
    const name = "Name" + ++made;
    const reply = await terminal.op("room.rename", { ...input, name }, undefined, name);
    return (await reply.json<{ askId: string }>()).askId;
  };
  const answer = async (who: Login, id: string, action: "approve" | "deny") =>
    expect((await who.post("respond", { response: await who.action(id, action) })).status).toBe(200);
  /** One that ran, one that the owner denied, one that Sam took back, and one that nobody answered. */
  const all = async () => {
    // The one that runs comes last, because it changes what the others are about.
    const denied = await ask();
    await answer(f.admin, denied, "deny");
    const back = await ask();
    await sam.op("ask.cancel", { askId: back }, undefined, "back");
    const open = await ask();
    f.sql.exec("UPDATE request_parents SET closed='expired',closed_at=? WHERE id=?", Date.now(), open);
    const ran = await ask();
    for (const who of [jo, f.admin]) await answer(who, ran, "approve");
    const name = "Name" + made;
    expect((await terminal.op("room.rename", { ...input, name }, ran, name)).status).toBe(200);
    return { ran, denied, back, open };
  };
  return { terminal, sam, jo, ask, answer, all };
}

scenario("the page and the row stay as they were, for the same people", async (f) => {
  const { sam, jo, all } = await start(f);
  const ids = Object.values(await all());
  putMember(f.sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  putWire(f.sql, { ...owner, id: "kims", who: "kim" });
  const people = [sam, jo, f.admin, await f.login("kim", true)];
  const seen = () =>
    Promise.all(
      people.map(async (who) => ({
        // Of each row, how long its answer counted is over, and so is the use of its nonce.
        pages: await Promise.all(
          ids.map(async (id) => {
            const view = await page(who, id);
            return (
              view && { ...view, rows: view.rows.map((row) => ({ ...row, validUntil: null, nonce: null })) }
            );
          }),
        ),
        rows: await rows(who),
      })),
    );
  const before = await seen();
  // The last one changed what the others are about, so of those only who took part reads them.
  expect(before.map(({ rows }) => rows.length)).toEqual([4, 1, 2, 0]);
  await later(f, 6);
  expect([count(f, "request_parents"), count(f, "past_requests")]).toEqual([4, 0]);
  await later(f, 2);
  expect([count(f, "request_parents"), count(f, "past_requests")]).toEqual([0, 4]);
  expect(await seen()).toEqual(before);
});

scenario("nothing is left with which something could start", async (f) => {
  const { terminal, sam, all } = await start(f);
  const { ran, open } = await all();
  const secret = f.sql
    .exec<{ text: string }>(
      `SELECT json_extract(frozen,'$.origin.argsHash') AS text FROM request_parents
        UNION SELECT json_extract(frozen,'$.origin.identity') FROM request_parents
        UNION SELECT json_extract(frozen,'$.scopeDigest') FROM request_parents
        UNION SELECT nonce FROM request_rows`,
    )
    .toArray();
  await later(f, 8);
  for (const table of ["rows", "answers", "receipts", "operation_refs", "prompts"])
    expect([table, count(f, "request_" + table)]).toEqual([table, 0]);
  const kept = f.sql
    .exec<{ page: string }>("SELECT page FROM past_requests")
    .toArray()
    .map((row) => row.page)
    .join();
  expect(secret.length).toBeGreaterThan(8);
  for (const { text } of secret) expect(kept).not.toContain(text);
  // The same call finds no approvals.
  f.sql.exec("UPDATE rooms SET name='Garden' WHERE id='garden'");
  for (const id of [ran, open]) {
    const reply = await terminal.op("room.rename", { ...input, name: "Name4" }, id, "late-" + id);
    expect(reply.status).not.toBe(200);
  }
  expect(f.room()).toBe("Garden");
  expect((await page(sam, open))!.rows.flatMap((row) => row.actions)).toEqual([]);
});

scenario(
  "only the same people read it, and one who never decided only while they see the target",
  async (f) => {
    const { sam, all, ask, jo } = await start(f);
    const { ran } = await all();
    // Jo could have denied this one, and only the owner did.
    const denied = await ask();
    await f.admin.post("respond", { response: await f.admin.action(denied, "deny") });
    expect(await page(jo, denied)).not.toBeNull();
    await later(f, 8);
    expect([await page(jo, ran), await page(jo, denied)]).toEqual([expect.anything(), expect.anything()]);
    f.sql.exec("DELETE FROM wires WHERE who='jo'");
    expect(await page(jo, ran)).not.toBeNull();
    expect(await page(jo, denied)).toBeNull();
    expect((await rows(jo)).map(({ askId }) => askId)).not.toContain(denied);
    // An owner gives the Member of Sam to somebody else.
    expect(await rows(sam)).toHaveLength(5);
    putMember(f.sql, {
      kind: "leaf",
      id: "sam",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    const kim = await f.login("kim", true);
    expect([await page(kim, ran), await rows(kim)]).toEqual([null, []]);
    expect((await disown(kim, ran))[0]).toBe(409);
  },
);

scenario('"This wasn\'t me" still signs the other login out', async (f) => {
  const { terminal, sam, all, ask } = await start(f);
  const { ran } = await all();
  await later(f, 8);
  const open = await ask();
  expect((await page(sam, ran))!.login).toMatchObject({ current: false, shared: false });
  expect((await disown(terminal, ran))[0]).toBe(409);
  expect((await disown(f.admin, ran))[0]).toBe(409);
  const message =
    "What the request did stays. What kitshn can undo is in History. Its other open request is closed too.";
  expect(await disown(sam, ran)).toEqual([200, { message: "Chrome on a Mac is signed out. " + message }]);
  expect((await terminal.post("inbox")).status).toBe(403);
  expect(await page(sam, ran)).toMatchObject({ state: "consumed", disowned: true, login: { ended: true } });
  expect((await page(sam, open))!.state).toBe("cancelled");
});

scenario("the list and the page agree after somebody left the group that was asked", async (f) => {
  const group = (...members: string[]) => {
    putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } } as never);
    f.sql.exec("DELETE FROM member_edges WHERE set_id='team'");
    for (const id of members) f.sql.exec("INSERT INTO member_edges(set_id,member_id) VALUES('team',?)", id);
    f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
  };
  for (const id of ["lee", "kim"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  group("jo", "lee");
  putWire(f.sql, { ...owner, id: "teams", who: "team", targetId: "garden", ops: ["room.rename"] });
  await f.grant([{ kind: "approval", memberId: "team", self: true }]);
  const [sam, jo, lee, kim] = [
    await f.login("sam", true),
    await f.login("jo", true),
    await f.login("lee", true),
    await f.login("kim", true),
  ];
  const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
  expect((await jo.post("respond", { response: await jo.action(askId, "deny") })).status).toBe(200);
  await later(f, 8);
  expect(count(f, "past_requests")).toBe(1);
  const readers = async () => {
    const found: string[] = [];
    for (const [name, who] of Object.entries({ sam, jo, lee, kim })) {
      const listed = (await rows(who)).some((row) => row.askId === askId);
      expect([name, listed]).toEqual([name, (await page(who, askId)) !== null]);
      if (listed) found.push(name);
    }
    return found;
  };
  expect(await readers()).toEqual(["sam", "jo", "lee"]);
  // Jo decided. Lee could have, and does not see the Room any more. Kim comes too late.
  group("kim");
  expect(await readers()).toEqual(["sam", "jo"]);
});

scenario("one that an older kitshn wrote is listed only for its people from then on", async (f) => {
  const { sam, jo, ask, answer } = await start(f);
  const id = await ask();
  await answer(f.admin, id, "deny");
  f.sql.exec("DELETE FROM request_history");
  f.sql.exec("DELETE FROM request_audiences");
  f.sql.exec("UPDATE request_parents SET frozen=json_remove(frozen,'$.audience','$.holder')");
  for (const statement of REQUEST_HISTORY_REPAIR.run) f.sql.exec(statement);
  await later(f, 8);
  const [row, ...more] = f.sql.exec("SELECT audience, failed FROM request_history").toArray();
  expect(more).toEqual([]);
  expect(row).toEqual({ audience: expect.stringMatching(/^.{16}$/), failed: 1 });
  for (const who of [sam, jo, f.admin]) expect((await rows(who)).map(({ askId }) => askId)).toEqual([id]);
  expect((await sam.history()).counts).toEqual({ running: 0, failed: 1 });
});

scenario("90 days after its end it is gone, and the line in History is back", async (f) => {
  const { sam, ask } = await start(f);
  const back = await ask();
  await sam.op("ask.cancel", { askId: back }, undefined, "back");
  const lines = async () =>
    (await f.admin.history()).items.flatMap((item) => (item.kind === "change" ? [item.op] : []));
  await later(f, 8);
  expect(await lines()).not.toContain("request.cancel");
  await later(f, 81);
  expect(await page(sam, back)).not.toBeNull();
  await later(f, 2);
  expect([await page(sam, back), await rows(sam)]).toEqual([null, []]);
  for (const table of ["past_requests", "request_history", "request_audiences"])
    expect([table, count(f, table)]).toEqual([table, 0]);
  expect(await lines()).toContain("request.cancel");
});

scenario("an owner can choose another time than these 90 days", async (f) => {
  const { sam, ask } = await start(f);
  const back = await ask();
  await sam.op("ask.cancel", { askId: back }, undefined, "back");
  putMeta(f.sql, HISTORY_KEPT_KEY, JSON.stringify({ days: 30, jobDays: 30, changes: 5000 }));
  await later(f, 8);
  await later(f, 21);
  expect(await page(sam, back)).not.toBeNull();
  await later(f, 2);
  expect(await page(sam, back)).toBeNull();
});

/** Copies the request `id`, one each `every` milliseconds before it. */
function many(f: Fixture, id: string, copies: number, every: number) {
  for (let n = 1; n <= copies; n++) {
    const next = crypto.randomUUID();
    f.sql.exec(
      `INSERT INTO request_parents SELECT ?, caller, json_set(frozen,'$.id',?,'$.expiresAt',expires_at-?), attempt,
        expires_at-?, closed, closed_at-? FROM request_parents WHERE id=?`,
      ...[next, next, n * every, n * every, n * every].concat(id as never),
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
async function costOf(f: Fixture, work: () => unknown) {
  const { storage } = (f.map as unknown as { ctx: { storage: DurableObjectStorage } }).ctx;
  const plain = Object.getOwnPropertyDescriptor(storage, "sql");
  const { sql: value, cost } = trackSql(storage.sql);
  Object.defineProperty(storage, "sql", { value, configurable: true });
  try {
    await work();
  } finally {
    if (plain) Object.defineProperty(storage, "sql", plain);
    else Reflect.deleteProperty(storage, "sql");
  }
  return cost();
}

scenario("a thousand of them cost little, also a search and one who may open none any more", async (f) => {
  const { sam, jo, ask, answer } = await start(f);
  const id = await ask();
  await answer(f.admin, id, "deny");
  many(f, id, 999, 60_000);
  putMember(f.sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  putWire(f.sql, { ...owner, id: "kims", who: "kim" });
  const kim = await f.login("kim", true);
  f.sql.exec("UPDATE request_parents SET closed_at=closed_at-?", 8 * DAY);
  const moved = await costOf(f, () => f.map.alarm());
  console.log("PAST 32 requests move, rows:", moved.rowsRead, "read,", moved.rowsWritten, "written");
  while (count(f, "request_parents") > 0) await f.map.alarm();
  expect([count(f, "past_requests"), count(f, "request_history")]).toEqual([1000, 1000]);
  const costs: Record<string, number> = {};
  const read = async (what: string, who: Login, query: string | undefined, shown: number, most: number) => {
    let found = 0;
    const { rowsRead, rowsWritten } = await costOf(f, async () => (found = (await rows(who, query)).length));
    costs[what] = rowsRead;
    expect([what, found, rowsWritten]).toEqual([what, shown, 0]);
    expect(rowsRead, what).toBeLessThan(most);
  };
  await read("warm", kim, undefined, 0, 1000);
  await read("asked", sam, undefined, 50, 600);
  await read("could have decided", jo, undefined, 50, 600);
  await read("a search without a match", sam, "?q=nothingmatches", 0, 4000);
  await read("was never asked", kim, undefined, 0, 60);
  f.sql.exec("DELETE FROM wires WHERE who='jo'");
  f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
  // The first read after a change of the map notes it.
  await rows(kim);
  await read("was asked once", jo, undefined, 0, 2500);
  console.log("PAST 1,000 requests, rows read:", JSON.stringify(costs));
});
