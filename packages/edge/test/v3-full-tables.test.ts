import type { HistoryResponse } from "@kitshn/core/history";
import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { storageKey } from "../src/v3/db/cost.ts";
import { putCard, putMember, putPluginKv, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { HISTORY_LOOKS } from "../src/v3/kernel/history.ts";
import type { UsageMeter } from "../src/v3/kernel/usage.ts";
import type { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { dev, kernel, op } from "./worker.ts";

/**
 * What a read costs once the tables are as full as they get: a small map in a test has no old Jobs, changes, requests
 * or runs, so a read of a whole table costs nothing there. Each number is a budget, not a measurement.
 */

beforeEach(async () => {
  await reset();
  stubAccessCerts();
});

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

/** A map with a card per app, tables as full as after some months, and what `before` read while they were empty. */
async function fill<T>(before?: (box: Awaited<ReturnType<typeof machine>>) => Promise<T>) {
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
  // Those of an older kitshn stay for their 90 days beside the new ones.
  const [rename, quiet] = ["older-rename", "older-quiet"];
  await inKernel((_, sql) => {
    for (const [id, shape, target] of [
      [rename, "room.rename", "room:garden"],
      [quiet, "card.set_data", `card:${QUIET}`],
    ])
      sql.exec(
        `INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
         VALUES(?,'sam',?,?,?,'hash','owner','expired',?,?)`,
        id,
        shape,
        target,
        JSON.stringify({
          op: shape,
          text: "Asked",
          requirements: [
            {
              targetKind: target!.split(":")[0],
              targetId: target!.split(":")[1],
              level: "control",
              op: shape,
            },
          ],
          pending: [],
          usedAt: null,
          intent: null,
          requestedDuration: "once",
          answer: null,
        }),
        Date.now(),
        Date.now(),
      );
  });
  const newer = await asked("room.rename", { roomId: "garden", name: "Asked again" });
  expect(await op("ask.cancel", { askId: newer }, SAM)).toMatchObject({ ok: true });
  await inKernel((_, sql) => {
    sql.exec("UPDATE request_parents SET closed_at = closed_at - ?", 10 * 24 * 60 * MINUTE);
    sql.exec("DELETE FROM meta WHERE key = 'history_retention_due'");
  });
  await runAlarm(kernel());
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
  const empty = await before?.(box);
  const delivery = await inKernel((_, sql) => {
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
    for (const [table, times] of [
      ["past_requests", ["expires_at", "closed_at"]],
      ["request_history", ["expires_at"]],
    ] as const) {
      copies(sql, table, newer, ASKS, {
        id: "id || '-' || i",
        ...Object.fromEntries(times.map((time) => [time, `${time} - i * ${MINUTE}`])),
      });
      expect(sql.exec(`SELECT count(*) AS n FROM ${table}`).one()["n"]).toBeGreaterThan(ASKS);
    }
    // The oldest one is about the quiet card.
    const oldest = `${newer}-${ASKS}`;
    sql.exec(
      `UPDATE past_requests SET page = json_set(page, '$.target', 'card:${QUIET}') WHERE id = ?`,
      oldest,
    );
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
    // Subscriptions, versions of a Site and deleted Sites, which no action below is about.
    copies(
      sql,
      "event_subscriptions",
      sql.exec<{ id: string }>("SELECT id FROM event_subscriptions").one().id,
      APPS,
      {
        id: "id || '-' || i",
      },
    );
    sql.exec(
      `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < ${APPS})
       INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, current, plan)
       SELECT 'r' || i, 'app' || (i % ${APPS}), 'owner', 'call' || i, '{}', 'confirmed', 0, '{}' FROM seq`,
    );
    const due = Date.now() + 7 * 24 * 60 * MINUTE;
    for (let i = 0; i < APPS; i++) {
      const gone = JSON.stringify({ deletedAt: Date.now(), hadLive: true });
      putPluginKv(sql, "deleted-sites", `gone${i}`, new TextEncoder().encode(gone).buffer);
      sql.exec(
        "INSERT INTO public_pages (host, card, stamp, id, until_ms, state, due, prior) VALUES (?, ?, 's', ?, ?, 'live', ?, ?)",
        `app${i}.example.com`,
        `app${i}`,
        `page${i}`,
        due,
        due,
        JSON.stringify([`app${i}`]),
      );
    }
    return delivery;
  });
  return { delivery, box, empty };
}

/** The rows that each statement reads while `work` runs. */
async function statements(work: () => Promise<unknown>): Promise<Map<string, number>> {
  const ran: { readonly text: string; readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] =
    [];
  const raw = await inKernel((_, sql) => storageKey(sql));
  const exec = raw.exec.bind(raw);
  raw.exec = (text, ...values) => {
    const cursor = exec(text, ...values);
    ran.push({ text, cursor });
    return cursor as never;
  };
  try {
    await work();
  } finally {
    Reflect.deleteProperty(raw, "exec");
  }
  const rows = new Map<string, number>();
  for (const { text, cursor } of ran) {
    const key = text.replaceAll(/\s+/g, " ").trim();
    rows.set(key, (rows.get(key) ?? 0) + cursor.rowsRead);
  }
  return rows;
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
  expect(found.map((key) => key.split(":")[0])).toEqual(["ask", "job", "change", "ask"]);
  expect(found[0]).toMatch(new RegExp(`-${ASKS}$`));
  expect(found[1]).toBe("job:job1");
  // For each request that a page looks at: its row in the list and its page. A page looks at so many, however many there are.
  const requests = 2 * HISTORY_LOOKS;
  expect(pages[0]).toBeLessThan(4_000 + requests);
  // Whether Undo is possible needs the later changes, once a person looked back as far as an old one.
  expect(Math.max(...pages)).toBeLessThan(2_000 + CHANGES + requests);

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

/** What reads more as the tables fill, by the start of the statement, with the reason. This list only gets shorter. */
const GROWS: Readonly<Record<string, string>> = {
  "SELECT host,state,card FROM public_pages": "the map shows the address of each page, as it shows each card",
};

it("reads no more rows for what happens all day once the tables are full", { timeout: 60_000 }, async () => {
  type Box = Awaited<ReturnType<typeof machine>>;
  let pushes = 0;
  const work = (box: Box) => ({
    map: () => get("/api/state"),
    alarm: () => runAlarm(kernel()),
    claim: () => box.op("deliveries.claim", { pinnedRecipes: true }),
    push: () =>
      inKernel((instance) =>
        (instance as unknown as ProductionKitshnV3).githubWebhook(`push${++pushes}`, {
          kind: "tagged",
          repoId: "501",
          repo: "ann/shop",
          owner: "ann",
          tag: `v2.${pushes}`,
          sha: "b".repeat(40),
        }),
      ),
  });
  const measure = async (box: Box) => {
    const found: [string, Map<string, number>][] = [];
    for (const [name, run] of Object.entries(work(box))) {
      // The first one fills what kitshn keeps in memory.
      await run();
      found.push([name, await statements(run)]);
    }
    return new Map(found);
  };
  await dev("/api/state");
  const { box, empty } = await fill(measure);
  const grown = new Set<string>();
  for (const [name, full] of await measure(box))
    for (const [text, rows] of full) {
      const before = empty!.get(name)!.get(text) ?? 0;
      if (rows - before > 20)
        grown.add(
          Object.keys(GROWS).find((start) => text.startsWith(start)) ??
            `${name}: ${before} to ${rows} rows: ${text}`,
        );
    }
  expect(grown).toEqual(new Set(Object.keys(GROWS)));
});
