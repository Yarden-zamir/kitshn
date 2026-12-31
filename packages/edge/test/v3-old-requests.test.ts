import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import * as store from "../src/v3/db/store.ts";
import { ASKS_PER_RUN, pruneAsks } from "../src/v3/kernel/ask-prune.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { dev, kernel } from "./worker.ts";

/** Requests from before 3.0 only stand in History. They go with it, whatever their state. */
const DAY = 86_400_000;
beforeEach(() => stubAccessCerts());

const inSql = <T>(work: (sql: SqlStorage) => T) =>
  runInDurableObject(kernel(), (_, { storage }) => storage.transactionSync(() => work(storage.sql)));
const left = () =>
  inSql((sql) =>
    sql
      .exec<{ id: string }>("SELECT id FROM asks ORDER BY id")
      .toArray()
      .map(({ id }) => id),
  );
const put = (id: string, days: number, state = "approved") =>
  inSql((sql) => {
    const at = Date.now() - days * DAY;
    sql.exec(
      `INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
       VALUES(?,'owner','room.rename','room:garden','{}',?,'owner',?,?,?)`,
      id,
      id,
      state,
      at,
      at + DAY,
    );
  });
async function start() {
  await dev("/api/state");
  await inSql((sql) => sql.exec("DELETE FROM asks"));
}

it("deletes one after the days of History, however it ended, and none before", async () => {
  await start();
  const { days } = await inSql((sql) => store.historyKept(sql));
  for (const state of ["approved", "denied", "expired", "pending"]) {
    await put("old-" + state, days + 1, state);
    await put("young-" + state, days - 1, state);
  }
  expect(await inSql((sql) => pruneAsks(sql, Date.now()))).toBe(false);
  expect(await left()).toEqual(["young-approved", "young-denied", "young-expired", "young-pending"]);
});

it("spreads many over several runs, and the alarm goes on by itself", async () => {
  await start();
  for (let n = 0; n < ASKS_PER_RUN + 5; n += 1) await put("old-" + n, 1000 + n);
  expect(await inSql((sql) => pruneAsks(sql, Date.now()))).toBe(true);
  // The oldest go first.
  expect(await left()).toEqual(["old-0", "old-1", "old-2", "old-3", "old-4"]);
  await inSql((sql) => sql.exec("DELETE FROM meta WHERE key='history_retention_due'"));
  await runAlarm(kernel());
  await expect.poll(left).toEqual([]);
});

it("reads no request that stays", async () => {
  await start();
  await inSql((sql) =>
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
       INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
       SELECT 'young-'||i,'owner','room.rename','room:garden','{}','h'||i,'owner','approved',?1,?1 FROM n`,
      Date.now() - DAY,
    ),
  );
  const { rowsRead } = await inSql((sql) => {
    const measured = trackSql(sql);
    pruneAsks(measured.sql, Date.now());
    return measured.cost();
  });
  expect(rowsRead).toBeLessThan(50);
});
