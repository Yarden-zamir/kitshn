// An approval starts the workflow run again that asked for it (`deploys/run-restart`, #769): when GitHub refuses that for
// now, when an answer of GitHub is lost, across an eviction, and until when kitshn goes on.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { nextRestart, RESTART_FOR_MS, runRestarts } from "../src/v3/kernel/run-restarts.ts";
import { GitHubError } from "../src/v3/plugins/github-app.ts";
import { ADDITIONS } from "../src/v3/db/schema.ts";
import { inDb, stub } from "./kernel.ts";
import {
  ana,
  asked,
  deploy,
  later,
  onGitHub,
  op,
  release,
  reruns,
  respond,
  run,
  seed,
  settled,
  view,
} from "./new-app.ts";

const MINUTE = 60_000;
const URL_OF_RUN = "https://github.com/acme/shop/actions/runs/1";
const refusal = new GitHubError(
  403,
  "raw text with /repos/acme/shop",
  "Resource not accessible by integration",
);

/** A yes for run 1 of acme/shop, after GitHub got into the state that `before` describes. */
async function approved(before: Parameters<typeof onGitHub>[1] = () => {}) {
  const object = await seed();
  await onGitHub(object, before);
  const askId = await asked(object);
  expect(await respond(object, askId)).toMatchObject({ ok: true });
  await settled(object);
  return { object, askId, page: async () => (await view(object, askId))!.run };
}
const restartOf = (object: string, askId: string) =>
  inDb(
    object,
    (sql) =>
      JSON.parse(
        sql.exec<{ r: string }>("SELECT restart AS r FROM run_restarts WHERE request=?", askId).one().r,
      ) as Record<string, unknown>,
  );
const alarmAt = (object: string) => runInDurableObject(stub(object), (_, { storage }) => storage.getAlarm());

describe("the run that waits for an approval", () => {
  it("starts again at once when it ended", async () => {
    const { object, page } = await approved();
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await page()).toEqual({ state: "started", why: null, url: URL_OF_RUN });
    // Nothing waits any more, so no time brings another start.
    await later(object, 10 * MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await onGitHub(object, (github) => github.reads)).toBe(1);
  });

  it("looks once at an empty index while none waits", async () => {
    const { object } = await approved();
    const fail = () => expect.fail("nothing is due");
    const calls = { clock: Date.now, paused: fail, waiting: fail, workflowRun: fail, changed: fail };
    const [read, written] = await runInDurableObject(stub(object), async (_, { storage }) => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const exec = (query: string, ...values: SqlStorageValue[]) => {
        const cursor = storage.sql.exec(query, ...values);
        cursors.push(cursor);
        return cursor;
      };
      const sql = { exec } as unknown as SqlStorage;
      expect(nextRestart(sql)).toBeNull();
      expect(await runRestarts(sql, calls)).toBe(false);
      return [cursors.map((each) => each.rowsRead), cursors.map((each) => each.rowsWritten)];
    });
    // SQLite counts the look itself as one row.
    expect([read, written]).toEqual([
      [1, 1],
      [0, 0],
    ]);
  });

  it("starts again as soon as it ended, after a quick yes", async () => {
    const { object, page } = await approved((github) => github.running.add("1"));
    expect(await reruns(object)).toEqual([]);
    expect(await page()).toEqual({ state: "waits", why: null, url: URL_OF_RUN });
    expect(await alarmAt(object)).toBeLessThanOrEqual(Date.now() + MINUTE);
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual([]);
    await onGitHub(object, (github) => github.running.clear());
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await page()).toMatchObject({ state: "started" });
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true, data: { created: true } });
    expect(await page()).toBeNull();
  });

  it("waits when GitHub says only at the start that the run still goes on", async () => {
    const { object, askId, page } = await approved((github) => github.failures.push("running"));
    expect(await page()).toMatchObject({ state: "waits" });
    // No attempt started, so the next one counts as a start by hand.
    expect(await restartOf(object, askId)).not.toHaveProperty("attempt");
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
  });

  it("says why GitHub refuses, tries again, and gives up after an hour", async () => {
    const { object, askId, page } = await approved((github) =>
      github.failures.push(...Array.from({ length: 50 }, () => refusal)),
    );
    const why = "GitHub answered 403: Resource not accessible by integration.";
    expect(await page()).toEqual({ state: "retries", why, url: URL_OF_RUN });
    await later(object, 10 * MINUTE);
    expect(await page()).toMatchObject({ state: "retries", why });
    await later(object, 51 * MINUTE);
    expect(await page()).toEqual({ state: "failed", why, url: URL_OF_RUN });
    expect(await restartOf(object, askId)).not.toHaveProperty("due");
    expect(await reruns(object)).toEqual([]);
    // The approval still counts for a run that the owner starts by hand.
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true, data: { created: true } });
  });

  it("says that the run went on for too long", async () => {
    const { object, page } = await approved((github) => github.running.add("1"));
    await later(object, RESTART_FOR_MS + MINUTE);
    expect(await page()).toEqual({
      state: "failed",
      why: "The run went on for more than an hour.",
      url: URL_OF_RUN,
    });
  });

  it("starts one attempt when the answer of GitHub was lost", async () => {
    const { object, page } = await approved((github) => github.failures.push("lost"));
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await page()).toMatchObject({ state: "retries", why: "GitHub did not answer." });
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await page()).toMatchObject({ state: "started", why: null });
  });

  it("remembers a lost start through a read that GitHub refuses", async () => {
    const { object, askId } = await approved((github) => github.failures.push("lost"));
    await onGitHub(object, (github) => github.readFailures.push(refusal));
    await later(object, MINUTE);
    expect(await restartOf(object, askId)).toMatchObject({ attempt: 2 });
    await later(object, MINUTE);
    expect(await restartOf(object, askId)).toMatchObject({ attempt: 2, started: true });
    expect(await reruns(object)).toEqual(["777 1"]);
  });

  it("tries again after a fault of GitHub", async () => {
    const { object, page } = await approved((github) => github.failures.push(new GitHubError(502, "x")));
    expect(await page()).toMatchObject({ state: "retries", why: "GitHub answered 502." });
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
  });

  it("goes on after an eviction, with an alarm for it", async () => {
    const { object, page } = await approved((github) => github.running.add("1"));
    await evictDurableObject(stub(object));
    expect(await page()).toMatchObject({ state: "waits" });
    expect(await alarmAt(object)).toBeLessThanOrEqual(Date.now() + MINUTE);
    // The new object knows no running run.
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
  });

  it("does not start a run whose approval was used", async () => {
    const { object, askId } = await approved((github) => github.running.add("1"));
    // Another attempt, or a later step of the same one, came with the call.
    expect(await deploy(object, run(1))).toMatchObject({ ok: true, data: { created: true } });
    expect(await restartOf(object, askId)).not.toHaveProperty("due");
    await onGitHub(object, (github) => github.running.clear());
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual([]);
  });

  it("takes along a restart that an older kitshn kept in its Ask", async () => {
    const { object, askId } = await approved((github) => github.running.add("1"));
    const rows = await inDb(object, (sql) => {
      const read = () =>
        sql.exec<{ request: string; run: string; restart: string }>("SELECT * FROM run_restarts").toArray();
      const now = read();
      sql.exec(
        "UPDATE asks SET spec=json_set(spec,'$.restart',(SELECT json(restart) FROM run_restarts)) WHERE id=?",
        askId,
      );
      sql.exec("DELETE FROM run_restarts");
      for (const each of ADDITIONS)
        if (typeof each === "string" && each.includes("run_restarts")) sql.exec(each);
      return [now, read()];
    });
    const [before, after] = rows.map((all) =>
      all.map((row) => ({ ...row, run: JSON.parse(row.run) as unknown })),
    );
    expect(before).toHaveLength(1);
    expect(after).toEqual(before);
  });

  it("waits through a Pause", async () => {
    const { object, page } = await approved((github) => github.running.add("1"));
    expect(await op(object, ana, "pause.set", { paused: true })).toMatchObject({ ok: true });
    const reads = await onGitHub(object, (github) => (github.running.clear(), github.reads));
    await later(object, MINUTE);
    expect(await page()).toMatchObject({ state: "retries", why: "kitshn is paused." });
    expect(await onGitHub(object, (github) => github.reads)).toBe(reads);
    expect(await op(object, { ...ana, passkey: true }, "pause.set", { paused: false })).toMatchObject({
      ok: true,
    });
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
  });

  it("is for a person to start when its request ended because of a change (#786)", async () => {
    const object = await seed();
    const askId = await asked(object);
    expect(await view(object, askId)).toMatchObject({ state: "pending", run: null });
    await inDb(object, (sql) =>
      sql.exec(
        `UPDATE rooms SET name='Another name' WHERE id IN
           (SELECT json_extract(need.value,'$.targetId') FROM asks, json_each(asks.spec,'$.requirements') need)`,
      ),
    );
    expect(await view(object, askId)).toMatchObject({
      state: "expired",
      changed: true,
      run: { state: "byHand", why: null, url: URL_OF_RUN },
    });
  });

  it("is for the owner to start when there is no GitHub App", async () => {
    const { object, askId, page } = await approved((github) => (github.app = false));
    expect(await page()).toEqual({ state: "byHand", why: null, url: URL_OF_RUN });
    expect((await view(object, askId))!.state).toBe("approved");
    expect(await reruns(object)).toEqual([]);
  });

  it("tells the repository nothing", async () => {
    const { object, askId } = await approved((github) => github.failures.push(refusal));
    expect(await view(object, askId, run(1))).toMatchObject({ state: "approved", run: null });
    expect(JSON.stringify(await op(object, run(1), "ask.read", { askId }))).not.toMatch(/\b403\b|accessible/);
  });

  it("starts each run once for several apps", async () => {
    const object = await seed();
    const ids = [await asked(object), await asked(object, run(1), { key: "admin" })];
    // Attempt 2 goes on while the second yes comes.
    for (const askId of ids) {
      expect(await respond(object, askId)).toMatchObject({ ok: true });
      await settled(object);
      await onGitHub(object, (github) => github.running.add("1"));
    }
    expect(await reruns(object)).toEqual(["777 1"]);
    for (const key of ["app", "admin"])
      expect(await deploy(object, run(1, 2), { key })).toMatchObject({ ok: true, data: { created: true } });
    await onGitHub(object, (github) => github.running.clear());
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 1"]);
  });

  it("starts only the run of the newest yes", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1").add("2"));
    expect(await respond(object, await asked(object, run(1), release("a")))).toMatchObject({ ok: true });
    expect(await respond(object, await asked(object, run(2), release("b")))).toMatchObject({ ok: true });
    await settled(object);
    await onGitHub(object, (github) => github.running.clear());
    await later(object, MINUTE);
    expect(await reruns(object)).toEqual(["777 2"]);
  });
});
