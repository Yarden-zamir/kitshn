import { copiedRows } from "./copy.ts";
import { runInDurableObject } from "cloudflare:test";
import { uploadsPrefix, type SiteRow } from "@kitshn/core/active-site";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteDO } from "../src/v3/site/do.ts";
import { MAX_CARRIED, type ClosePlan, type GoBackReply, type GoBackStep } from "../src/v3/site/go-back.ts";
import { recordSubmission, recordUploadEvent } from "../src/v3/site/submissions.ts";
import { faults, remember, restartSite, restores, usePointInTime } from "./point-in-time.ts";
import { SiteGoBacks } from "../src/v3/kernel/site-go-back.ts";
import { ADMISSION_MS } from "../src/v3/shared/site-closed.ts";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { HOST_TTL_MS } from "../src/v3/public-page.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { dev, kernel, made, op, person, upstream, v3Env, wire } from "./worker.ts";

const { retryMs } = SiteGoBacks;
beforeEach(() => {
  stubAccessCerts();
  usePointInTime();
  // Only one test is about the last calls that the kernel let in.
  SiteGoBacks.admissionMs = 0;
  SiteGoBacks.retryMs = retryMs;
});
afterEach(() => vi.restoreAllMocks());

const object = (cardId: string) => v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
const step = async (cardId: string, input: GoBackStep) =>
  (await object(cardId).goBack(input)) as unknown as GoBackReply;
const settle = (seq: number, plan: ClosePlan, siteId: string): GoBackStep => ({
  step: "settle",
  seq,
  siteId,
  carry: plan.carry,
  undo: plan.undo,
  shapes: {},
  indexes: [],
  crons: [],
});
const sqlOf = <T>(cardId: string, body: (sql: SqlStorage) => T) =>
  runInDurableObject(object(cardId), (_: SiteDO, state) => body(state.storage.sql));
/** The generated RPC type of the real one is too deep for the compiler. */
type Writer = {
  write(input: Parameters<SiteDO["write"]>[0]): Promise<{ readonly kind: string; readonly ok: boolean }>;
};
type Reader = {
  read(scope: string, key: string): Promise<{ readonly value: unknown; readonly version: number } | null>;
};
const set = async (cardId: string, value: string, ifMatch: number | null = null) =>
  await (object(cardId) as unknown as Writer).write({
    scope: "shared",
    key: "note",
    change: { kind: "put", value },
    ifMatch: ifMatch === null ? null : { kind: "version", version: ifMatch },
    by: null,
  });
const note = async (cardId: string) =>
  (await (object(cardId) as unknown as Reader).read("shared", "note"))?.value;
async function closed(cardId: string, seq: number, time: number): Promise<ClosePlan> {
  const reply = await step(cardId, { step: "close", seq, to: { time } });
  if (reply.step !== "closed") throw new Error(JSON.stringify(reply));
  return reply.plan;
}
/** The restore ends the object, so the caller sees an error and asks again. */
async function restored(cardId: string, seq: number, bookmark: string) {
  const input = { step: "restore", seq, bookmark } as const;
  await expect(step(cardId, input)).rejects.toThrow();
  return step(cardId, input);
}

/** The whole Undo of the change that left `plan`. */
async function undone(cardId: string, seq: number, { undo, out }: ClosePlan) {
  const back = await step(cardId, { step: "close", seq, to: { bookmark: undo, out } });
  if (back.step !== "closed") throw new Error(JSON.stringify(back));
  expect(await restored(cardId, seq, undo)).toEqual({ step: "restored" });
  await step(cardId, settle(seq, back.plan, cardId));
}

describe("the steps of the site object", () => {
  it("brings the old data back, and the way back brings the later data", async () => {
    const id = "steps-plain";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await expect(note(id)).rejects.toThrow("kitshn-site-closed");
    await expect(set(id, "lost")).rejects.toThrow("kitshn-site-closed");
    const hooks = object(id) as unknown as Pick<SiteDO, "delivery" | "deliveries">;
    await expect((async () => await hooks.delivery("call"))()).rejects.toThrow("kitshn-site-closed");
    await expect((async () => await hooks.deliveries({ limit: 1 }))()).rejects.toThrow("kitshn-site-closed");
    expect(await restored(id, 1, plan.target)).toEqual({ step: "restored" });
    expect(await step(id, settle(1, plan, id))).toMatchObject({ step: "settled", left: 0 });
    expect(await note(id)).toBe("then");

    await undone(id, 2, plan);
    expect(await note(id)).toBe("now");
  });

  /** Every step sent twice, with a restart of the app between each two: the same answer, and the change happens once. */
  it("answers a step that comes again after a lost reply or a restart", async () => {
    const id = "steps-again";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await restartSite(id);
    await expect(note(id)).rejects.toThrow("kitshn-site-closed");
    expect(await closed(id, 1, then)).toEqual(plan);
    await restored(id, 1, plan.target);
    await restartSite(id);
    expect(await step(id, { step: "restore", seq: 1, bookmark: plan.target })).toEqual({ step: "restored" });
    expect(restores).toEqual([plan.target]);
    const first = await step(id, settle(1, plan, id));
    await set(id, "after");
    await restartSite(id);
    expect(await step(id, settle(1, plan, id))).toEqual(first);
    expect(await note(id)).toBe("after");
    // Late steps of a finished change must not close or replace an app that people use again.
    expect(await step(id, { step: "restore", seq: 1, bookmark: plan.target })).toMatchObject({
      step: "problem",
    });
    expect(await step(id, { step: "close", seq: 1, to: { time: then } })).toMatchObject({ step: "problem" });
    expect(await note(id)).toBe("after");
    expect(restores).toHaveLength(1);
  });

  it("restarts again when the first restart did not bring the data back", async () => {
    const id = "steps-ignored";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    faults.ignoreRestore = 1;
    const input = { step: "restore", seq: 1, bookmark: plan.target } as const;
    await expect(step(id, input)).rejects.toThrow();
    await expect(step(id, input)).rejects.toThrow();
    expect(await step(id, input)).toEqual({ step: "restored" });
  });

  it("opens with the data of now when Cloudflare refuses, and no restore waits for a later restart", async () => {
    const id = "steps-refused";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    faults.refuseRestore = 5;
    const input = { step: "restore", seq: 1, bookmark: plan.target } as const;
    for (let i = 0; i < 5; i++) await expect(step(id, input)).rejects.toThrow();
    expect(await step(id, input)).toMatchObject({ step: "problem" });
    expect(await step(id, { step: "reopen", seq: 1, armed: true, settled: true })).toEqual({
      step: "reopened",
    });
    expect(await note(id)).toBe("now");
    await restartSite(id);
    expect(await note(id)).toBe("now");
    expect(await step(id, input)).toMatchObject({ step: "problem" });
    expect(restores).toEqual([]);
  });

  it("tells a kernel that gave up when the restore happened after all", async () => {
    const id = "steps-late";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await expect(step(id, { step: "restore", seq: 1, bookmark: plan.target })).rejects.toThrow();
    expect(await step(id, { step: "reopen", seq: 1, armed: true, settled: true })).toEqual({
      step: "restored",
    });
  });

  it("restarts also when the database does not confirm its writes, so no restore stays armed", async () => {
    const id = "steps-armed";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    faults.refuseRestore = 4;
    const input = { step: "restore", seq: 1, bookmark: plan.target } as const;
    for (let i = 0; i < 4; i++) await expect(step(id, input)).rejects.toThrow();
    await runInDurableObject(object(id), async (_: SiteDO, state) => {
      vi.spyOn(state.storage, "sync").mockRejectedValueOnce(new Error("no answer from the disk"));
    });
    await expect(step(id, input)).rejects.toThrow();
    // It did happen, so the app says so, and what people write from here on stays.
    expect(await step(id, input)).toEqual({ step: "restored" });
    await step(id, settle(1, plan, id));
    await set(id, "later");
    await restartSite(id);
    expect(await note(id)).toBe("later");
  });

  it("calls only a refused time a refused time, and tries everything else again", async () => {
    const id = "steps-close-fails";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    faults.failCurrent = 1;
    await expect(step(id, { step: "close", seq: 1, to: { time: then } })).rejects.toThrow("internal error");
    expect(await note(id)).toBe("now");
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    // An Undo knows its bookmark, whatever the history says about the order.
    const to = { bookmark: "9".repeat(40), out: plan.out };
    expect((await step(id, { step: "close", seq: 2, to })).step).toBe("closed");
  });

  const later = Date.now() + 3_600_000;
  /** Hook calls that wait, as if their target was away. */
  const queue = (cardId: string, ...ids: string[]) =>
    sqlOf(cardId, (sql) => {
      for (const id of ids)
        sql.exec(
          `INSERT INTO hook_deliveries (id, site_id, hook, status, attempts, max_attempts, next_retry_at, payload_json, created_at, updated_at)
           VALUES (?, ?, 'mail', 'queued', 0, 3, ?, '{}', 1, 1)`,
          id,
          cardId,
          later,
        );
    });
  const deliver = (cardId: string, id: string) =>
    sqlOf(
      cardId,
      (sql) =>
        void sql.exec(
          "UPDATE hook_deliveries SET status = 'delivered', attempts = 1, last_status = 204, next_retry_at = NULL, updated_at = 7 WHERE id = ?",
          id,
        ),
    );
  const rows = (cardId: string, ...ids: string[]) =>
    sqlOf(cardId, (sql) => {
      for (const id of ids)
        recordSubmission(sql, cardId, { collection: "tasks", id, createdAt: 1 } as SiteRow, null);
      sql.exec("UPDATE site_outbox SET due = ?", later);
    });
  const publish = (cardId: string) =>
    sqlOf(
      cardId,
      (sql) =>
        void sql.exec("DELETE FROM site_outbox WHERE position = (SELECT MIN(position) FROM site_outbox)"),
    );
  const log = (cardId: string) =>
    sqlOf(cardId, (sql) =>
      Object.fromEntries(
        sql
          .exec<{ id: string; status: string; last_error: string | null }>(
            "SELECT id, status, last_error FROM hook_deliveries ORDER BY id",
          )
          .toArray()
          .map((row) => [row.id, row.last_error ? `${row.status}: ${row.last_error}` : row.status]),
      ),
    );
  const events = (cardId: string) =>
    sqlOf(cardId, (sql) =>
      sql
        .exec<{ event: string }>("SELECT event FROM site_outbox ORDER BY position")
        .toArray()
        .map(({ event }) => {
          const { rowId, upload } = JSON.parse(event) as { rowId?: string; upload?: { uploadId: string } };
          return rowId ?? upload?.uploadId;
        }),
    );
  const MAYBE = "failed: The app went back to an earlier time. This call may have gone out before.";

  it("lists calls of one moment in the order they were made, also after going back and after Undo", async () => {
    const id = "steps-log-order";
    // A stub from before a restart stays broken, so each look takes a new one.
    const listed = async () =>
      (await (object(id) as unknown as Pick<SiteDO, "deliveries">).deliveries({ limit: 10 })).map(
        (call) => call.id,
      );
    await queue(id, "z-first", "m-second");
    const then = await remember(id);
    await queue(id, "a-third");
    expect(await listed()).toEqual(["a-third", "m-second", "z-first"]);
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    await queue(id, "b-between");
    expect(await listed()).toEqual(["b-between", "m-second", "z-first"]);
    await undone(id, 2, plan);
    await queue(id, "c-fourth");
    expect(await listed()).toEqual(["c-fourth", "a-third", "m-second", "z-first"]);
  });

  it("lets go on what waited then and still waits, and Undo continues the queue without what went out since", async () => {
    const id = "steps-queue";
    await queue(id, "a-sent", "b-pruned", "c-waits", "d-waits");
    await rows(id, "r1", "r2", "r3");
    const then = await remember(id);
    await deliver(id, "a-sent");
    await sqlOf(id, (sql) => void sql.exec("DELETE FROM hook_deliveries WHERE id = 'b-pruned'"));
    await queue(id, "e-new");
    await publish(id);
    await rows(id, "r4");
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    expect(await step(id, settle(1, plan, id))).toMatchObject({ step: "settled", left: 1 });
    expect(await log(id)).toEqual({
      "a-sent": "delivered",
      "b-pruned": MAYBE,
      "c-waits": "queued",
      "d-waits": "queued",
    });
    expect(
      await sqlOf(id, (sql) =>
        sql.exec("SELECT attempts, last_status, updated_at FROM hook_deliveries WHERE id = 'a-sent'").one(),
      ),
    ).toEqual({ attempts: 1, last_status: 204, updated_at: 7 });
    expect(await events(id)).toEqual(["r2", "r3"]);

    // The data in between finishes a part of what it took over, and gets work of its own.
    await deliver(id, "c-waits");
    await publish(id);
    await queue(id, "f-between");
    await rows(id, "r5");
    await undone(id, 2, plan);
    expect(await log(id)).toEqual({
      "a-sent": "delivered",
      "c-waits": "delivered",
      "d-waits": "queued",
      "e-new": "queued",
    });
    expect(await events(id)).toEqual(["r3", "r4"]);
  });

  it("treats a finished upload in the queue as a new row", async () => {
    const id = "steps-uploads";
    const uploads = (...names: string[]) =>
      sqlOf(id, (sql) => {
        for (const name of names)
          recordUploadEvent(sql, {
            id: name,
            r2Key: `files/${id}/_uploads/${name}/a.pdf`,
            filename: "a.pdf",
            contentType: "application/pdf",
            sizeBytes: 1,
            createdBy: null,
            createdAt: 1,
          });
        sql.exec("UPDATE site_outbox SET due = ?", later);
      });
    await uploads("sent", "waits");
    const then = await remember(id);
    await publish(id);
    await uploads("new");
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    expect(await events(id)).toEqual(["waits"]);
    await undone(id, 2, plan);
    expect(await events(id)).toEqual(["waits", "new"]);
  });

  it("sends nothing again that was on its way when the app closed, also after an Undo", async () => {
    const id = "steps-out";
    await queue(id, "hangs", "stays");
    await rows(id, "r1", "r2");
    const then = await remember(id);
    await runInDurableObject(object(id), (instance: SiteDO) => {
      Object.assign(instance, { inflight: new Set(["hangs"]), publishing: true });
    });
    const plan = await closed(id, 1, then);
    // Both arrive now. The way back is from a moment before, so it still holds them as waiting.
    await deliver(id, "hangs");
    await publish(id);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    expect(await log(id)).toEqual({ hangs: MAYBE, stays: "queued" });
    expect(await events(id)).toEqual(["r2"]);
    await undone(id, 2, plan);
    expect(await log(id)).toEqual({ hangs: MAYBE, stays: "queued" });
    expect(await events(id)).toEqual(["r2"]);
  }, 20_000);

  it.each([true, false])(
    "leaves out of an Undo what was on its way when the old data, which has it: %s, never opened",
    async (known) => {
      const id = `steps-unsettled-${known}`;
      const before = await remember(id);
      await queue(id, "hangs", "stays");
      await rows(id, "r1", "r2");
      const then = known ? await remember(id) : before;
      const [first] = await sqlOf(id, (sql) =>
        sql
          .exec<{ position: number; event: string }>("SELECT * FROM site_outbox ORDER BY position")
          .toArray(),
      );
      const plan = await closed(id, 1, then);
      await restored(id, 1, plan.target);
      const { id: event } = JSON.parse(first!.event) as { id: string };
      const out = { calls: ["hangs"], events: [{ position: first!.position, id: event }] };
      await undone(id, 2, { ...plan, out });
      expect(await log(id)).toEqual({ hangs: MAYBE, stays: "queued" });
      expect(await events(id)).toEqual(["r2"]);
    },
  );

  /** The answers of the kernel, each given when the test says so. */
  async function asks(cardId: string, answers: Record<string, unknown>) {
    const asked: string[] = [];
    const open: Record<string, () => void> = {};
    await runInDurableObject(object(cardId), (instance: SiteDO) => {
      Object.assign(instance, {
        resolver: () =>
          Object.fromEntries(
            Object.entries(answers).map(([name, answer]) => [
              name,
              async () => {
                asked.push(name);
                await new Promise<void>((resolve) => (open[name] = resolve));
                return answer;
              },
            ]),
          ),
      });
    });
    return { asked, open };
  }
  const due = (cardId: string) =>
    sqlOf(cardId, (sql) => {
      sql.exec("UPDATE hook_deliveries SET next_retry_at = 1");
      sql.exec("UPDATE site_outbox SET due = 1");
      sql.exec("INSERT INTO cron_state VALUES ('daily', ?, '0 0 * * *', NULL, 1)", cardId);
    });

  it("starts nothing and waits for nothing more once it closes", async () => {
    const id = "steps-closing";
    const seen = upstream(() => new Response("ok"));
    const then = await remember(id);
    await queue(id, "call");
    await rows(id, "r1", "r2");
    await due(id);
    const dispatch = { url: "https://hooks.example.org/in", headers: {} };
    const { asked, open } = await asks(id, {
      siteMayAct: true,
      resolveHook: { ok: true, dispatch, targetCard: null, targetPlace: null, turnstileSecret: null },
      resolveCron: { schedule: "0 0 * * *", hook: "mail", delivery: "sync", body: "{}", maxAttempts: 1 },
      publishSiteSubmission: "ack",
    });
    const alarm = runInDurableObject(object(id), (instance: SiteDO) => instance.alarm());
    await vi.waitFor(() => expect(asked).toEqual(["siteMayAct"]));
    await runInDurableObject(object(id), () => open["siteMayAct"]!());
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    const closing = closed(id, 1, then);
    let over = false;
    void closing.then(() => (over = true));
    await runInDurableObject(object(id), () => {
      open["resolveHook"]!();
      open["publishSiteSubmission"]!();
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // A schedule has no row that waits, so only closing itself can wait for its call.
    expect(over).toBe(false);
    await runInDurableObject(object(id), () => open["resolveCron"]!());
    const plan = await closing;
    await alarm;
    expect([seen, asked.length]).toEqual([[], 4]);
    expect(plan).toMatchObject({ out: { calls: [], events: [] }, carry: { waits: { calls: ["call"] } } });
    // The first event arrived. The second one still waits.
    expect(plan.carry.waits.events).toHaveLength(1);
    expect(await log(id)).toEqual({ call: "queued" });
  });

  it("writes nothing for work that is due before kitshn knows the data", async () => {
    const id = "steps-unknown";
    await queue(id, "call");
    await rows(id, "r1");
    await due(id);
    const all = () =>
      sqlOf(id, (sql) =>
        ["hook_deliveries", "site_outbox", "cron_state"].map((name) =>
          sql.exec(`SELECT * FROM ${name}`).toArray(),
        ),
      );
    const before = await all();
    // The call is from 1970, so it is older than any wait that a hook may have.
    const { asked, open } = await asks(id, { siteMayAct: false });
    const alarm = runInDurableObject(object(id), async (instance: SiteDO, state) => {
      await state.storage.deleteAlarm();
      await instance.alarm();
      return state.storage.getAlarm();
    });
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await runInDurableObject(object(id), () => open["siteMayAct"]!());
    expect((await alarm)! - Date.now()).toBeGreaterThan(50_000);
    expect(await all()).toEqual(before);
    expect(asked).toEqual(["siteMayAct"]);
  });

  it("keeps a schedule that arrives while it is closed when it cannot go back", async () => {
    const id = "steps-schedule";
    await set(id, "then");
    const then = await remember(id);
    await closed(id, 1, then);
    const crons = object(id) as unknown as Pick<SiteDO, "crons" | "syncCrons">;
    await crons.syncCrons(id, [{ name: "daily", schedule: "0 0 * * *" }]);
    await step(id, { step: "reopen", seq: 1, armed: false, settled: true });
    expect(await crons.crons()).toMatchObject([{ name: "daily", nextRunAt: expect.any(Number) }]);
    expect(await runInDurableObject(object(id), (_, state) => state.storage.getAlarm())).toEqual(
      expect.any(Number),
    );
  });

  it("keeps data closed that did not settle, and takes no late step of an Undo that failed", async () => {
    const id = "steps-stay";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    const undo = { step: "close", seq: 2, to: { bookmark: plan.undo, out: plan.out } } as const;
    expect((await step(id, undo)).step).toBe("closed");
    const stay = { step: "reopen", seq: 2, armed: true, settled: false } as const;
    expect(await step(id, stay)).toEqual({ step: "reopened" });
    await expect(note(id)).rejects.toThrow("kitshn-site-closed");
    const late = { step: "restore", seq: 2, bookmark: plan.undo } as const;
    expect(await step(id, late)).toMatchObject({ step: "problem" });
    expect(await step(id, settle(2, plan, id))).toMatchObject({ step: "settled" });
    for (const each of [undo, late, stay]) expect(await step(id, each)).toMatchObject({ step: "problem" });
    expect(await note(id)).toBe("then");
  });
});

// ── The whole way: operation, kernel, app ────────────────────────────────────

type Last = {
  change: number;
  state: string;
  problem: string | null;
  left: number;
  endedAt: number | null;
  undo: { at: number; until: number } | null;
  missing: { names: string[]; count: number } | null;
};
const time = async (cardId: string) =>
  (await op("site.time", { cardId })).data as { unable: string | null; last: Last | null };
const goBack = (cardId: string, to: number, who: string | null = null) =>
  op("passkey/site.go_back", { cardId, to: new Date(to).toISOString() }, who);
const undo = async (cardId: string) =>
  op("passkey/site.undo_go_back", { cardId, change: (await time(cardId)).last?.change ?? 0 });
async function ended(cardId: string, state: string): Promise<Last> {
  await vi.waitFor(async () => expect((await time(cardId)).last?.state).toBe(state), {
    timeout: 15_000,
    interval: 50,
  });
  return (await time(cardId)).last!;
}

/** The operations of the newest entries in History, newest first. */
const history = (count: number) =>
  runInDurableObject(kernel(), (_, state) =>
    state.storage.sql
      .exec<{ summary: string; places: string }>(
        "SELECT summary, places FROM changes ORDER BY id DESC LIMIT ?",
        count,
      )
      .toArray()
      .map(({ summary, places }) => {
        const [op, cardId] = summary.split(" ");
        // Whoever controls the app reads it (`history/who`).
        expect(places).toContain(`card:${cardId}`);
        return op;
      }),
  );
/** Lets a test act before or instead of a step of the app. */
function onStep(act: (this: SiteDO, input: GoBackStep) => Promise<void>) {
  const take = SiteDO.prototype.goBack;
  vi.spyOn(SiteDO.prototype, "goBack").mockImplementation(async function (this: SiteDO, input) {
    await act.call(this, input);
    return take.call(this, input);
  });
}
/** A hook `mail` that queues, to a target outside. */
async function mailHook() {
  const store = await made(
    "card.create",
    { name: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: { values_meta: {} } },
    "cardId",
  );
  await op("secrets.set", {
    cardId: store,
    key: "URL",
    value: "https://hooks.example.org/in",
    preview: false,
  });
  const external = { kind: "external", urlStore: { storeId: store, key: "URL" } };
  return { external, mail: { target: external, delivery: "queue" } };
}
const mail = (cardId: string, body = "{}") =>
  runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
    const queued = await instance.enqueue({
      siteId: cardId,
      hook: "mail",
      hop: 1,
      maxAttempts: 3,
      targetCard: null,
      targetPlace: null,
      body,
      envelope: "kitshn",
      createdBy: null,
    });
    await state.storage.setAlarm(Date.now() + 3_600_000);
    return (queued as { id: string }).id;
  });

async function app(name: string, active: object) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    {
      name: "site",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: host } },
    },
    "cardId",
  );
  await made("site.configure", { cardId, active }, "changeId");
  const email = `ana-${name}@example.com`;
  const ana = await person(email);
  const wireId = await wire(cardId, ana, "use");
  return { host, cardId, email, ana, wireId };
}

async function visit(
  host: string,
  path: string,
  email: string,
  method = "GET",
  body?: unknown,
  extra: Record<string, string> = {},
  bytes?: Uint8Array | ReadableStream<Uint8Array>,
) {
  const aud = `aud-${host}`;
  await runInDurableObject(kernel(), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  return worker.fetch(
    new Request(`https://${host}/_kitshn/${path}`, {
      method,
      headers: {
        cookie: `__Host-kitshn-login-token=${await accessToken(aud, { email })}`,
        ...(method === "GET"
          ? {}
          : { origin: `https://${host}`, "x-kitshn-requested": "1", "content-type": "application/json" }),
        ...extra,
      },
      ...(bytes ? { body: bytes } : body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    v3Env,
  );
}
const titles = async (host: string, email: string) =>
  ((await (await visit(host, "data/tasks", email)).json()) as { rows: { data: { title: string } }[] }).rows
    .map((row) => row.data.title)
    .sort();

describe("an app goes back in time", () => {
  it("shows the rows from before a wrong bulk delete, and Undo shows the state after it", async () => {
    const { host, cardId, email } = await app("back-bulk", { collections: { tasks: {} } });
    for (const id of ["a", "b", "c"])
      expect((await visit(host, `data/tasks?id=${id}`, email, "POST", { title: id })).status).toBe(201);
    const before = await remember(cardId);
    for (const id of ["a", "b", "c"])
      expect((await visit(host, `data/tasks/${id}`, email, "DELETE")).status).toBe(204);
    await visit(host, "data/tasks?id=d", email, "POST", { title: "d" });

    expect(await goBack(cardId, before)).toMatchObject({ ok: true, data: { change: expect.any(Number) } });
    // History says who asked. It has no result before there is one.
    expect(await history(1)).toEqual(["site.go_back"]);
    const shut = await visit(host, "data/tasks", email);
    expect([shut.status, shut.headers.get("retry-after")]).toEqual([503, "5"]);
    expect(await ended(cardId, "open")).toMatchObject({ problem: null, undo: { at: expect.any(Number) } });
    expect(await titles(host, email)).toEqual(["a", "b", "c"]);

    expect(await history(2)).toEqual(["site.went_back", "site.go_back"]);

    expect((await undo(cardId)).ok).toBe(true);
    expect(await ended(cardId, "undone")).toMatchObject({ undo: null });
    expect(await history(2)).toEqual(["site.undid_go_back", "site.undo_go_back"]);
    expect(await titles(host, email)).toEqual(["d"]);
    // There is one way back, and it is used.
    expect(await undo(cardId)).toMatchObject({ ok: false, error: { code: "invalid" } });
    // The way back names a moment of this one database, so an export of kitshn leaves it out.
    const exported = await runInDurableObject(
      kernel(),
      (_, state) => copiedRows(state.storage.sql).plugin_kv,
    );
    expect(exported.map((row) => row["plugin_kind"])).not.toContain("site-go-back");
  });

  it("starts nothing when the change cannot be written down", async () => {
    const { host, cardId, email } = await app("back-uncommitted", { kv: true });
    await visit(host, "kv/note", email, "PUT", "then");
    const before = await remember(cardId);
    const broken = (sql: string) =>
      runInDurableObject(kernel(), (_, state) => void state.storage.sql.exec(sql));
    await broken(
      "CREATE TRIGGER full BEFORE INSERT ON changes WHEN NEW.summary GLOB 'site.go_back*' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    try {
      expect((await goBack(cardId, before)).ok).toBe(false);
      expect((await time(cardId)).last).toBeNull();
      expect((await visit(host, "kv/note", email)).status).toBe(200);
    } finally {
      await broken("DROP TRIGGER full");
    }
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
  });

  /**
   * Cloudflare runs an interrupted alarm again, and the old database brings its own. Its question leaves before the app
   * settles here, and the kernel gets it after the app opened: the worst order. The call is from 1970, so it is also
   * older than any wait that a hook may have.
   */
  it("sends nothing by itself that the old data had due", async () => {
    const seen = upstream(() => new Response("ok"));
    await dev("/api/state");
    const { external, mail: hook } = await mailHook();
    const { cardId } = await app("back-alarm", {
      collections: { tasks: {} },
      hooks: { mail: hook, digest: { target: external } },
      crons: { daily: { schedule: "0 0 * * *", hook: "digest" } },
    });
    await mail(cardId);
    await runInDurableObject(object(cardId), async (_: SiteDO, state) => {
      const { sql } = state.storage;
      const at = Date.now() - 1_000;
      sql.exec("UPDATE hook_deliveries SET next_retry_at = ?, created_at = 1", at);
      sql.exec("UPDATE cron_state SET next_run_at = ?", at);
      sql.exec(
        "INSERT INTO site_outbox (event, due) VALUES (?, ?)",
        JSON.stringify({
          id: "row-1",
          time: at,
          siteId: cardId,
          collection: "tasks",
          rowId: "r1",
          cause: null,
        }),
        at,
      );
      await state.storage.setAlarm(Date.now() + 3_600_000);
    });
    const before = await remember(cardId);
    await runInDurableObject(object(cardId), (_: SiteDO, state) => {
      for (const table of ["hook_deliveries", "site_outbox"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.sql.exec("UPDATE cron_state SET next_run_at = ?", Date.now() + 3_600_000);
    });

    const site = SiteDO.prototype as unknown as {
      resolver(): Record<string, (...args: unknown[]) => Promise<unknown>>;
    };
    const { resolver } = site;
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const asked: string[] = [];
    let known: unknown;
    let alarm: Promise<void> | null = null;
    vi.spyOn(site, "resolver").mockImplementation(function (this: unknown) {
      const kernelOf = resolver.call(this as never);
      // The app of an earlier test can still have work that is due, and its alarm asks the kernel too.
      if (!(this as { ctx: DurableObjectState }).ctx.id.equals(object(cardId).id)) return kernelOf;
      return Object.fromEntries(
        ["siteMayAct", "resolveHook", "resolveCron", "publishSiteSubmission"].map((name) => [
          name,
          async (...args: unknown[]) => {
            asked.push(name);
            await opened;
            const answer = await kernelOf[name]!(...args);
            if (name === "siteMayAct") known = answer;
            return answer;
          },
        ]),
      );
    });
    onStep(async function (input) {
      if (input.step !== "settle") return;
      alarm ??= this.alarm();
      await vi.waitFor(() => expect(asked).toHaveLength(1));
    });
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    await runInDurableObject(object(cardId), async () => {
      open();
      await alarm;
    });
    expect([known, asked]).toEqual([false, ["siteMayAct"]]);
    expect(seen).toHaveLength(0);
    expect((await op("site.deliveries", { cardId })).data).toMatchObject({
      deliveries: [{ status: "failed", lastError: expect.stringContaining("may have gone out before") }],
    });
    expect(await sqlOf(cardId, (sql) => sql.exec("SELECT * FROM site_outbox").toArray())).toEqual([]);
    // From here on the app sends again, also after a restart.
    const run = () =>
      runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
        state.storage.sql.exec("UPDATE cron_state SET next_run_at = 1");
        await instance.alarm();
      });
    await run();
    expect(seen).toHaveLength(1);
    await restartSite(cardId);
    await run();
    expect(seen).toHaveLength(2);
    expect(asked.filter((name) => name === "siteMayAct")).toHaveLength(2);
  });

  it("takes no settings of a release while the app is closed", async () => {
    const { host, cardId } = await app("back-release", { kv: true });
    const before = await remember(cardId);
    const manifest = {
      key: "app",
      move: false,
      hostnames: [host],
      active: { kv: true, collections: { tasks: { shape: { fields: { title: { type: "string" } } } } } },
      files: [
        {
          path: "index.html",
          contentType: "text/html",
          sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
        },
      ],
    };
    const staged = await op("release.deploy", { cardId, requestId: "r", manifest });
    expect(staged, JSON.stringify(staged)).toMatchObject({ ok: true });
    const ref = { cardId, revision: staged.data!["revision"] };
    const upload = await dev("/op/release.upload", {
      method: "POST",
      headers: {
        "x-kitshn-input": JSON.stringify({ ...ref, path: "index.html" }),
        "content-type": "application/octet-stream",
      },
      body: "hello",
    });
    expect(upload.status, await upload.clone().text()).toBe(200);
    let open = () => {};
    const waits = new Promise<void>((resolve) => (open = resolve));
    onStep(async (input) => void (input.step === "close" && (await waits)));
    const activate = () => op("release.activate", { ...ref, manifest });
    // The way back starts while the release still checks the rows of the app.
    const check = SiteDO.prototype.checkShapes;
    vi.spyOn(SiteDO.prototype, "checkShapes").mockImplementationOnce(async function (this: SiteDO, change) {
      const problem = await check.call(this, change);
      expect((await goBack(cardId, before)).ok).toBe(true);
      return problem;
    });
    expect(await activate()).toMatchObject({ ok: false, error: { code: "offline" } });
    expect(await activate()).toMatchObject({ ok: false, error: { code: "offline" } });
    open();
    await ended(cardId, "open");
    expect(await activate()).toMatchObject({ ok: true });
  });

  it("does not give back an access that was taken away in between", async () => {
    const { host, cardId, email, wireId } = await app("back-access", { kv: true });
    expect((await visit(host, "kv/note", email, "PUT", "then")).status).toBe(200);
    const before = await remember(cardId);
    expect((await op("wire.delete", { wireId })).ok).toBe(true);
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    expect((await visit(host, "kv/note", email)).status).toBe(403);
  });

  it("sends no webhook again that went out since, sends the one that still waits, and Replay sends any", async () => {
    const sent: string[] = [];
    upstream((request) => {
      sent.push(request.headers.get("x-kitshn-delivery-id") ?? "");
      return new Response("ok");
    });
    await dev("/api/state");
    const { mail: hook } = await mailHook();
    const { cardId } = await app("back-hook", { hooks: { mail: hook } });
    /** Only these calls are due. The others wait, as if their target was away. */
    const run = async (...due: string[]) => {
      await runInDurableObject(object(cardId), async (_: SiteDO, state) => {
        const { sql } = state.storage;
        sql.exec(
          "UPDATE hook_deliveries SET next_retry_at = ? WHERE status = 'queued'",
          Date.now() + 3_600_000,
        );
        for (const id of due) sql.exec("UPDATE hook_deliveries SET next_retry_at = 0 WHERE id = ?", id);
        await state.storage.setAlarm(Date.now() + 3_600_000);
      });
      await runAlarm(object(cardId));
    };
    const [gone, waits] = [await mail(cardId, '{"n":1}'), await mail(cardId, '{"n":2}')];
    await run();
    const before = await remember(cardId);
    await run(gone);
    const later = await mail(cardId, '{"n":3}');
    await run();
    expect(sent).toEqual([gone]);

    expect((await goBack(cardId, before)).ok).toBe(true);
    expect(await ended(cardId, "open")).toMatchObject({ left: 1 });
    await run(gone, waits);
    expect(sent).toEqual([gone, waits]);
    expect(await op("site.replay", { cardId, deliveryId: gone })).toMatchObject({ ok: true });
    await run(gone);
    expect(sent).toEqual([gone, waits, gone]);

    expect((await undo(cardId)).ok).toBe(true);
    await ended(cardId, "undone");
    await run(gone, waits, later);
    expect(sent).toEqual([gone, waits, gone, later]);
  });

  /**
   * The data comes back and does not settle. The owner presses Undo, and that fails too. The app must not open with the
   * data that nobody checked: it still has a webhook due that went out long ago.
   */
  it("opens only data that settled, also when the Undo of data that does not open fails", async () => {
    // Five tries without the 23 seconds between them. The last pause leaves the next try to the alarm, as always.
    SiteGoBacks.retryMs = [10, 20, 50, 100, 60_000];
    const seen = upstream(() => new Response("ok"));
    await dev("/api/state");
    const { mail: hook } = await mailHook();
    const { host, cardId, email } = await app("back-stuck", { kv: true, hooks: { mail: hook } });
    await visit(host, "kv/note", email, "PUT", "then");
    await mail(cardId);
    const before = await remember(cardId);
    await runAlarm(object(cardId));
    expect(seen).toHaveLength(1);
    await visit(host, "kv/note", email, "PUT", "now");
    let failing = true;
    const settled: number[] = [];
    onStep(async (input) => {
      if (input.step !== "settle") return;
      if (failing) throw new Error("The data does not open.");
      settled.push(input.seq);
    });
    expect((await goBack(cardId, before)).ok).toBe(true);
    await vi.waitFor(
      async () =>
        expect((await time(cardId)).last).toMatchObject({
          state: "checking",
          undo: { at: expect.any(Number) },
        }),
      { timeout: 15_000, interval: 50 },
    );
    faults.failCurrent = 5;
    const asked = await undo(cardId);
    expect(asked.ok).toBe(true);
    failing = false;
    await vi.waitFor(async () => expect((await time(cardId)).last?.endedAt).toEqual(expect.any(Number)), {
      timeout: 15_000,
      interval: 50,
    });
    expect((await time(cardId)).last).toMatchObject({
      kind: "back",
      state: "open",
      problem: null,
      undo: { at: expect.any(Number) },
    });
    expect(faults.failCurrent).toBe(0);
    expect(settled).toEqual([asked.data!["change"]]);
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
    await runAlarm(object(cardId));
    expect(seen).toHaveLength(1);
    expect(await history(3)).toEqual(["site.went_back", "site.undo_go_back", "site.go_back"]);
  }, 60_000);

  it("lets no call through that the kernel let in before the app closed", async () => {
    SiteGoBacks.admissionMs = ADMISSION_MS;
    expect(ADMISSION_MS).toBeGreaterThan(HOST_TTL_MS + 2_000);
    const { host, cardId, email } = await app("back-admitted", {
      kv: true,
      collections: { tasks: { read: "view" } },
      uploads: { enabled: true },
    });
    await wire(cardId, "everyone", "view");
    await visit(host, "kv/note", email, "PUT", "then");
    expect((await visit(host, "data/tasks?id=old", email, "POST", { title: "old" })).status).toBe(201);
    const before = await remember(cardId);
    expect((await visit(host, "data/tasks/old", email, "DELETE")).status).toBe(204);
    /** A request whose body ends when the test says so. */
    const slow = async (path: string, method: string, body: string, extra: Record<string, string> = {}) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const bytes = new TextEncoder().encode(body);
      const answer = visit(host, path, email, method, undefined, extra, readable);
      await writer.write(bytes.slice(0, 1));
      return async () => {
        void writer.write(bytes.slice(1)).then(() => writer.close());
        return (await answer).status;
      };
    };
    const put = await slow("kv/note", "PUT", '"lost"');
    const send = (name: string) =>
      slow("uploads", "POST", "abc", { "content-length": "3", "x-kitshn-filename": name });
    const [early, file] = [await send("early.txt"), await send("slow.txt")];
    let settle = () => {};
    const waits = new Promise<void>((resolve) => (settle = resolve));
    let checking = false;
    onStep(async (input) => {
      if (input.step !== "settle") return;
      checking = true;
      await waits;
    });
    const anonymous = () => worker.fetch(new Request(`https://${host}/_kitshn/data/tasks`), v3Env);
    expect(await (await anonymous()).json()).toMatchObject({ rows: [] });
    expect((await goBack(cardId, before)).ok).toBe(true);
    // Before the restore, the Worker may still answer from what it knows. It never shows the data that nobody checked.
    const leaked: unknown[] = [];
    await vi.waitFor(
      async () => {
        const seen = await anonymous();
        if (seen.status === 200) leaked.push(...((await seen.json()) as { rows: unknown[] }).rows);
        expect(checking).toBe(true);
      },
      { timeout: 20_000, interval: 100 },
    );
    const last = await anonymous();
    if (last.status === 200) leaked.push(...((await last.json()) as { rows: unknown[] }).rows);
    expect(leaked).toEqual([]);
    expect((await anonymous()).status).toBe(503);
    expect(await put()).toBe(503);
    expect(await early()).toBe(503);
    // Nothing names its file any more, so it must not stay.
    expect((await v3Env.BUCKET!.list({ prefix: uploadsPrefix(cardId) })).objects).toEqual([]);
    settle();
    await ended(cardId, "open");
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
    // A long upload ends well once the app is open again.
    expect(await file()).toBe(201);
  }, 40_000);

  it("checks the data at a small, fixed cost, however many events waited", async () => {
    const { cardId } = await app("back-cost", { collections: { tasks: {} } });
    const EVENTS = 34_000;
    await runInDurableObject(object(cardId), async (_: SiteDO, state) => {
      const { sql } = state.storage;
      sql.exec(
        `INSERT INTO site_outbox (event, due) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         SELECT json_object('id', 'event-' || i, 'time', 1, 'siteId', ?, 'collection', 'tasks', 'rowId', i, 'cause', NULL), ? FROM n`,
        EVENTS,
        cardId,
        Date.now() + 3_600_000,
      );
    });
    const before = await remember(cardId);
    let cost = 0;
    const take = SiteDO.prototype.goBack;
    vi.spyOn(SiteDO.prototype, "goBack").mockImplementation(async function (this: SiteDO, input) {
      if (input.step !== "settle") return take.call(this, input);
      const { sql } = (this as unknown as { ctx: DurableObjectState }).ctx.storage;
      const exec = sql.exec.bind(sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const spy = vi.spyOn(sql, "exec").mockImplementation((query, ...params) => {
        const cursor = exec(query, ...params);
        cursors.push(cursor);
        return cursor;
      });
      try {
        return await take.call(this, input);
      } finally {
        spy.mockRestore();
        cost = cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
      }
    });
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    expect(cost).toBeGreaterThan(MAX_CARRIED);
    expect(cost).toBeLessThan(MAX_CARRIED + 20);
    expect(await sqlOf(cardId, (sql) => sql.exec("SELECT COUNT(*) AS n FROM site_outbox").one())).toEqual({
      n: MAX_CARRIED,
    });
    // The kernel keeps a small record, and the Undo brings back every event.
    expect((await undo(cardId)).ok).toBe(true);
    await ended(cardId, "undone");
    expect(cost).toBeLessThan(20);
    expect(await sqlOf(cardId, (sql) => sql.exec("SELECT COUNT(*) AS n FROM site_outbox").one())).toEqual({
      n: EVENTS,
    });
  }, 60_000);

  it("does not call an action done whose write left with the later data", async () => {
    const { host, cardId, email } = await app("back-receipt", { collections: { tasks: {} } });
    const prepare = async () =>
      (await (
        await visit(host, "recovery/prepare", email, "POST", { action: "create", name: "tasks" })
      ).json()) as {
        id: string;
      };
    const create = (proof: { id: string }) =>
      visit(
        host,
        "recovery/create/tasks",
        email,
        "POST",
        { title: "x" },
        { "x-kitshn-request-id": proof.id },
      );
    const check = async (proof: { id: string }) =>
      (await (await visit(host, "recovery/check", email, "POST", proof)).json()) as { status: string };
    const early = await prepare();
    const before = await remember(cardId);
    const made = await create(early);
    expect(made.status, await made.clone().text()).toBe(201);
    expect((await check(early)).status).toBe("committed");
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    expect(await titles(host, email)).toEqual([]);
    expect((await check(early)).status).toBe("unknown");
    // Nor does the page do it a second time by sending it again. A new action works.
    expect((await create(early)).status).toBe(400);
    expect(await titles(host, email)).toEqual([]);
    const late = await prepare();
    expect((await create(late)).status).toBe(201);
    expect((await check(late)).status).toBe("committed");
  });

  it("names the uploaded files that the old data knows and that are gone", async () => {
    const { host, cardId, email } = await app("back-files", { uploads: { enabled: true } });
    const send = async (name: string) => {
      const response = await visit(
        host,
        "uploads",
        email,
        "POST",
        undefined,
        {
          "x-kitshn-filename": name,
          "content-length": "3",
        },
        new TextEncoder().encode("abc"),
      );
      return ((await response.json()) as { id: string }).id;
    };
    await send("kept.txt");
    const gone = await send("gone.txt");
    const before = await remember(cardId);
    expect((await visit(host, `uploads/${gone}`, email, "DELETE")).status).toBe(204);
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    await vi.waitFor(async () =>
      expect((await time(cardId)).last?.missing).toEqual({ names: ["gone.txt"], count: 1 }),
    );
  });

  it("says why an app on a machine and a Site with no data cannot do it", async () => {
    await dev("/api/state");
    const plain = await made(
      "card.create",
      {
        name: "site",
        roomId: PRIVATE_ROOM_ID,
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: "back-plain.example.com" } },
      },
      "cardId",
    );
    expect((await time(plain)).unable).toBe("This Site keeps no data.");
    expect(await goBack(plain, Date.now() - 60_000)).toMatchObject({ error: { code: "invalid" } });
    const { cardId } = await app("back-machine", { kv: true });
    await runInDurableObject(kernel(), (_, state) => {
      putCard(state.storage.sql, card("studio", { capabilities: { place: {} } }));
      state.storage.sql.exec("UPDATE cards SET place_id = 'studio' WHERE id = ?", cardId);
    });
    const why = "This app keeps its data on a machine. kitshn has no earlier times of it.";
    expect((await time(cardId)).unable).toBe(why);
    expect(await goBack(cardId, Date.now() - 60_000)).toMatchObject({ error: { message: why } });
  });

  it("lets an agent ask and only a person with a passkey start it", async () => {
    const { host, cardId, email, ana } = await app("back-agent", { kv: true });
    await visit(host, "kv/note", email, "PUT", "then");
    const before = await remember(cardId);
    await visit(host, "kv/note", email, "PUT", "now");
    // Ana holds control but no passkey for this call.
    await wire(cardId, ana, "control");
    const input: Record<string, unknown> = { cardId, to: new Date(before).toISOString() };
    expect(await op("site.go_back", input, email)).toMatchObject({ ok: false, error: { code: "passkey" } });

    const agent = await made(
      "member.set",
      { memberId: null, name: "agent", kind: "leaf", verifier: "token", externalId: "agent-1.access" },
      "memberId",
    );
    await wire(cardId, agent, "control");
    const asAgent = () =>
      worker
        .fetch(
          new Request(`https://kit.example.com/op/site.go_back`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-access-jwt-assertion": agentToken,
            },
            body: JSON.stringify(input),
          }),
          v3Env,
        )
        .then((response) => response.json() as Promise<Record<string, unknown>>);
    const agentToken = await accessToken("admin-aud", { common_name: "agent-1.access" });
    const asked = await asAgent();
    expect(asked).toMatchObject({ askId: expect.any(String) });
    expect((await time(cardId)).last).toBeNull();
    const askId = asked["askId"];
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    // Their login alone is not enough: the page asks for the passkey first.
    expect(await op("ask.answer", answer)).toMatchObject({ ok: false, error: { message: "verify-first" } });
    expect(await asAgent()).toMatchObject({ askId });
    expect((await time(cardId)).last).toBeNull();
  });

  it("refuses a time that Cloudflare has no data of, and the app stays as it is", async () => {
    const { host, cardId, email } = await app("back-refused", { kv: true });
    await visit(host, "kv/note", email, "PUT", "now");
    expect(await goBack(cardId, Date.now() + 60_000)).toMatchObject({ error: { code: "invalid" } });
    expect(await goBack(cardId, Date.now() - 31 * 24 * 60 * 60 * 1000)).toMatchObject({
      error: { code: "invalid" },
    });
    expect((await goBack(cardId, Date.now() - 60 * 60 * 1000)).ok).toBe(true);
    expect(await ended(cardId, "failed")).toMatchObject({
      problem: expect.stringMatching(/^Cloudflare did not give the data of that time\. Try again/),
      undo: null,
    });
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "now" });
    expect(await history(2)).toEqual(["site.go_back_failed", "site.go_back"]);
  });

  it("goes on after the kernel restarted in the middle", async () => {
    const { host, cardId, email } = await app("back-restart", { kv: true });
    await visit(host, "kv/note", email, "PUT", "then");
    const before = await remember(cardId);
    await visit(host, "kv/note", email, "PUT", "now");
    expect((await goBack(cardId, before)).ok).toBe(true);
    await vi.waitFor(async () => expect((await time(cardId)).last?.state).toBe("restoring"), { interval: 5 });
    await runInDurableObject(kernel(), async (_, state) => {
      await state.storage.sync();
      state.abort("deploy");
    }).catch(() => undefined);
    // The alarm comes when the step is overdue. The test does not wait that long.
    await runInDurableObject(kernel(), (_, { storage: { sql } }) => {
      const where = "WHERE plugin_kind = 'site-go-back' AND scope_key = ?";
      const { blob } = sql.exec<{ blob: ArrayBuffer }>(`SELECT blob FROM plugin_kv ${where}`, cardId).one();
      const record = JSON.parse(new TextDecoder().decode(blob)) as { retryAt: number };
      expect(record.retryAt).toBeGreaterThan(Date.now());
      const due = new TextEncoder().encode(JSON.stringify({ ...record, retryAt: Date.now() }));
      sql.exec(`UPDATE plugin_kv SET blob = ? ${where}`, due.buffer as ArrayBuffer, cardId);
    });
    expect((await visit(host, "kv/note", email)).status).toBe(503);
    await runInDurableObject(kernel(), async (instance) => {
      await (instance as unknown as { goBacks: { drive(id: string): Promise<void> } }).goBacks.drive(cardId);
    });
    await ended(cardId, "open");
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
  }, 60_000);
});
