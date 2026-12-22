import { runInDurableObject } from "cloudflare:test";
import type { SiteRow } from "@kitshn/core/active-site";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteDO } from "../src/v3/site/do.ts";
import type { ClosePlan, GoBackReply, GoBackStep, WaitingWork } from "../src/v3/site/go-back.ts";
import { recordSubmission } from "../src/v3/site/submissions.ts";
import { faults, remember, restartSite, restores, usePointInTime } from "./point-in-time.ts";
import { putCard, stateRows } from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { dev, kernel, made, op, person, upstream, v3Env, wire } from "./worker.ts";

beforeEach(() => {
  stubAccessCerts();
  usePointInTime();
});
afterEach(() => vi.restoreAllMocks());

const object = (cardId: string) => v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
const step = async (cardId: string, input: GoBackStep) =>
  (await object(cardId).goBack(input)) as unknown as GoBackReply;
const settle = (seq: number, plan: ClosePlan, siteId: string): GoBackStep => ({
  step: "settle",
  seq,
  siteId,
  floor: plan.floor,
  fates: plan.fates,
  unsentAfter: null,
  shapes: {},
  indexes: [],
  crons: [],
});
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

describe("the steps of the site object", () => {
  it("brings the old data back, and the way back brings the later data", async () => {
    const id = "steps-plain";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await expect(note(id)).rejects.toThrow("kitshn-site-closed");
    await expect(set(id, "lost")).rejects.toThrow("kitshn-site-closed");
    expect(await restored(id, 1, plan.target)).toEqual({ step: "restored" });
    expect(await step(id, settle(1, plan, id))).toMatchObject({ step: "settled", waiting: 0 });
    expect(await note(id)).toBe("then");

    const back = await step(id, { step: "close", seq: 2, to: { bookmark: plan.undo } });
    if (back.step !== "closed") throw new Error(JSON.stringify(back));
    expect(await restored(id, 2, plan.undo)).toEqual({ step: "restored" });
    await step(id, settle(2, back.plan, id));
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
    expect(await step(id, { step: "reopen", seq: 1, armed: true })).toEqual({ step: "reopened" });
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
    expect(await step(id, { step: "reopen", seq: 1, armed: true })).toEqual({ step: "restored" });
  });

  it("never gives a version again that a browser can have seen", async () => {
    const id = "steps-version";
    const version = async () => (await (object(id) as unknown as Reader).read("shared", "note"))!.version;
    await set(id, "then");
    const then = await remember(id);
    await set(id, "x");
    await set(id, "now");
    const seen = await version();
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    expect(await version()).toBeLessThan(seen);
    // A browser that still shows "now" cannot write over the old data, not even after the next write.
    expect((await set(id, "stale", seen)).ok).toBe(false);
    await set(id, "fresh");
    expect(await version()).toBeGreaterThan(seen);
    expect((await set(id, "stale", seen)).ok).toBe(false);
    expect(await note(id)).toBe("fresh");
  });

  it("never gives the version of a deleted key again either", async () => {
    const id = "steps-version-deleted";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const seen = (await (object(id) as unknown as Reader).read("shared", "note"))!.version;
    await (object(id) as unknown as Writer).write({
      scope: "shared",
      key: "note",
      change: { kind: "delete" },
      ifMatch: null,
      by: null,
    });
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    await set(id, "fresh");
    expect((await set(id, "stale", seen)).ok).toBe(false);
    expect(await note(id)).toBe("fresh");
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
    const back = await step(id, { step: "close", seq: 2, to: { bookmark: "9".repeat(40) } });
    expect(back.step).toBe("closed");
  });

  it("says that a call never went out only when that is certain", async () => {
    const id = "steps-fates";
    upstream(() => new Response("ok"));
    const target = {
      ok: true,
      dispatch: { url: "https://hooks.example.org/in", method: "POST", headers: {} },
      targetCard: null,
      targetPlace: null,
      turnstileSecret: null,
    };
    vi.spyOn(SiteDO.prototype as unknown as { resolver(): unknown }, "resolver").mockImplementation(() => ({
      resolveHook: async () => target,
      // The kernel publishes the event, and its answer gets lost.
      publishSiteSubmission: () => Promise.reject(new Error("lost")),
    }));
    const LATER = 3_600_000;
    const ids: Record<string, string> = {};
    /** Only `names` are due. The others wait, as if their target was away. */
    const hold = async (state: DurableObjectState, ...names: string[]) => {
      state.storage.sql.exec(
        "UPDATE hook_deliveries SET next_retry_at = ? WHERE status = 'queued'",
        Date.now() + LATER,
      );
      for (const name of names)
        state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = 0 WHERE id = ?", ids[name]!);
      await state.storage.setAlarm(Date.now() + LATER);
    };
    await runInDurableObject(object(id), async (instance: SiteDO, state) => {
      for (const name of ["replayed", "fresh", "cut"]) {
        const queued = await instance.enqueue({
          siteId: id,
          hook: name,
          hop: 1,
          maxAttempts: 3,
          targetCard: null,
          targetPlace: null,
          body: "{}",
          envelope: "raw",
          createdBy: null,
        });
        ids[name] = (queued as { id: string }).id;
      }
      // Two rows of one burst: the second is dated slightly ahead of the clock.
      for (const [ahead, name] of ["lost", "behind"].entries()) {
        const row = { collection: "tasks", id: name, createdAt: Date.now() + ahead };
        recordSubmission(state.storage.sql, id, row as SiteRow, null);
      }
      for (const { event } of state.storage.sql.exec<{ event: string }>("SELECT event FROM site_outbox")) {
        const { id: eventId, rowId } = JSON.parse(event) as { id: string; rowId: string };
        ids[rowId] = eventId;
      }
      await hold(state);
    });
    const then = await remember(id);
    await runInDurableObject(object(id), async (instance: SiteDO, state) => {
      await hold(state, "replayed");
      await instance.alarm();
      expect(await instance.delivery(ids["replayed"]!)).toMatchObject({ status: "delivered" });
      await instance.replay(ids["replayed"]!);
      await hold(state, "cut");
    });
    // The app restarts while this call is out: nothing in the queue says that it left.
    upstream(() => new Promise<Response>(() => {}));
    await runInDurableObject(object(id), async (instance: SiteDO, state) => {
      void instance.alarm();
      await vi.waitFor(() => expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(2));
      await hold(state);
    });
    await restartSite(id);
    const fates = {
      [ids["replayed"]!]: "unsure",
      [ids["fresh"]!]: "unsent",
      [ids["cut"]!]: "unsure",
      [ids["lost"]!]: "unsure",
      [ids["behind"]!]: "unsent",
    };
    const plan = await closed(id, 1, then);
    expect(plan.fates).toEqual(fates);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    const listed = async () =>
      Object.fromEntries(
        ((await object(id).waitingWork()) as WaitingWork[]).map((work) => [work.id, work.fate]),
      );
    expect(await listed()).toEqual(fates);
    // A person runs them, and the app goes back once more before they left.
    await runInDurableObject(object(id), async (instance: SiteDO, state) => {
      for (const work of Object.keys(fates)) expect(await instance.decideWaiting(work, "run")).toBe("done");
      await hold(state);
    });
    const again = await step(id, { step: "close", seq: 2, to: { time: then } });
    expect(again).toMatchObject({ step: "closed", plan: { fates } });
  });
});

// ── The whole way: operation, kernel, app ────────────────────────────────────

type Last = {
  change: number;
  state: string;
  problem: string | null;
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

async function app(name: string, active: object) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: host } },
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
  bytes?: Uint8Array,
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
        cookie: `CF_Authorization=${await accessToken(aud, { email })}`,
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
    const shut = await visit(host, "data/tasks", email);
    expect([shut.status, shut.headers.get("retry-after")]).toEqual([503, "5"]);
    expect(await ended(cardId, "open")).toMatchObject({ problem: null, undo: { at: expect.any(Number) } });
    expect(await titles(host, email)).toEqual(["a", "b", "c"]);

    expect((await undo(cardId)).ok).toBe(true);
    expect(await ended(cardId, "undone")).toMatchObject({ undo: null });
    expect(await titles(host, email)).toEqual(["d"]);
    // There is one way back, and it is used.
    expect(await undo(cardId)).toMatchObject({ ok: false, error: { code: "invalid" } });
    // The way back names a moment of this one database, so an export of kitshn leaves it out.
    const exported = await runInDurableObject(kernel(), (_, state) => stateRows(state.storage.sql).plugin_kv);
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
   * Cloudflare runs an interrupted alarm again, and the old database brings its own. Its questions leave before the app
   * settles here, and the kernel gets them after the app opened: the worst order.
   */
  it("sends nothing by itself that the old data had due", async () => {
    const seen = upstream(() => new Response("ok"));
    const store = await made(
      "card.create",
      { kind: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, body: {} },
      "cardId",
    );
    await op("secrets.set", {
      cardId: store,
      key: "URL",
      value: "https://hooks.example.org/in",
      preview: false,
    });
    const external = { kind: "external", urlStore: { storeId: store, key: "URL" } };
    const { cardId } = await app("back-alarm", {
      collections: { tasks: {} },
      hooks: { mail: { target: external, delivery: "queue" }, digest: { target: external } },
      crons: { daily: { schedule: "0 0 * * *", hook: "digest" } },
    });
    await runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
      const { sql } = state.storage;
      await instance.enqueue({
        siteId: cardId,
        hook: "mail",
        hop: 1,
        maxAttempts: 3,
        targetCard: null,
        targetPlace: null,
        body: "{}",
        envelope: "kitshn",
        createdBy: null,
      });
      const at = Date.now() - 1_000;
      sql.exec("UPDATE hook_deliveries SET next_retry_at = ?", at);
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
    const { resolver, goBack: take } = { resolver: site.resolver, goBack: SiteDO.prototype.goBack };
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const asked: string[] = [];
    const answers: Record<string, unknown> = {};
    let alarm: Promise<void> | null = null;
    vi.spyOn(site, "resolver").mockImplementation(function (this: unknown) {
      const kernelOf = resolver.call(this as never);
      return Object.fromEntries(
        ["resolveHook", "resolveCron", "publishSiteSubmission"].map((name) => [
          name,
          async (...args: unknown[]) => {
            asked.push(name);
            await opened;
            const answer = await kernelOf[name]!(...args).catch((error: unknown) => String(error));
            answers[name] = answer;
            if (typeof answer === "string" && answer !== "paused") throw new Error(answer);
            return answer;
          },
        ]),
      );
    });
    vi.spyOn(SiteDO.prototype, "goBack").mockImplementation(async function (this: SiteDO, input) {
      if (input.step === "settle") {
        alarm ??= this.alarm();
        await vi.waitFor(() => expect(asked).toHaveLength(3));
      }
      return take.call(this, input);
    });
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    await runInDurableObject(object(cardId), async () => {
      open();
      await alarm;
    });
    expect(answers).toMatchObject({
      resolveHook: { ok: false, code: "kitshn-site-closed" },
      resolveCron: "paused",
      publishSiteSubmission: expect.stringContaining("kitshn-site-closed"),
    });
    expect(seen).toHaveLength(0);
    const waiting = (await op("site.waiting", { cardId })).data!["waiting"] as { kind: string }[];
    expect(waiting.map((work) => work.kind).toSorted()).toEqual(["call", "event"]);
    // From here on the app sends again.
    await runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
      state.storage.sql.exec("UPDATE cron_state SET next_run_at = 1");
      await instance.alarm();
    });
    expect(seen).toHaveLength(1);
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

  it("sends no webhook that waited at that time until a person runs it, and then with the same id", async () => {
    const bodies: string[] = [];
    const seen = upstream((request) => {
      bodies.push(request.headers.get("x-kitshn-delivery-id") ?? "");
      return new Response("ok");
    });
    const store = await made(
      "card.create",
      { kind: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, body: {} },
      "cardId",
    );
    await op("secrets.set", {
      cardId: store,
      key: "URL",
      value: "https://hooks.example.org/in",
      preview: false,
    });
    const { cardId } = await app("back-hook", {
      hooks: {
        mail: {
          target: { kind: "external", urlStore: { storeId: store, key: "URL" } },
          delivery: "queue",
        },
      },
    });
    // Both calls wait, as if their target was away.
    const due = (at: number) =>
      runInDurableObject(object(cardId), async (_: SiteDO, state) => {
        state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = ?", at);
        await state.storage.setAlarm(Math.max(at, Date.now() + 60_000));
      });
    await runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
      for (const body of ['{"n":1}', '{"n":2}'])
        await instance.enqueue({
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
      state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = ?", Date.now() + 3_600_000);
      await state.storage.setAlarm(Date.now() + 3_600_000);
    });
    const before = await remember(cardId);
    await due(0);
    await runAlarm(object(cardId));
    expect(seen).toHaveLength(2);

    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    await runAlarm(object(cardId));
    expect(seen).toHaveLength(2);
    const waiting = async () =>
      (await op("site.waiting", { cardId })).data!["waiting"] as {
        id: string;
        name: string;
        fate: unknown;
      }[];
    const list = await waiting();
    expect(list).toMatchObject([
      { name: "mail", fate: expect.any(Number) },
      { name: "mail", fate: expect.any(Number) },
    ]);

    const [run, drop] = [list[0]!, list[1]!];
    const twice = await Promise.all(
      [1, 2].map(() => op("passkey/site.waiting_decide", { cardId, id: run.id, action: "run" })),
    );
    expect(twice.map((answer) => answer.ok).toSorted((a, b) => Number(a) - Number(b))).toEqual([false, true]);
    expect((await op("passkey/site.waiting_decide", { cardId, id: drop.id, action: "drop" })).ok).toBe(true);
    await runAlarm(object(cardId));
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(bodies[2]).toBe(run.id);
    expect(await waiting()).toEqual([]);
  });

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
      { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: "back-plain.example.com" } },
      "cardId",
    );
    expect((await time(plain)).unable).toBe("This Site keeps no data.");
    expect(await goBack(plain, Date.now() - 60_000)).toMatchObject({ error: { code: "invalid" } });
    const { cardId } = await app("back-machine", { kv: true });
    await runInDurableObject(kernel(), (_, state) => {
      putCard(
        state.storage.sql,
        legacyCard({ id: "studio", kind: "place", placeId: null, roomId: PRIVATE_ROOM_ID, body: {} }),
      );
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
    const asAgent = (name = "site.go_back", body = input) =>
      worker
        .fetch(
          new Request(`https://kit.example.com/op/${name}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-access-jwt-assertion": agentToken,
            },
            body: JSON.stringify(body),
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
    expect(await op("ask.answer", answer)).toMatchObject({ ok: false, error: { code: "passkey" } });
    // An owner can answer, also when someone else holds control of the app.
    expect(await op("passkey/ask.answer", answer)).toMatchObject({ ok: true });
    expect(await asAgent()).toMatchObject({ ok: true });
    await ended(cardId, "open");
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
    // It reads what waits, and a person decides: a request could show only an ID that nobody recognizes.
    expect(await asAgent("site.waiting", { cardId })).toMatchObject({ ok: true });
    const decide = await asAgent("site.waiting_decide", { cardId, id: "x", action: "run" });
    expect(decide).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(decide).not.toHaveProperty("askId");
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
      problem: "Cloudflare has no data of this app for that time.",
      undo: null,
    });
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "now" });
    const history = await runInDurableObject(kernel(), (_, state) =>
      state.storage.sql
        .exec<{ summary: string }>("SELECT summary FROM changes ORDER BY id DESC LIMIT 2")
        .toArray()
        .map((row) => row.summary.split(" ")[0]),
    );
    expect(history).toEqual(["site.go_back_failed", "site.go_back"]);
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
    expect((await visit(host, "kv/note", email)).status).toBe(503);
    // The alarm would come when the step is overdue.
    await runInDurableObject(kernel(), (_, state) => {
      const [row] = state.storage.sql
        .exec<{ blob: ArrayBuffer }>(
          "SELECT blob FROM plugin_kv WHERE plugin_kind = 'site-go-back' AND scope_key = ?",
          cardId,
        )
        .toArray();
      expect(JSON.parse(new TextDecoder().decode(row!.blob))).toMatchObject({ retryAt: expect.any(Number) });
    });
    await runInDurableObject(kernel(), async (instance) => {
      await (instance as unknown as { goBacks: { drive(id: string): Promise<void> } }).goBacks.drive(cardId);
    });
    await ended(cardId, "open");
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
  }, 60_000);
});
