import type { HistoryResponse } from "@kitshn/core/history";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { UsageMeter } from "../src/v3/kernel/usage.ts";
import type { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, op } from "./worker.ts";

/**
 * What a read costs once the tables are as full as they get: a small map in a test has no old Jobs, changes, requests
 * or runs, so a read of a whole table costs nothing there. Each number is a budget, not a measurement.
 */

beforeEach(() => stubAccessCerts());

const [JOBS, CHANGES, ASKS, RUNS] = [10_000, 5_000, 4_000, 2_500];
const APPS = 120;
const MINUTE = 60_000;
/** Its only entries are the oldest ones of each table. */
const QUIET = "quiet";
const SAM = "sam@example.com";

const inKernel = <T>(work: (instance: { readonly usage: UsageMeter }, sql: SqlStorage) => T) =>
  runInDurableObject(kernel(), (instance: ProductionKitshnV3, { storage }) =>
    work(instance as unknown as { usage: UsageMeter }, storage.sql),
  );
const rowsRead = () => inKernel(({ usage }) => usage.peek().total[1]!);
async function reads<T>(work: () => Promise<T>): Promise<{ readonly rows: number; readonly answer: T }> {
  const before = await rowsRead();
  const answer = await work();
  return { rows: (await rowsRead()) - before, answer };
}
async function get<T>(path: string): Promise<T> {
  const response = await dev(path);
  expect(response.status, path).toBe(200);
  return response.json();
}

/** Copies a row of `table` `count` times, each a minute older, with other values in the columns of `change`. */
function copies(sql: SqlStorage, table: string, id: string, count: number, change: Record<string, string>) {
  const names = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table).toArray();
  const columns = names.map(({ name }) => name);
  sql.exec(
    `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < ?)
     INSERT INTO ${table} (${columns.join(",")})
     SELECT ${columns.map((name) => change[name] ?? name).join(",")} FROM ${table}, seq WHERE id = ?`,
    count,
    id,
  );
}

/** A map with a card per app, and tables as full as after some months. */
async function fill(): Promise<{ readonly delivery: string }> {
  const box = await machine("box");
  await inKernel((_, sql) => {
    putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
    for (const id of [QUIET, ...Array.from({ length: APPS }, (_, i) => `app${i}`)])
      putCard(sql, card(id, { roomId: "garden", placeId: box.id }));
    putCard(
      sql,
      card("shop", { roomId: "garden", capabilities: { repo: { repo: "ann/shop", repoId: "501" } } }),
    );
    putMember(sql, { id: "sam", kind: "leaf", verifier: "person", externalId: SAM, body: { name: "Sam" } });
    putWire(sql, {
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
  // A real request and a real run each, and then as many as the time leaves behind.
  const asked = async (name: string, input: object) => {
    const answer = (await op(name, input, SAM)) as { readonly askId?: string };
    expect(answer.askId, JSON.stringify(answer)).toBeTypeOf("string");
    return answer.askId!;
  };
  const rename = await asked("room.rename", { roomId: "garden", name: "Asked" });
  const quiet = await asked("card.set_data", { cardId: QUIET, notes: "Asked" });
  const subscribed = await op("subscriptions.create", {
    on: "github.tagged",
    where: { subject: "shop" },
    runOn: ["box"],
    handler: { kind: "command", run: "make" },
  });
  expect(subscribed.ok, JSON.stringify(subscribed)).toBe(true);
  await inKernel((instance) =>
    (instance as unknown as ProductionKitshnV3).githubWebhook("first", {
      kind: "tagged",
      repoId: "501",
      repo: "ann/shop",
      owner: "ann",
      tag: "v1",
      sha: "a".repeat(40),
    }),
  );
  return inKernel((_, sql) => {
    const old = Date.now() - 60 * 24 * 60 * MINUTE;
    sql.exec(
      `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < ${JOBS})
       INSERT INTO jobs (id, place_id, card_id, kind, caller, state, created_at)
       SELECT 'job' || i, 'box', CASE i WHEN 1 THEN '${QUIET}' ELSE 'app' || (i % ${APPS}) END, 'exec.run', 'owner',
         CASE WHEN i % 40 = 0 THEN 'failed' ELSE 'succeeded' END, ? + i * ${MINUTE} FROM seq`,
      old,
    );
    sql.exec("DELETE FROM changes");
    sql.exec(
      `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < ${CHANGES})
       INSERT INTO changes (at, member, summary, patch)
       SELECT ? + i * ${MINUTE}, 'owner',
         CASE WHEN i % 10 = 0 THEN 'ask.answer ' || ? || '-' || (${CHANGES} - i) || ' once' ELSE 'card.set_capability x workload' END,
         CASE WHEN i % 10 = 0 THEN '[]' ELSE json_array(json_object('table', 'cards',
           'id', CASE i WHEN 1 THEN '${QUIET}' ELSE 'app' || (i % ${APPS}) END, 'before', NULL)) END FROM seq`,
      old,
      rename,
    );
    copies(sql, "asks", rename, ASKS, {
      id: "id || '-' || i",
      args_hash: "args_hash || i",
      // The ones of the last hour are of somebody else, or Sam could make no new one. The limit still reads them.
      caller: "CASE WHEN i < 60 THEN 'owner' ELSE caller END",
      state: "CASE WHEN i % 4 = 0 THEN 'expired' WHEN i % 10 = 1 THEN 'denied' ELSE 'approved' END",
      created_at: `created_at - i * ${MINUTE}`,
    });
    sql.exec("UPDATE asks SET created_at = ? WHERE id = ?", old - MINUTE, quiet);
    const [{ id: delivery }] = sql.exec<{ id: string }>("SELECT id FROM deliveries").toArray() as [
      { id: string },
    ];
    copies(sql, "deliveries", delivery, RUNS, {
      id: "id || '-' || i",
      event_id: "event_id || '-' || i",
      state: "'succeeded'",
      next_at: "NULL",
      created_at: `created_at - i * ${MINUTE}`,
    });
    return { delivery };
  });
}

it("reads little of full tables, and says when older entries can follow", { timeout: 60_000 }, async () => {
  await dev("/api/state");
  const { delivery } = await fill();
  await get("/api/state");

  // The Activity view reads this again with each change, request and Job.
  const newest = await reads(() => get<HistoryResponse>("/api/history?limit=50"));
  expect(newest.answer.items).toHaveLength(50);
  expect(newest.rows).toBeLessThan(1_200);
  // Three of ten old requests are open, denied or expired: more than a page counts.
  expect(newest.answer.counts).toMatchObject({ failed: 99, moreFailed: true });

  // One card whose only entries are the oldest: a page ends early, and never says that there is nothing more.
  const found: string[] = [];
  const pages: number[] = [];
  let next: string | null = "";
  while (next !== null) {
    const before: string = next === "" ? "" : `&before=${encodeURIComponent(next)}`;
    const page = await reads(() => get<HistoryResponse>(`/api/history?limit=50&cardId=${QUIET}${before}`));
    if (next === "") expect(page.answer).toMatchObject({ items: [], next: expect.any(String) });
    found.push(...page.answer.items.map(({ key }) => key));
    pages.push(page.rows);
    next = page.answer.next;
  }
  expect(found.map((key) => key.split(":")[0])).toEqual(["job", "change", "ask"]);
  expect(found[0]).toBe("job:job1");
  expect(pages[0]).toBeLessThan(4_000);
  // Whether Undo is possible needs the later changes, once a person looked back as far as an old one.
  expect(Math.max(...pages)).toBeLessThan(2_000 + CHANGES);

  // The changes of one card, in the same way.
  type Changes = { readonly changes: readonly { readonly id: string }[]; readonly next: string | null };
  const changes: number[] = [];
  const ids: string[] = [];
  for (let before: string | null = ""; before !== null;) {
    const page: { rows: number; answer: Changes } = await reads(() =>
      get<Changes>(`/api/changes?cardId=${QUIET}${before === "" ? "" : `&before=${before}`}`),
    );
    changes.push(page.rows);
    ids.push(...page.answer.changes.map(({ id }) => id));
    before = page.answer.next;
  }
  expect(ids).toHaveLength(1);
  expect(changes).toHaveLength(CHANGES / 1_000);
  expect(Math.max(...changes)).toBeLessThan(1_500);

  const jobs = await reads(() => get<{ jobs: { cardId: string }[] }>("/api/jobs?cardId=app3"));
  expect(jobs.answer.jobs).toHaveLength(50);
  expect(new Set(jobs.answer.jobs.map(({ cardId }) => cardId))).toEqual(new Set(["app3"]));
  expect(jobs.rows).toBeLessThan(400);

  const list = async (input: object) => {
    const { rows, answer } = await reads(() => op("deliveries.list", input));
    const runs = answer.data?.["deliveries"] as readonly { readonly id: string }[];
    return { rows, ids: runs.map(({ id }) => id) };
  };
  const runs = await list({});
  expect(runs.ids).toEqual([delivery, ...Array.from({ length: 49 }, (_, i) => `${delivery}-${i + 1}`)]);
  expect(runs.rows).toBeLessThan(200);
  expect((await list({ state: "succeeded", limit: 5 })).rows).toBeLessThan(200);
  // No machine was online for the first run, so it is the only one that failed. Nothing is open.
  expect((await list({ state: "failed" })).ids).toEqual([delivery]);
  const open = await list({ state: "pending" });
  expect(open.ids).toEqual([]);
  expect(open.rows).toBeLessThan(200);

  // The map leaves the changes out. Whoever asks for the whole diagnosis gets the changes of the card, however old.
  const [map, whole] = [
    await reads(() => op("diagnostics.read", { cardId: QUIET, changes: false })),
    await reads(() => op("diagnostics.read", { cardId: QUIET })),
  ];
  expect([map, whole].map(({ answer }) => (answer.data!["changes"] as unknown[]).length)).toEqual([0, 1]);
  expect(map.rows).toBeLessThan(500);
  expect(whole.rows).toBeLessThan(CHANGES + 1_000);

  // A call that asks looks for its approval among those of the same call, and reads what everybody asked in the last hour.
  const asks = await reads(() => op("room.rename", { roomId: "garden", name: "Another" }, SAM));
  expect(asks.answer).toHaveProperty("askId");
  expect(asks.rows).toBeLessThan(300);
});
