import { type CardId, type MemberId, noRequest } from "@kitshn/core";
import type { HistoryResponse } from "@kitshn/core/history";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { changedAnswer } from "../src/v3/kernel/first-deploy.ts";
import { ASKS_PER_RUN, pruneAsks } from "../src/v3/kernel/ask-prune.ts";
import { olderKitshn } from "../src/v3/kernel/op.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { approvals, dev, kernel, op } from "./worker.ts";

/**
 * Requests from before the update go after 90 days. One that something still reads stays, because a deleted one does
 * not come back.
 */

const DAY = 86_400_000;
const SAM = "sam@example.com";
beforeAll(() => void Object.assign(approvals, { on: false }));
beforeEach(() => {
  stubAccessCerts();
  olderKitshn.asks = true;
});
afterEach(() => void (olderKitshn.asks = false));

const inSql = <T>(work: (sql: SqlStorage, storage: DurableObjectStorage) => T) =>
  runInDurableObject(kernel(), (_, { storage }) => work(storage.sql, storage));
const has = (id: string) => inSql((sql) => store.getAsk(sql, id) !== null);
const prune = (now = Date.now()) =>
  inSql((sql, storage) => storage.transactionSync(() => pruneAsks(sql, now)));

/** Sam holds a share that asks the owner. */
async function start() {
  await dev("/api/state");
  await inSql((sql) => {
    // The tests share one object.
    for (const table of ["asks", "changes", "deploy_starts"]) sql.exec(`DELETE FROM ${table}`);
    sql.exec("DELETE FROM meta WHERE key='asks_pruned_to'");
    sql.exec("DELETE FROM cards WHERE id='page'");
    sql.exec("DELETE FROM wires WHERE who='sam'");
    store.putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
    store.putCard(sql, card("page", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
    store.putMember(sql, {
      id: "sam",
      kind: "leaf",
      verifier: "person",
      externalId: SAM,
      body: { name: "Sam" },
    });
    store.putWire(sql, {
      id: "sams",
      who: "sam",
      targetKind: "room",
      targetId: "garden",
      level: "control",
      ops: null,
      asks: "owner",
      needsPasskey: false,
      endsAt: null,
    });
  });
}
let count = 0;
/** A real request of Sam. */
async function asked(name = "room.rename"): Promise<string> {
  const input =
    name === "room.rename" ? { roomId: "garden", name: `Name ${++count}` } : { cardId: "page", notes: "x" };
  const answer = (await op(name, input, SAM)) as {
    readonly askId?: string;
  };
  expect(answer.askId, JSON.stringify(answer)).toBeTypeOf("string");
  return answer.askId!;
}
/** Makes a request `days` older, and with `spec` in it. */
const age = (id: string, days: number, spec: Record<string, unknown> = {}, more = "state=state") =>
  inSql((sql) =>
    sql.exec(
      `UPDATE asks SET created_at=created_at-?1, expires_at=expires_at-?1, spec=json_patch(spec,?2), ${more} WHERE id=?3`,
      days * DAY,
      JSON.stringify(spec),
      id,
    ),
  );
const answer = async (askId: string, duration: "once" | "forever", targetScope = "room") => {
  const said = await op("ask.answer", {
    askId,
    answer: "approve",
    duration,
    targetScope,
    opScope: "op",
  });
  expect(said.ok, JSON.stringify(said)).toBe(true);
};
/** As the clean-up of the changes does it. */
const forgetChanges = () => inSql((sql) => sql.exec("DELETE FROM changes"));

it("deletes a request after 90 days, however it ended, and none before", async () => {
  await start();
  const [denied, used, expired, young, open] = [
    await asked(),
    await asked(),
    await asked(),
    await asked(),
    await asked(),
  ];
  await op("ask.answer", { askId: denied, answer: "deny" });
  await answer(used, "once");
  await forgetChanges();
  for (const id of [denied, used]) await age(id, 95);
  await age(expired, 95, {}, "state='expired'");
  await age(young, 89, {}, "state='expired'");
  // Nobody asked again, so nothing wrote down that their time is over.
  const [forgotten, late] = [await asked(), await asked()];
  await age(forgotten, 95);
  await age(late, 89);
  expect(await prune()).toBe(false);
  expect(await Promise.all([denied, used, expired, young, open].map(has))).toEqual([
    false,
    false,
    false,
    true,
    true,
  ]);
  expect([await has(forgotten), await has(late)]).toEqual([false, true]);
  // Its page and its command say what kitshn can still know.
  expect((await dev(`/api/asks/${used}`)).status).toBe(404);
  expect((await op("ask.read", { askId: used })).error).toEqual({
    code: "not-found",
    message: `No Ask ${used}. ${noRequest(90)}`,
  });
});

it("keeps the approval of a share that still stands, so its approver can take it back", async () => {
  await start();
  const askId = await asked();
  await answer(askId, "forever");
  await forgetChanges();
  await age(askId, 400);
  await prune();
  expect(await has(askId)).toBe(true);

  const revoked = await op("ask.answer", { askId, answer: "revoke" });
  expect(revoked.ok, JSON.stringify(revoked)).toBe(true);
  // The share is gone, and Undo of that change can bring it back.
  await prune();
  expect(await has(askId)).toBe(true);
  await forgetChanges();
  await prune();
  expect(await has(askId)).toBe(false);
});

it("keeps each request that something else still reads, and deletes it once nothing does", async () => {
  await start();
  const old = async (spec: Record<string, unknown>, more?: string) => {
    const id = await asked();
    await age(id, 100, spec, more ?? "state='approved'");
    return id;
  };
  const by = { by: "owner", at: 1, duration: "once" };
  const kept = {
    day: await old({ answer: { ...by, until: Date.now() - DAY } }),
    "change of its answer": await old({ answer: by }),
    release: await old({ answer: by }),
    move: await old({ answer: by }),
    consent: await old({ answer: by }),
    "approval beside a consent": await old({ answer: by }),
    "consent beside an approval": await old({ answer: by }),
    start: await old({ answer: by }),
    "empty page": await old({ publish: { cardId: "page" } }, "state='approved', shape='card.create'"),
  };
  const gone = await old({ answer: by });
  const over = await old({ answer: by });
  await inSql((sql) => {
    sql.exec(
      "INSERT INTO changes(at,member,summary,patch) VALUES(?,'owner',?,'[]')",
      Date.now(),
      `ask.answer ${kept["change of its answer"]} once`,
    );
    // It has no file yet.
    sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES('page','')");
    const release = (revision: string, state: string, plan: object) =>
      sql.exec(
        `INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan) VALUES(?,'page','sam',?,'{}',?,?)`,
        revision,
        revision,
        state,
        JSON.stringify(plan),
      );
    release("r1", "routing", { approvalId: kept.release });
    release("r2", "confirmed", { approvalId: kept.move, retire: { kind: "worker" } });
    release("r3", "staging", { approvalId: null, consentId: kept.consent });
    release("r5", "staging", {
      approvalId: kept["approval beside a consent"],
      consentId: kept["consent beside an approval"],
    });
    // It is live, and nothing asks for its approval any more.
    release("r4", "confirmed", { approvalId: over });
    sql.exec(
      `INSERT INTO deploy_starts(card_id,job,op,caller,plan,approval,state,uploaded,upload_ends,at)
       VALUES('page','j','cf-app.deploy','sam','p',?,'staging',0,0,?)`,
      kept.start,
      Date.now(),
    );
  });
  await prune();
  const left = await Promise.all(Object.entries(kept).map(async ([why, id]) => [why, await has(id)]));
  expect(Object.fromEntries(left)).toEqual(Object.fromEntries(Object.keys(kept).map((why) => [why, true])));
  expect([await has(gone), await has(over)]).toEqual([false, false]);

  await inSql((sql) => {
    for (const table of ["changes", "deploy_starts"]) sql.exec(`DELETE FROM ${table}`);
    sql.exec("DELETE FROM cards WHERE id='page'");
  });
  // The approval of new versions counts from the end of its day.
  await prune(Date.now() + 95 * DAY);
  const last = await Promise.all(
    Object.entries(kept).map(async ([why, id]) => ((await has(id)) ? [why] : [])),
  );
  expect(last.flat()).toEqual([]);
});

it("keeps of the answers to first deploys only those that a next one goes by", async () => {
  await start();
  const by = { by: "owner", at: 1, duration: "once" };
  const deploy = { roomId: "garden", missingRoom: null, wires: [], envSummary: [] };
  const chose = { ...by, room: { roomId: "shed" } };
  let at = 0;
  const old = async (app: string, answer: object, more = {}, state = "approved") => {
    const id = await asked();
    const spec = {
      text: `deploy.ensure_card ${app}: create it`,
      deploy,
      answer: { ...answer, at: ++at },
      ...more,
    };
    await age(id, 100, spec, `state='${state}'`);
    // A merge of JSON leaves out a null.
    await inSql((sql) =>
      sql.exec(
        "UPDATE asks SET spec=json_set(spec,'$.deploy',json(?)) WHERE id=?",
        JSON.stringify(deploy),
        id,
      ),
    );
    return id;
  };
  const same = await old("same", by);
  const refused = await old("refused", by, { app: "501:web" }, "denied");
  const changed = await old("changed", chose);
  const [before, after] = [
    await old("twice", chose),
    await old("twice", { ...chose, room: { roomId: "barn" } }),
  ];
  const [taken, back] = [await old("back", chose), await old("back", by)];
  const [stays, revoked] = [await old("revoked", chose), await old("revoked", by, { revoked: true })];
  // The machine of the later answer is the one that the next deploy takes anyway, and somebody withdrew that answer.
  const machine = await old("machine", { ...chose });
  const withdrawn = await old("machine", { ...by, choice: "box" }, { revoked: true });
  const left = async () =>
    Object.entries({
      same,
      refused,
      changed,
      before,
      after,
      taken,
      back,
      stays,
      revoked,
      machine,
      withdrawn,
    });
  const names = async () => {
    const found: string[] = [];
    for (const [name, id] of await left()) if (await has(id)) found.push(name);
    return found;
  };
  await inSql((sql) =>
    sql.exec("UPDATE asks SET shape='deploy.ensure_card' WHERE id IN (?,?)", machine, withdrawn),
  );
  const broken = await old("broken", by);
  await inSql((sql) =>
    sql.exec("UPDATE asks SET spec=json_remove(spec,'$.deploy.roomId') WHERE id=?", broken),
  );
  await forgetChanges();
  await prune();
  // Nobody can read this one, so it stays, and it holds up no other one.
  expect(await has(broken)).toBe(true);
  // The one that took a change back stays as long as that change does, so the change never counts again.
  expect(await names()).toEqual(["changed", "after", "back", "stays", "machine", "withdrawn"]);
  const goesBy = await inSql((sql) =>
    changedAnswer(
      sql,
      { caller: "sam" as MemberId, op: "deploy.ensure_card" },
      { cardId: "machine" as CardId, placeId: "box" as CardId },
    ),
  );
  expect(goesBy?.line.text).toContain("chose the Room");
  await prune();
  expect(await names()).toEqual(["changed", "after", "stays", "machine", "withdrawn"]);
});

it("spreads the first clean-up over days, and the newest requests stay right meanwhile", async () => {
  await start();
  const OLD = 1_000;
  const [open, template, share] = [await asked(), await asked(), await asked("card.set_data")];
  // For another operation, so the open requests still need their approval.
  await answer(share, "forever", "card");
  await inSql((sql) => {
    const columns = "caller, shape, target, spec, args_hash||'-'||i, approver";
    const series = (n: number) =>
      `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${n})`;
    const states = "CASE i%4 WHEN 0 THEN 'expired' WHEN 1 THEN 'denied' ELSE 'approved' END";
    const copies = (from: string, name: string, n: number, days: number) =>
      sql.exec(
        `${series(n)} INSERT INTO asks SELECT ?1||'-'||i, ${columns}, ${states}, created_at-?2-i*60000, expires_at-?2-i*60000
         FROM asks, seq WHERE id=?3`,
        name,
        days * DAY,
        from,
      );
    copies(template, "old", OLD, 95);
    copies(template, "new", 60, 1);
    // More than one run looks at, all kept, and older than the ones that go.
    copies(share, "kept", 600, 200);
  });
  const look = async () => {
    const page = await (await dev("/api/history?limit=50&category=access")).json<HistoryResponse>();
    const one = await dev(`/api/asks/${open}`);
    const inbox = await (await dev("/api/asks/pending")).json<{ asks: unknown[] }>();
    return { page, status: one.status, inbox: inbox.asks.length };
  };
  const before = await look();
  expect(before).toMatchObject({ status: 200, inbox: 2, page: { items: { length: 50 } } });

  const left = () =>
    inSql((sql) =>
      sql
        .exec<{ id: string }>("SELECT id FROM asks WHERE id GLOB 'old-*' ORDER BY created_at, id")
        .toArray()
        .map(({ id }) => id),
    );
  const all = await left();
  const due = await inSql((sql) => store.nextRetention(sql, Date.now()));
  const days: number[] = [];
  let now = due;
  for (let day = 0; (await left()).length > 0; day++) {
    expect(day).toBeLessThan(6);
    const written = await inSql((sql, storage) => {
      const meter = trackSql(sql);
      for (const end = now + DAY; now < end; now = store.nextRetention(sql, now))
        storage.transactionSync(() => store.pruneHistory(meter.sql, now, () => pruneAsks(meter.sql, now)));
      return meter.cost();
    });
    days.push(written.rowsWritten);
    expect(written.rowsRead).toBeLessThan(20_000);
    // The oldest ones go first, so what stays has no hole.
    const rest = await left();
    expect(rest).toEqual(all.slice(all.length - rest.length));
    expect(all.length - rest.length).toBeLessThanOrEqual((day + 1) * 4 * ASKS_PER_RUN);
    expect(await look()).toEqual(before);
  }
  expect(days.length).toBeGreaterThan(2);
  expect(Math.max(...days)).toBeLessThan(4_000);
  expect(
    await inSql((sql) => sql.exec("SELECT count(*) AS n FROM asks WHERE id GLOB 'kept-*'").one().n),
  ).toBe(600);
  // Once a day it looks at the kept ones again, and writes nothing for them.
  expect(await has(open)).toBe(true);
});

it("goes by the days that an owner set, shorter and longer", async () => {
  await start();
  const [old, older] = [await asked(), await asked()];
  await age(old, 40, {}, "state='expired'");
  await age(older, 200, {}, "state='expired'");
  const keep = (days: number) =>
    inSql((sql) => store.putMeta(sql, "history_kept", JSON.stringify({ days, jobDays: 30, changes: 5000 })));
  await keep(365);
  await prune();
  expect([await has(old), await has(older)]).toEqual([true, true]);
  await keep(30);
  await prune();
  expect([await has(old), await has(older)]).toEqual([false, false]);
  await inSql((sql) => store.deleteMeta(sql, "history_kept"));
});

it("runs with the alarm, and an interrupted run leaves nothing half done", async () => {
  await start();
  const askId = await asked();
  await age(askId, 95, {}, "state='expired'");
  await expect(
    inSql((sql, storage) =>
      storage.transactionSync(() => {
        pruneAsks(sql, Date.now());
        throw new Error("interrupted");
      }),
    ),
  ).rejects.toThrow("interrupted");
  expect(await has(askId)).toBe(true);
  await inSql((sql) => store.putMeta(sql, "history_retention_due", "1"));
  await runAlarm(kernel());
  expect(await has(askId)).toBe(false);
});
