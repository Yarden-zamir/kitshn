// What a commit shows on GitHub for a run of kitshn, and the run on GitHub Actions that takes its place
// (events/commit-check, events/fallback). The real calls of `github-app.ts` go to a stand-in for GitHub.
import "./old-approvals.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { CardId, Printed } from "@kitshn/core";
import { decodeJwt, exportPKCS8, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMeta, putCard, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { NEWER_CHECK } from "../src/v3/kernel/commit-checks.ts";
import { BUSY_MACHINES } from "../src/v3/kernel/run-waits.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import type { UsageMeter } from "../src/v3/kernel/usage.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { EVENT_ROWS_PER_DAY, FALLBACK_AFTER_MS } from "../src/v3/kernel/pubsub.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { webhookSecret } from "../src/v3/plugins/github-webhook.ts";
import { githubWebhook } from "../src/v3/worker.ts";
import { testClock } from "./clock.ts";
import { inDb, stub, wire } from "./kernel.ts";
import { SHOP, addMachine, ana, bob, op, seed as seedMap, send, wireRepo } from "./new-app.ts";

const MINUTE = 60_000;
const KEY = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
const SHA = "a".repeat(40);
const mac = { verifier: "place", externalId: "mac" };

interface Check {
  readonly id: number;
  name: string;
  head_sha: string;
  external_id: string;
  status: string;
  conclusion?: string;
  details_url: string;
  output: { title: string; summary: string; text?: string; annotations?: object[] };
}
interface Run {
  readonly id: number;
  readonly file: string;
  readonly ref: string;
  readonly inputs: Record<string, string>;
  status: string;
  conclusion: string | null;
  attempt: number;
  jobs: object[];
}
/** One job, field for field as GitHub answered for a real run whose Mac jobs got no machine. */
const job = (conclusion: string | null, taken: boolean, steps: (string | null)[] = []) => ({
  run_attempt: 1,
  status: conclusion === null ? "queued" : "completed",
  conclusion,
  created_at: "2026-12-26T08:14:18Z",
  started_at: "2026-12-26T08:14:18Z",
  completed_at: "2026-12-26T08:35:16Z",
  labels: [taken ? "ubuntu-latest" : "xcode-27"],
  steps: steps.map((each, index) => ({ number: index + 1, status: "completed", conclusion: each })),
  runner_group_id: 0,
  ...(taken
    ? { runner_id: 1000088519, runner_name: "GitHub Actions 1000088519", runner_group_name: "GitHub Actions" }
    : conclusion === "skipped"
      ? { runner_id: null, runner_name: null, runner_group_name: null }
      : { runner_id: 0, runner_name: "", runner_group_name: "" }),
});
const passed = job("success", true, ["success", "success", "success"]);
/** GitHub ends a job so that got no machine for 15 to 20 minutes. The run counts as failed. */
const unborn = job("cancelled", false);

/** Each object has a GitHub App of its own, so that GitHub knows who calls. The ids count up. */
const apps: string[] = [];
const appOf = (object: string) =>
  String((apps.includes(object) ? apps.indexOf(object) : apps.push(object) - 1) + 1);

interface Init {
  readonly method: string;
  readonly body?: string;
  readonly headers?: { readonly authorization: string };
}
/** GitHub, as its API answers now. */
class GitHub {
  /** The objects of earlier tests. What they still do is no matter of this test, so they get no answer. */
  readonly #strangers = apps.length;
  /** Every call with its time and its App, which a failed test prints. */
  readonly story: string[] = [];
  readonly calls: string[] = [];
  readonly checks: Check[] = [];
  readonly runs: Run[] = [];
  /** Each state that a check had, as `<conclusion or status>: <title>`. */
  readonly said: string[] = [];
  down = false;
  /** GitHub does the next call to such a path, and its answer gets lost. */
  loses: RegExp | null = null;
  /** GitHub refuses each call to such a path. */
  refuses: { readonly path: RegExp; readonly status: number; readonly message: string } | null = null;
  /** Without the version 2026-03-10 of the API, GitHub names no run in the answer of a dispatch. */
  namesRun = true;
  /** A run has this many jobs, more than one answer holds. */
  jobsInAll = 0;
  #ids = 100;

  start(file: string, ref: string, inputs: Record<string, string>) {
    const run = {
      id: ++this.#ids,
      file,
      ref,
      inputs,
      status: "queued",
      conclusion: null,
      attempt: 1,
      jobs: [],
    };
    this.runs.push(run);
    return run;
  }
  readonly fetch = async (input: string, init: Init): Promise<Response> => {
    const url = new URL(input);
    const path = `${init.method} ${url.pathname}`;
    // The App signs for its own calls, and its tokens name it.
    const bearer = init.headers?.authorization.replace("Bearer ", "") ?? "";
    const app = bearer.startsWith("app-") ? bearer.slice(4) : String(decodeJwt(bearer).iss);
    const stranger = Number(app) <= this.#strangers;
    this.story.push(
      `${new Date(Date.now()).toISOString().slice(11, 23)} App ${app}${stranger ? ", of an earlier test," : ""} ${path} ${init.body ?? ""}`,
    );
    if (stranger) throw new Error("This object belongs to an earlier test.");
    this.calls.push(path);
    if (this.down) throw new Error("GitHub is down");
    if (this.refuses?.path.test(path))
      return Response.json({ message: this.refuses.message }, { status: this.refuses.status });
    const answer = this.#answer(
      path,
      url.searchParams,
      init.body === undefined ? null : JSON.parse(init.body),
      app,
    );
    if (this.loses?.test(path)) {
      this.loses = null;
      throw new Error("The connection broke");
    }
    return answer;
  };
  #answer(path: string, query: URLSearchParams, body: Record<string, unknown> | null, app: string): Response {
    const ran = (run: Run) => ({
      id: run.id,
      status: run.status,
      conclusion: run.conclusion,
      run_attempt: run.attempt,
      html_url: `https://github.com/acme/shop/actions/runs/${run.id}`,
    });
    if (path === "GET /app/installations") return Response.json([{ id: 5 }]);
    if (path === "POST /app/installations/5/access_tokens")
      return Response.json({
        token: `app-${app}`,
        expires_at: new Date(Date.now() + 60 * MINUTE).toISOString(),
      });
    if (path === "GET /installation/repositories")
      return Response.json({ repositories: [{ id: 777, full_name: "acme/shop", default_branch: "main" }] });
    if (path === "POST /repos/acme/shop/check-runs") {
      const check = { id: ++this.#ids, ...body } as unknown as Check;
      this.checks.push(check);
      this.#say(check);
      return Response.json({ id: check.id, html_url: "https://github.com/x" });
    }
    const commit = /^GET \/repos\/acme\/shop\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path)?.[1];
    if (commit !== undefined)
      return Response.json({
        check_runs: this.checks.filter(
          ({ name, head_sha: sha }) => name === query.get("check_name") && sha === commit,
        ),
      });
    const checkId = /^PATCH \/repos\/acme\/shop\/check-runs\/(\d+)$/.exec(path)?.[1];
    if (checkId !== undefined) {
      const check = this.checks.find(({ id }) => id === Number(checkId))!;
      Object.assign(check, body);
      this.#say(check);
      return Response.json({ id: check.id, html_url: "https://github.com/x" });
    }
    const file = /^POST \/repos\/acme\/shop\/actions\/workflows\/(.+)\/dispatches$/.exec(path)?.[1];
    if (file !== undefined) {
      const run = this.start(file, body!["ref"] as string, body!["inputs"] as Record<string, string>);
      return this.namesRun
        ? Response.json({ workflow_run_id: run.id, html_url: ran(run).html_url })
        : new Response(null, { status: 204 });
    }
    const [, runId, more] = /^\w+ \/repos\/acme\/shop\/actions\/runs\/(\d+)(\/\w+)?$/.exec(path) ?? [];
    const run = this.runs.find(({ id }) => id === Number(runId));
    if (run === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    if (more === "/jobs")
      return Response.json({ total_count: Math.max(run.jobs.length, this.jobsInAll), jobs: run.jobs });
    if (more === undefined) return Response.json(ran(run));
    Object.assign(run, { status: "completed", conclusion: "cancelled" });
    return new Response(null, { status: 202 });
  }
  #say = ({ status, conclusion, output }: Check) =>
    void this.said.push(`${status === "completed" ? conclusion : status}: ${output.title}`);
  readonly end = (conclusion: string, run = this.runs.at(-1)!) =>
    void Object.assign(run, { status: "completed", conclusion });
  /** No machine of GitHub took the job, and the run counts as failed. */
  readonly nobody = (run = this.runs.at(-1)!) => {
    run.jobs = [passed, unborn, job("skipped", false)];
    this.end("failure", run);
  };
  readonly count = (path: RegExp) => this.calls.filter((each) => path.test(each)).length;
}

let github: GitHub;
let clock: ReturnType<typeof testClock>;
beforeEach(({ onTestFailed }) => {
  onTestFailed(() => console.log(`What GitHub heard in this test:\n${github.story.join("\n")}`));
  github = new GitHub();
  vi.stubGlobal("fetch", github.fetch);
  // Each test starts at 08:00 UTC. A test that lets hours pass must not cross midnight only because it ran late in the day.
  const day = 24 * 60 * MINUTE;
  clock = testClock((now) => now + day - (now % day) + 8 * 60 * MINUTE);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const setUp = (object: string, online = true) =>
  runInDurableObject(stub(object), async (instance) => {
    instance.app = { id: appOf(object), key: KEY };
    if (online) instance.online.add("mac");
    await instance.stopReconciler();
  });
/** The object stops and starts again, with nothing but its database. */
async function restart(object: string, online = true) {
  await evictDurableObject(stub(object));
  await setUp(object, online);
}
/** Whatever plans the alarm only if needed: it never comes later than a whole plan says (`planBy`). */
const alarmIsInTime = async (object: string) => {
  const { alarm, plan } = await runInDurableObject(stub(object), async (instance, { storage }) => {
    const kitshn = instance as unknown as {
      nextAlarm(sql: SqlStorage, now: number, due: null): number | null;
    };
    return {
      alarm: instance.alarmsByHand ? 0 : ((await storage.getAlarm()) ?? Infinity),
      plan: kitshn.nextAlarm(storage.sql, Date.now(), null) ?? Infinity,
    };
  });
  if (alarm > plan) throw new Error(`The alarm comes ${alarm - plan} ms after what is due`);
};
const settle = async (object: string) => {
  await runInDurableObject(stub(object), (instance) => instance.backgroundDone());
  await alarmIsInTime(object);
};
/** Time passes, and the alarm runs until nothing of a check is due. */
async function passes(object: string, ms: number) {
  clock.passes(ms);
  for (let turn = 0; turn < 4; turn++) {
    await runInDurableObject(stub(object), (instance) => instance.alarm());
    await settle(object);
  }
}
const release = {
  on: "github.tagged",
  where: { subject: "shop" },
  runOn: "mac",
  handler: { kind: "command", run: "make release" },
  recipe: { repo: "shop", source: "acme/shop", name: "release" },
};
/** The objects of earlier tests. Their alarms are often due at once, and would ask the GitHub of the next test. */
const earlier: string[] = [];
async function seed(spec: object = {}, online = true) {
  for (const old of earlier.splice(0))
    await runInDurableObject(stub(old), async (instance, { storage }) => {
      await instance.backgroundDone();
      await storage.deleteAlarm();
    });
  const object = await seedMap();
  earlier.push(object);
  await addMachine(object, "mac");
  await inDb(object, (sql) =>
    putCard(
      sql,
      card("shop", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "777" } } }),
    ),
  );
  await setUp(object, online);
  const created = await op(object, ana, "subscriptions.create", { ...release, ...spec });
  expect(created.error?.message).toBeUndefined();
  await settle(object);
  github.calls.length = 0;
  return object;
}
async function sends(object: string, event: string, payload: object) {
  const body = JSON.stringify({
    repository: { id: 777, full_name: "acme/shop", owner: { login: "acme" } },
    ...payload,
  });
  const raw = new TextEncoder().encode(await webhookSecret(KEY));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const hash = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const response = await githubWebhook(
    new Request("https://kit.example.com/join/hooks/github", {
      method: "POST",
      body,
      headers: {
        "x-github-event": event,
        "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": `sha256=${[...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
      },
    }),
    { GITHUB_APP_KEY: KEY },
    stub(object),
  );
  expect(response.status).toBe(202);
  await settle(object);
  return ((await response.json()) as { data: { deliveries: number } }).data.deliveries;
}
const tag = (object: string, name = "v1", sha = SHA) =>
  sends(object, "push", { ref: `refs/tags/${name}`, after: "b".repeat(40), head_commit: { id: sha } });
const push = (object: string, branch = "main") =>
  sends(object, "push", { ref: `refs/heads/${branch}`, after: SHA, pusher: { name: "ann" } });

type Lease = { readonly deliveryId: string; readonly attempt: number };
const claim = async (object: string) => {
  const answer = await op(object, mac, "deliveries.claim", { pinnedRecipes: true });
  await settle(object);
  return answer.data?.["delivery"] as Lease | null;
};
async function complete(object: string, lease: Lease, end: object | number, printed?: Printed, by = mac) {
  const { data, error } = await op(object, by, "deliveries.complete", {
    deliveryId: lease.deliveryId,
    attempt: lease.attempt,
    outcome: typeof end === "number" ? { _tag: "exited", code: end, signal: null } : end,
    ...(printed && { printed }),
  });
  expect(error?.message).toBeUndefined();
  await settle(object);
  return data?.["status"];
}
/** "Run again" of a run. Answers the id of the new one. */
async function again(object: string, deliveryId: string) {
  const { data, error } = await op(object, ana, "deliveries.replay", { deliveryId });
  expect(error?.message).toBeUndefined();
  await settle(object);
  return data!["deliveryId"] as string;
}
async function stop(object: string, deliveryId: string) {
  expect(await op(object, ana, "deliveries.cancel", { deliveryId })).toMatchObject({ ok: true });
  await settle(object);
}
/** Somebody links the card to another repository. */
const relink = (sql: SqlStorage) =>
  putCard(
    sql,
    card("shop", { roomId: "team", capabilities: { repo: { repo: "acme/other", repoId: "778" } } }),
  );
/** Does `work` once, while GitHub hears a call that `during` takes. */
function meanwhile(during: (path: string, body: string) => boolean, work: () => Promise<unknown>) {
  let done = false;
  vi.stubGlobal("fetch", async (input: string, init: Init) => {
    if (!done && during(input, init.body ?? "")) {
      done = true;
      await work();
    }
    return github.fetch(input, init);
  });
  return () => done;
}
const deliveries = async (object: string) =>
  ((await op(object, ana, "deliveries.list", {})).data?.["deliveries"] ?? []) as {
    id: string;
    state: string;
    error: string | null;
    check?: { title: string; url?: string };
  }[];
const jobs = async (object: string) =>
  ((await op(object, ana, "jobs.list", { cardId: "shop" })).data?.["jobs"] ?? []) as {
    jobId: string;
    state: string;
    summary: string;
  }[];
const checksDue = (object: string) =>
  inDb(object, (sql) =>
    sql
      .exec<{ due: number | null }>("SELECT due FROM commit_checks")
      .toArray()
      .map(({ due }) => due),
  );

describe("the check of a commit", () => {
  it("goes from the webhook to the end of the run, with the log and the notes, in three calls", async () => {
    const object = await seed();
    expect(await tag(object)).toBe(1);
    expect(github.said).toEqual(["queued: Waits for a machine"]);
    const lease = (await claim(object))!;
    const notes = [
      { level: "failure" as const, path: "src/a.ts", startLine: 3, endLine: 3, message: "no such name" },
    ];
    expect(await complete(object, lease, 2, { log: "make\n```\nfailed", notes })).toBe("ok");
    expect(github.said).toEqual([
      "queued: Waits for a machine",
      "in_progress: Runs on our own machine",
      "failure: Failed with exit code 2",
    ]);
    const [check, ...more] = github.checks;
    expect(more).toEqual([]);
    expect(check).toMatchObject({
      name: "kitshn / release",
      // The commit behind the annotated tag, not the tag object.
      head_sha: SHA,
      details_url: `https://kit.example.com/#run/${lease.deliveryId}`,
      output: {
        text: "````text\nmake\n```\nfailed\n````",
        annotations: [{ path: "src/a.ts", start_line: 3, end_line: 3, annotation_level: "failure" }],
      },
    });
    expect(github.count(/check-runs/)).toBe(3);
    // One token serves them all, and no table holds what the run printed.
    expect(github.count(/access_tokens/)).toBe(1);
    const kept = await inDb(object, (sql) =>
      JSON.stringify([
        sql.exec("SELECT * FROM deliveries").toArray(),
        sql.exec("SELECT * FROM commit_checks").toArray(),
        sql.exec("SELECT * FROM jobs").toArray(),
      ]),
    );
    expect(kept).not.toContain("no such name");
    expect(await checksDue(object)).toEqual([null]);
    await passes(object, 60 * MINUTE);
    expect(github.count(/check-runs/)).toBe(3);
  });

  it.each([
    ["passes", 0, "success: Passed"],
    [
      "takes too long",
      { _tag: "exited", code: null, signal: "KILL", timedOut: true },
      "timed_out: Took too long",
    ],
    [
      "ends by a signal",
      { _tag: "exited", code: null, signal: "SEGV" },
      "failure: Stopped by the signal SEGV",
    ],
    ["finds no machine", 75, "cancelled: Not checked"],
  ])("tells a run that %s", async (_, end, says) => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, end);
    expect(github.said.at(-1)).toBe(says);
  });

  it("names its commit in the Job, but only to somebody who may see the commits of the app", async () => {
    const object = await seed();
    await push(object, "main");
    await tag(object);
    await claim(object);
    const viewer = (targetId: string, who = "bob") =>
      inDb(object, (sql) =>
        putWire(sql, wire(`see-${targetId}`, { who, targetKind: "card", targetId, level: "view" })),
      );
    await viewer("shop");
    /** Every read that gives a person a Job. */
    const seen = async (who: object) => {
      const list = await op(object, who, "jobs.list", { cardId: "shop" });
      const [job] = list.data!["jobs"] as { jobId: string; summary: string; builds?: object }[];
      expect(job!.summary).toBe("release");
      const one = await op(object, who, "jobs.get", { cardId: "shop", jobId: job!.jobId });
      expect(one.data).toEqual(job);
      const get = async (path: string) => {
        const answer = await send(object, who, path);
        expect(answer.status, path).toBe(200);
        return (await answer.json()) as Record<string, unknown>;
      };
      const history = await get("/api/history");
      const all = await get("/api/jobs");
      const ofCard = await get("/api/jobs?cardId=shop");
      const run = await get(`/api/jobs/run/${job!.jobId.replace(/_\d+$/, "")}`);
      const health = await op(object, who, "diagnostics.read", { cardId: "shop", changes: false });
      const jobsIn = (history["items"] as { kind: string; job: { builds?: object } }[]).filter(
        ({ kind }) => kind === "job",
      );
      const rows = [all, ofCard].flatMap((each) => each["jobs"] as { builds?: object }[]);
      expect([jobsIn.length, rows.length]).toEqual([1, 2]);
      for (const each of [...jobsIn.map((item) => item.job), ...rows])
        expect(each.builds).toEqual(job!.builds);
      expect((health.data!["jobs"] as object[]).length).toBe(1);
      const reads = { list, one, jobsIn, all, ofCard, run, jobs: health.data!["jobs"] };
      for (const [name, read] of Object.entries(reads)) {
        const text = JSON.stringify(read);
        // Only `builds` says it, and nobody reads the ID of the repository in a Job.
        if (job!.builds === undefined) expect(text, name).not.toMatch(new RegExp(`${SHA}|"v1"|builds`));
        expect(text, name).not.toMatch(/repoId|"777"/);
      }
      return job!.builds;
    };
    const builds = { sha: SHA, tag: "v1" };
    // The card has a link to the repository, so its viewers see the commits.
    expect([await seen(ana), await seen(bob)]).toEqual([builds, builds]);
    await inDb(object, (sql) => putCard(sql, card("shop", { roomId: "team" })));
    expect([await seen(ana), await seen(bob)]).toEqual([builds, undefined]);
    // Whoever sees a card of the repository sees them there anyway.
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("code", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "777" } } }),
      ),
    );
    expect(await seen(bob)).toBeUndefined();
    await viewer("code");
    expect(await seen(bob)).toEqual(builds);
  });

  it("says that the machine still gets the code, and why it gave the run back, also in the Job", async () => {
    const object = await seed();
    await tag(object);
    const { deliveryId, attempt } = (await claim(object))!;
    const beat = async (gettingCode?: boolean) => {
      const input = { deliveryId, attempt, ...(gettingCode !== undefined && { gettingCode }) };
      expect(await op(object, mac, "deliveries.heartbeat", input)).toMatchObject({ data: { status: "ok" } });
      await settle(object);
    };
    const calls = () => github.count(/check-runs/);
    await beat(true);
    expect(github.said.at(-1)).toBe("in_progress: Our own machine still gets the code");
    const before = calls();
    await beat();
    await beat(true);
    expect(calls()).toBe(before);
    await beat(false);
    expect(github.said.at(-1)).toBe("in_progress: Runs on our own machine");
    const shown = "The fetch of the repository stopped: no data came for 2 minutes.";
    const reason = "git fetch stopped on mac: no data came for 2 minutes";
    await complete(object, { deliveryId, attempt }, { _tag: "not-started", reason, shown });
    expect(github.said.at(-1)).toBe("failure: No machine could run it");
    expect(github.checks.at(-1)!.output.summary).toContain(`Our machines gave it back: ${shown}`);
    expect(github.checks.at(-1)!.output.summary).not.toMatch(/\bmac\b/);
    const [job] = await jobs(object);
    expect(job).toMatchObject({ state: "canceled", summary: `release: it did not start. ${shown}` });
  });

  it("says what a waiting run waits for, also when only that changes", async () => {
    const object = await seed({ catchUp: true });
    await tag(object);
    expect(github.said.at(-1)).toBe("queued: Waits for a machine");
    await claim(object);
    await tag(object, "v2", "b".repeat(40));
    expect(github.said.at(-1)).toBe("queued: Waits for a machine: all of them build something else");
    const writes = github.count(/check-runs/);
    await passes(object, 31_000);
    expect(github.count(/check-runs/)).toBe(writes);
    await runInDurableObject(stub(object), (instance) => void instance.online.delete("mac"));
    await passes(object, 2 * MINUTE);
    const { output } = github.checks.find((check) => check.head_sha === "b".repeat(40))!;
    expect(output.title).toBe("Waits for a machine: none is there");
    expect(JSON.stringify(output)).not.toMatch(/\bmac\b/);
  });

  it("plans after a turn of GitHub only what the next alarm does not cover", async () => {
    type Alarm = { alarmBy: number; scheduleAlarm(due: number | null): Promise<void> };
    /** The next alarm comes after `ms`. Answers how often the work made a whole plan, and when the alarm comes now. */
    const plansOf = async (object: string, ms: number, work: () => Promise<unknown>) => {
      const spy = await runInDurableObject(stub(object), async (instance, { storage }) => {
        const alarm = instance as unknown as Alarm;
        instance.alarmsByHand = true;
        await instance.backgroundDone();
        alarm.alarmBy = Date.now() + ms;
        await storage.setAlarm(alarm.alarmBy);
        return vi.spyOn(alarm, "scheduleAlarm");
      });
      await work();
      const plans = spy.mock.calls.length;
      spy.mockRestore();
      const at = await runInDurableObject(stub(object), (_, { storage }) => storage.getAlarm());
      return { plans, at: at! };
    };
    const object = await seed({ on: "github.pushed", recipe: undefined });
    await push(object);
    // GitHub hears of the start, and nothing else is due before the end of the lease.
    expect(await plansOf(object, MINUTE, () => claim(object))).toMatchObject({ plans: 0 });
    expect(github.said.at(-1)).toBe("in_progress: Runs on our own machine");
    expect(await checksDue(object)).toEqual([null]);

    const down = await seed({ on: "github.pushed", recipe: undefined });
    await push(down);
    github.down = true;
    // It hears nothing, and the next try comes before the end of the lease.
    const { plans, at } = await plansOf(down, 1.8 * MINUTE, () => claim(down));
    const [next] = await checksDue(down);
    expect(next! - Date.now()).toBeLessThan(MINUTE);
    expect(plans).toBe(1);
    expect(at).toBeLessThanOrEqual(next!);
    github.down = false;

    // A turn that ends the run of GitHub Actions can make more due than its own next look.
    const away = await seed({ fallback: "build.yml" }, false);
    await tag(away);
    await passes(away, MINUTE);
    expect(await deliveries(away)).toMatchObject([{ state: "leased" }]);
    github.end("success");
    await inDb(away, (sql) => sql.exec("UPDATE commit_checks SET due = 0"));
    expect((await plansOf(away, MINUTE, () => claim(away))).plans).toBe(1);
    expect(await deliveries(away)).toMatchObject([{ state: "succeeded" }]);
  });

  it("wakes at midnight for what waits where a turn of GitHub writes the last rows of the day", async () => {
    const object = await seed({ on: "github.pushed", recipe: undefined, concurrency: { mode: "queue" } });
    await push(object);
    const first = (await claim(object))!;
    await sends(object, "push", { ref: "refs/heads/main", after: "c".repeat(40), pusher: { name: "ann" } });
    await complete(object, first, 0);
    // The one that waits has no check, as a run of any other event.
    await inDb(object, (sql) => sql.exec("DELETE FROM commit_checks WHERE run <> ?", first.deliveryId));
    const midnight = Math.ceil(Date.now() / (24 * 60 * MINUTE)) * 24 * 60 * MINUTE;
    clock.passes(midnight - Date.now() - 30 * MINUTE);
    const alarm = await runInDurableObject(stub(object), async (instance, { storage }) => {
      const kitshn = instance as unknown as { alarmBy: number; notifyEnded(): void };
      instance.alarmsByHand = true;
      kitshn.alarmBy = midnight + 30 * MINUTE;
      await storage.setAlarm(kitshn.alarmBy);
      storage.sql.exec("UPDATE commit_checks SET due = 0, record = json_remove(record, '$.said')");
      const day = new Date(Date.now()).toISOString().slice(0, 10);
      storage.sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
        `event_rows:${day}`,
        String(EVENT_ROWS_PER_DAY - 2),
      );
      kitshn.notifyEnded();
      await instance.backgroundDone();
      return storage.getAlarm();
    });
    expect(alarm).toBeLessThanOrEqual(midnight);
  });

  it("wakes at midnight for what waits where a claim writes the last rows of the day", async () => {
    const midnight = Math.ceil(Date.now() / (24 * 60 * MINUTE)) * 24 * 60 * MINUTE;
    clock.passes(midnight - Date.now() - 45_000);
    const object = await seed({ on: "github.pushed", recipe: undefined, concurrency: { mode: "queue" } });
    await push(object);
    await sends(object, "push", { ref: "refs/heads/main", after: "c".repeat(40), pusher: { name: "ann" } });
    await runInDurableObject(stub(object), async (instance, { storage }) => {
      const kitshn = instance as unknown as { alarmBy: number };
      instance.alarmsByHand = true;
      storage.sql.exec("DELETE FROM commit_checks");
      const day = new Date(Date.now()).toISOString().slice(0, 10);
      storage.sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
        `event_rows:${day}`,
        String(EVENT_ROWS_PER_DAY - 1),
      );
      // It comes before the lease ends, and after midnight.
      kitshn.alarmBy = midnight + 45_000;
      await storage.setAlarm(kitshn.alarmBy);
    });
    expect((await claim(object))?.attempt).toBe(1);
    const alarm = await runInDurableObject(stub(object), (_, { storage }) => storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(midnight);
  });

  it("ends a lease on time however the alarm stood before the claim, also when kitshn stops right after it", async () => {
    type Alarm = { alarmBy: number; scheduleAlarm(due: number | null): Promise<void> };
    const before: Record<string, (alarm: Alarm, storage: DurableObjectStorage) => Promise<void>> = {
      "no alarm": async (alarm, storage) => {
        alarm.alarmBy = Infinity;
        await storage.deleteAlarm();
      },
      "a later one": async (alarm, storage) => {
        alarm.alarmBy = Date.now() + 60 * MINUTE;
        await storage.setAlarm(alarm.alarmBy);
      },
      "one before the end of the lease": async (alarm, storage) => {
        alarm.alarmBy = Date.now() + MINUTE;
        await storage.setAlarm(alarm.alarmBy);
      },
      "one that got lost": async (alarm, storage) => {
        alarm.alarmBy = Date.now() + MINUTE;
        await storage.deleteAlarm();
      },
      "one that is later than kitshn thinks": async (alarm, storage) => {
        alarm.alarmBy = Date.now() + MINUTE;
        await storage.setAlarm(Date.now() + 60 * MINUTE);
      },
      "one that runs now": async (alarm, storage) => {
        alarm.alarmBy = Date.now();
        await storage.deleteAlarm();
      },
    };
    for (const [name, set] of Object.entries(before)) {
      const object = await seed({ on: "github.pushed", recipe: undefined });
      await push(object);
      const spy = await runInDurableObject(stub(object), async (instance, { storage }) => {
        const alarm = instance as unknown as Alarm;
        instance.alarmsByHand = true;
        await set(alarm, storage);
        // Only the call itself counts, and not what GitHub's turn plans after it.
        instance.app = null as never;
        return { plans: vi.spyOn(alarm, "scheduleAlarm"), looks: vi.spyOn(storage, "getAlarm") };
      });
      expect((await claim(object))?.attempt, name).toBe(1);
      expect(spy.plans.mock.calls.length, name).toBe(name === "one before the end of the lease" ? 0 : 1);
      // Where kitshn knows no alarm in time, it plans before it waits for anything, so a stop in between loses nothing.
      const knows = [
        "one before the end of the lease",
        "one that got lost",
        "one that is later than kitshn thinks",
      ];
      expect(spy.plans.mock.calls.length + (knows.includes(name) ? 1 : 0), name).toBe(
        spy.looks.mock.calls.length,
      );
      spy.plans.mockRestore();
      spy.looks.mockRestore();
      const lease = () =>
        runInDurableObject(stub(object), async (_, { storage }) => ({
          ...storage.sql
            .exec<{ state: string; end: number }>("SELECT state, lease_until AS end FROM deliveries")
            .one(),
          alarm: await storage.getAlarm(),
        }));
      const { state, end, alarm } = await lease();
      expect(state, name).toBe("leased");
      expect(alarm, name).not.toBeNull();
      expect(alarm!, name).toBeLessThanOrEqual(end);
      // kitshn stops. Only its alarms go on, each when it is due, until the lease has ended.
      await restart(object, false);
      await runInDurableObject(stub(object), (instance) => void (instance.alarmsByHand = true));
      for (let turn = 0; turn < 6 && (await lease()).state === "leased"; turn++) {
        const next = (await lease()).alarm;
        expect(next, name).not.toBeNull();
        clock.passes(Math.max(0, next! - Date.now()) + 1);
        await runInDurableObject(stub(object), async (instance, { storage }) => {
          await storage.deleteAlarm();
          await instance.ring();
        });
        await settle(object);
      }
      expect((await lease()).state, name).not.toBe("leased");
      expect(Date.now() - end, name).toBeLessThan(2 * MINUTE);
    }
  });

  it("reads none of the runs that ended for the builds that wait", async () => {
    const object = await seed({ on: "github.pushed", concurrency: { mode: "queue" }, recipe: undefined });
    const shas = ["1", "2", "3", "4", "5"].map((each) => each.repeat(40));
    const pushes = (sha: string) =>
      sends(object, "push", { ref: "refs/heads/main", after: sha, pusher: { name: "ann" } });
    await inDb(object, (sql) => {
      sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 400)
         INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, target, place_id, attempt,
           created_at, updated_at)
         SELECT 'old' || i, s.id, 'x', 'e' || i, '{}', 'succeeded', 'machine', 'mac', 1, ?1 + i, ?1 + i
           FROM n, event_subscriptions s`,
        Date.now() - 24 * 60 * MINUTE,
      );
      const record = JSON.stringify({ sha: shas[0] });
      sql.exec(
        "INSERT OR REPLACE INTO commit_checks (run, record) SELECT id, ? FROM deliveries WHERE id GLOB 'old*'",
        record,
      );
    });
    const rows = (run: () => Promise<unknown>) =>
      runInDurableObject(stub(object), async (instance) => {
        const { usage } = instance as unknown as { readonly usage: UsageMeter };
        const before = usage.peek().total[1]!;
        await run();
        return usage.peek().total[1]! - before;
      });
    await pushes(shas[0]!);
    await claim(object);
    expect(await rows(() => pushes(shas[1]!))).toBeLessThan(250);
    for (const sha of shas.slice(2)) await pushes(sha);
    expect(github.said.at(-1)).toBe("queued: Waits for a machine: all of them build something else");
    // Four runs wait. Each of them asks which machines are busy.
    expect(await rows(() => passes(object, 61_000))).toBeLessThan(500);

    await inDb(object, (sql) => {
      const [oldest] = sql.exec<{ id: string }>("SELECT id FROM deliveries WHERE state = 'leased'").toArray();
      const busy = { text: BUSY_MACHINES, values: [], answer: [{ place_id: "mac" }] };
      const newer = { text: NEWER_CHECK, values: [oldest!.id, shas[1]!], answer: [{ 1: 1 }] };
      const questions = [
        { ...busy, plan: "deliveries USING INDEX deliveries_lease" },
        { ...newer, plan: "d USING COVERING INDEX deliveries_newest (subscription_id=? AND created_at>?)" },
      ];
      for (const known of ["no statistics", "statistics"]) {
        if (known === "statistics") {
          sql.exec("ANALYZE");
          expect(sql.exec("SELECT 1 FROM sqlite_stat1 WHERE tbl = 'deliveries'").toArray()).not.toEqual([]);
        }
        for (const { text, values, answer, plan } of questions) {
          const details = sql
            .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + text, ...values)
            .toArray()
            .map(({ detail }) => detail);
          expect(details.join(" | "), known).toContain(plan);
          const meter = trackSql(sql);
          expect(meter.sql.exec(text, ...values).toArray(), known).toEqual(answer);
          // The plan reads the same with the wrong one of two bounds, so the rows count too.
          expect(meter.cost().rowsRead, known).toBeLessThanOrEqual(10);
        }
      }
    });
  });

  it("says why no machine built it, and names none", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    await complete(object, lease, { _tag: "exited", code: 75, signal: null, why: "on battery." });
    expect(github.said.at(-1)).toBe("cancelled: Not checked");
    expect(github.checks.at(-1)!.output.summary).toContain(
      "Our machines gave it back: on battery. It has no fallback.",
    );
    expect(github.checks.at(-1)!.output.summary).not.toContain("m-a");
  });

  it("shows nothing of a machine that gave it back when the last one printed nothing", async () => {
    const object = await seed();
    await addMachine(object, "pi");
    await runInDurableObject(stub(object), (instance) => instance.online.add("pi"));
    const { data: listed } = await op(object, ana, "subscriptions.list", {});
    const [{ id: subscriptionId }] = listed!["subscriptions"] as [{ id: string }];
    const both = { subscriptionId, spec: { ...release, runOn: ["mac", "pi"] } };
    expect(await op(object, ana, "subscriptions.update", both)).toMatchObject({ ok: true });
    await tag(object);
    const note = { level: "failure", path: "a.ts", startLine: 1, endLine: 1, message: "of mac" } as const;
    const back = { _tag: "exited", code: 75, signal: null, why: "on battery" };
    await complete(object, (await claim(object))!, back, { log: "of mac", notes: [note] });
    const pi = { verifier: "place", externalId: "pi" };
    const { data } = await op(object, pi, "deliveries.claim", { pinnedRecipes: true });
    const { deliveryId, attempt } = data!["delivery"] as Lease;
    const outcome = { _tag: "not-started", reason: "No disk." };
    expect(await op(object, pi, "deliveries.complete", { deliveryId, attempt, outcome })).toMatchObject({
      ok: true,
    });
    await settle(object);
    expect(github.said.at(-1)).toBe("failure: No machine could run it");
    expect(github.checks.at(-1)!.output).not.toHaveProperty("annotations");
    expect(JSON.stringify(github.checks.at(-1)!.output)).not.toContain("of mac");
  });

  it("links the release of its files, and is red when they are not in it", async () => {
    const object = await seed({ files: ["*.dmg"] });
    const url = "https://github.com/acme/shop/releases/tag/v1";
    const passes = { _tag: "exited", code: 0, signal: null };
    const ends = async (release: object) => {
      await tag(object);
      await complete(object, (await claim(object))!, { ...passes, release });
      return github.checks.at(-1)!.output.summary;
    };
    expect(await ends({ url, files: [{ name: "app.dmg", size: 4 }] })).toContain(`(${url})`);
    expect(github.said.at(-1)).toBe("success: Passed");
    const problem = "The build passed, but *.dmg found no file.";
    expect(await ends({ problem })).toContain(problem);
    expect(github.said.at(-1)).toBe("failure: Passed, but its files are not in the release");
    // The reason of kitshn itself can name a card.
    const inside = "The build passed, but kitshn got no token for its release: The card shop is gone.";
    expect(await ends({ problem: inside })).toContain("reads the reason there");
    expect(JSON.stringify(github.checks)).not.toContain("The card shop");
  });

  it("names nothing of ours to everybody who sees the commit", async () => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, {
      _tag: "term",
      reason: "The vault keys is locked on mac",
    });
    expect(github.said.at(-1)).toBe("failure: It did not start");
    expect(JSON.stringify(github.checks)).not.toMatch(/vault keys|\bmac\b|ana|Secret Team/);
    expect(await deliveries(object)).toMatchObject([
      { error: expect.stringContaining("The vault keys"), check: { title: "It did not start" } },
    ]);
  });

  it("is cancelled when somebody stops the run, and when its card goes", async () => {
    const object = await seed();
    await tag(object);
    const { deliveryId } = (await claim(object))!;
    expect(await op(object, ana, "deliveries.cancel", { deliveryId })).toMatchObject({ ok: true });
    await settle(object);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    await tag(object);
    await inDb(object, (sql) => sql.exec("DELETE FROM cards WHERE id = 'shop'"));
    await passes(object, 0);
    expect(github.said.slice(-2)).toEqual(["queued: Waits for a machine", "cancelled: Cancelled"]);
    expect(await checksDue(object)).toHaveLength(0);
  });

  it("keeps the end of a run whose delivery went after a week", async () => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, 0);
    await passes(object, 8 * 24 * 60 * MINUTE);
    expect(await deliveries(object)).toEqual([]);
    expect(github.said.at(-1)).toBe("success: Passed");
    expect(await checksDue(object)).toEqual([]);
  });

  it("comes later when GitHub is down, with only the newest state", async () => {
    const object = await seed();
    github.down = true;
    await tag(object);
    const lease = (await claim(object))!;
    await complete(object, lease, 0);
    expect(github.said).toEqual([]);
    await restart(object);
    github.down = false;
    const due = await runInDurableObject(stub(object), (instance, { storage }) =>
      instance["nextAlarm"](storage.sql, Date.now(), null),
    );
    expect(due! - Date.now()).toBeLessThanOrEqual(2 * MINUTE);
    await passes(object, 5 * MINUTE);
    expect(github.said).toEqual(["success: Passed"]);
  });

  it("writes no second check after a lost answer, also when the object stopped", async () => {
    const object = await seed();
    github.loses = /POST .*check-runs/;
    await tag(object);
    expect(github.checks).toHaveLength(1);
    await restart(object);
    await complete(object, (await claim(object))!, 0);
    await passes(object, 5 * MINUTE);
    expect(github.checks).toHaveLength(1);
    expect(github.said.at(-1)).toBe("success: Passed");
  });

  it("does not repeat an end whose answer got lost", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    github.loses = /PATCH .*check-runs/;
    await complete(object, lease, 1);
    await passes(object, 5 * MINUTE);
    expect(github.said.filter((line) => line.startsWith("failure"))).toHaveLength(1);
    expect(await checksDue(object)).toEqual([null]);
  });

  it("goes on without the permission to write checks", async () => {
    const object = await seed();
    github.refuses = { path: /access_tokens/, status: 422, message: "no checks" };
    await tag(object);
    const lease = (await claim(object))!;
    expect(await complete(object, lease, 0)).toBe("ok");
    expect(await deliveries(object)).toMatchObject([{ state: "succeeded" }]);
    expect(github.checks).toEqual([]);
    expect(await checksDue(object)).toEqual([null]);
  });

  it("shows why a build failed, in its own words, above its log", async () => {
    const object = await seed();
    await tag(object);
    const why = "These parts failed: edge. Failed tests: src/a.test.ts > one";
    await complete(object, (await claim(object))!, { _tag: "exited", code: 1, signal: null, why });
    expect(github.said.at(-1)).toBe("failure: Failed with exit code 1");
    expect(github.checks.at(-1)!.output.summary).toMatch(new RegExp(`^${why}\\n\\n\\[The whole log\\]`));
  });

  it("ends without the notes when GitHub refuses them", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    const answer = github.fetch;
    vi.stubGlobal("fetch", async (input: string, init: Init) =>
      init.body?.includes("annotations")
        ? Response.json({ message: "Invalid request" }, { status: 422 })
        : answer(input, init),
    );
    const note = { level: "failure" as const, path: "a.ts", startLine: 1, endLine: 1, message: "x" };
    await complete(object, lease, 1, { log: "x", notes: [note] });
    expect(github.said.at(-1)).toBe("failure: Failed with exit code 1");
  });

  it("leads from its link to the log of the run, for whoever sees the card", async () => {
    const object = await seed();
    await tag(object);
    const [run] = await deliveries(object);
    const find = async (who = ana) => {
      const response = await send(object, who, `/api/jobs/run/${run!.id}`);
      return response.status === 200 ? await response.json() : response.status;
    };
    expect(await find()).toEqual({ cardId: "shop", jobId: null });
    await claim(object);
    expect(await find()).toEqual({ cardId: "shop", jobId: `${run!.id}_1` });
    expect(await find(bob)).toBe(404);
    expect((await send(object, ana, "/api/jobs/run/nope")).status).toBe(404);
  });

  it("is a new check when the run starts again: from GitHub, and for whoever controls the card", async () => {
    const object = await seed();
    await tag(object);
    const first = (await claim(object))!;
    await complete(object, first, 1);
    const [check] = github.checks;
    const rerun = (more: object = {}) =>
      sends(object, "check_run", {
        action: "rerequested",
        check_run: { external_id: check!.external_id, head_sha: SHA, ...more },
      });
    // Another repo cannot name the run, and neither can another check.
    expect(
      await sends(object, "check_run", {
        action: "rerequested",
        check_run: { external_id: check!.external_id, head_sha: SHA },
        repository: { id: 778, full_name: "acme/other", owner: { login: "acme" } },
      }),
    ).toBe(0);
    expect(await rerun({ external_id: "x" })).toBe(0);
    expect(await rerun()).toBe(1);
    expect(github.checks).toHaveLength(2);
    const second = (await claim(object))!;
    expect(second.deliveryId).not.toBe(first.deliveryId);
    expect(github.checks.map((each) => each.external_id)).toEqual([first.deliveryId, second.deliveryId]);
    // It runs already.
    expect(await rerun({ external_id: second.deliveryId })).toBe(0);
    await complete(object, second, 0);
    expect(github.said.at(-1)).toBe("success: Passed");
    // The link of each check leads to its own log.
    for (const { deliveryId } of [first, second]) {
      const log = await send(object, ana, `/api/jobs/run/${deliveryId}`);
      expect(await log.json()).toEqual({ cardId: "shop", jobId: `${deliveryId}_1` });
    }
    // "Re-run all".
    expect(
      await sends(object, "check_suite", { action: "rerequested", check_suite: { head_sha: SHA } }),
    ).toBe(1);
    await complete(object, (await claim(object))!, 0);
    const replay = () => op(object, bob, "deliveries.replay", { deliveryId: first.deliveryId });
    expect((await replay()).ok).toBe(false);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", { targetKind: "card", targetId: "shop", who: "bob" })),
    );
    expect((await replay()).error?.message).toBeUndefined();
    await settle(object);
    expect(github.checks).toHaveLength(4);
  });

  it("starts one run for a webhook that comes twice, also when the first run ended already", async () => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, 0);
    const check = github.checks[0]!.external_id;
    const fact = {
      kind: "again",
      repo: "acme/shop",
      owner: "acme",
      repoId: "777",
      sha: SHA,
      check,
    } as const;
    const id = crypto.randomUUID();
    const comes = async () => {
      const { deliveries: started } = await stub(object).githubWebhook(id, fact);
      await settle(object);
      return started;
    };
    expect(await comes()).toBe(1);
    await complete(object, (await claim(object))!, 1);
    expect(await comes()).toBe(0);
  });

  it("is not checked when no machine is there for the run that a person starts on GitHub", async () => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, 0);
    await restart(object, false);
    const rerun = { action: "rerequested", check_suite: { head_sha: SHA } };
    expect(await sends(object, "check_suite", rerun)).toBe(1);
    expect(github.checks.map(({ conclusion }) => conclusion)).toEqual(["success", "cancelled"]);
    expect(github.said.at(-1)).toBe("cancelled: Not checked");
  });

  it("starts with Re-run all only the runs that showed a check", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-shop", { who: "bob", targetKind: "card", targetId: "shop", level: "use" }));
      putWire(
        sql,
        wire("w-mac", {
          who: "bob",
          targetKind: "card",
          targetId: "mac",
          level: "control",
          ops: ["events.run"],
        }),
      );
    });
    const spec = { ...release, recipe: { ...release.recipe, name: "private" } };
    expect((await op(object, bob, "subscriptions.create", spec)).error?.message).toBeUndefined();
    expect(await tag(object)).toBe(2);
    for (let run = 0; run < 2; run++) await complete(object, (await claim(object))!, 0);
    expect(github.checks.map(({ name }) => name)).toEqual(["kitshn / release"]);
    const rerun = { action: "rerequested", check_suite: { head_sha: SHA } };
    expect(await sends(object, "check_suite", rerun)).toBe(1);
  });

  it("keeps the end of the first run when its answer got lost and the run starts again", async () => {
    const object = await seed();
    await tag(object);
    const first = (await claim(object))!;
    github.loses = /PATCH .*check-runs/;
    await complete(object, first, 0, { log: "FIRST", notes: [] });
    expect(github.said.at(-1)).toBe("success: Passed");
    await again(object, first.deliveryId);
    const second = (await claim(object))!;
    // The machine repeats the end of the first run, whose answer got lost too.
    await complete(object, first, 0, { log: "FIRST", notes: [] });
    await complete(object, second, { _tag: "term", reason: "checkout failed" });
    expect(github.checks.map(({ conclusion }) => conclusion)).toEqual(["success", "failure"]);
    expect(github.checks[1]!.output.text).toBeUndefined();
    await passes(object, MINUTE);
    await complete(object, first, 0, { log: "FIRST", notes: [] });
    expect(await runInDurableObject(stub(object), (instance) => instance["printed"].size)).toBe(0);
  });

  it("writes no first check of an older run above the one of a newer run", async () => {
    const object = await seed();
    github.down = true;
    await tag(object);
    const first = (await claim(object))!;
    await complete(object, first, 0);
    github.down = false;
    const second = await again(object, first.deliveryId);
    await complete(object, (await claim(object))!, 1);
    for (let looks = 0; looks < 3; looks++) await passes(object, 5 * MINUTE);
    expect(github.checks).toMatchObject([{ external_id: second, conclusion: "failure" }]);
    expect(await checksDue(object)).toEqual([null, null]);
    // Also not when its delivery goes after a week.
    await passes(object, 8 * 24 * 60 * MINUTE);
    expect(github.checks).toHaveLength(1);
  });

  it("writes the check of an app although a build of the same name in another app came later", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("docs", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "777" } } }),
      ),
    );
    const docs = { ...release, where: { subject: "docs" }, recipe: { ...release.recipe, repo: "docs" } };
    expect((await op(object, ana, "subscriptions.create", docs)).error?.message).toBeUndefined();
    github.down = true;
    await tag(object);
    await inDb(object, (sql) =>
      sql.exec("UPDATE deliveries SET created_at = created_at + 1 WHERE event ->> '$.subject' = 'docs'"),
    );
    github.down = false;
    for (let looks = 0; looks < 2; looks++) await passes(object, 5 * MINUTE);
    expect(github.checks.map(({ name }) => name)).toEqual(["kitshn / release", "kitshn / release"]);
  });

  it("starts with Re-run all no run whose check GitHub refused", async () => {
    const object = await seed();
    github.refuses = { path: /POST .*check-runs/, status: 403, message: "refused" };
    await tag(object);
    await complete(object, (await claim(object))!, 0);
    github.refuses = null;
    const rerun = { action: "rerequested", check_suite: { head_sha: SHA } };
    expect(await sends(object, "check_suite", rerun)).toBe(0);
  });

  it("starts no other handler that took the place of the build", async () => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, 0);
    const { subscription_id: subscriptionId } = await inDb(object, (sql) =>
      sql.exec<{ subscription_id: string }>("SELECT subscription_id FROM deliveries").one(),
    );
    const handler = { kind: "op", op: "sites.read", input: { cardId: "notes" } };
    const spec = { on: "github.tagged", where: { subject: "shop" }, handler };
    const { error } = await op(object, ana, "subscriptions.update", { subscriptionId, spec });
    expect(error?.message).toBeUndefined();
    const check = { external_id: github.checks[0]!.external_id, head_sha: SHA };
    expect(await sends(object, "check_run", { action: "rerequested", check_run: check })).toBe(0);
  });

  it("stops without a second try when GitHub refuses the check itself, and keeps no claim of a call", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    github.refuses = {
      path: /PATCH .*check-runs/,
      status: 403,
      message: "Resource not accessible by integration",
    };
    const calls = github.count(/check-runs/);
    await complete(object, lease, 0, { log: "done", notes: [] });
    expect(github.count(/check-runs/) - calls).toBe(1);
    const [record] = await inDb(object, (sql) =>
      sql
        .exec<{ record: string }>("SELECT record FROM commit_checks")
        .toArray()
        .map((row) => row.record),
    );
    expect(JSON.parse(record!)).not.toHaveProperty("sent");
    expect(await checksDue(object)).toEqual([null]);
  });

  it("goes with a run of before the checks, which never had one", async () => {
    const object = await seed({ fallback: "build.yml" });
    await tag(object);
    const first = (await claim(object))!;
    await complete(object, first, 1);
    await inDb(object, (sql) => void sql.exec("DELETE FROM commit_checks"));
    await restart(object, false);
    await again(object, first.deliveryId);
    expect(github.runs).toHaveLength(1);
    expect(github.said.at(-1)).toMatch(/^in_progress/);
  });
});

it("tells whoever waits for a failed build which one it was, and the commit only to those who may see it", async () => {
  const object = await seed();
  const after = { on: "job.ended", where: { subject: "shop", match: { state: "failed", name: "release" } } };
  const handler = {
    kind: "op",
    op: "files.delete",
    input: { cardId: "x-{event.sha}-{event.tag}-{event.pr}", path: null },
  };
  expect(await op(object, ana, "subscriptions.create", { ...after, handler })).toMatchObject({ ok: true });
  await inDb(object, (sql) => {
    // The app came from its repository, and nobody linked it.
    putCard(
      sql,
      card("shop", {
        roomId: "team",
        capabilities: { workload: { driver: "cf-worker", repoId: "777", appKey: "app" } },
      }),
    );
    putWire(sql, wire("w-bob", { targetKind: "card", targetId: "shop", who: "bob", level: "view" }));
  });
  const other = { ...after, where: { subject: "shop", match: { state: "failed" } }, handler };
  expect((await op(object, bob, "subscriptions.create", other)).error?.message).toBeUndefined();
  const guess = { ...other, where: { subject: "shop", match: { tag: "v*" } } };
  expect((await op(object, bob, "subscriptions.create", guess)).error?.message).toBeUndefined();
  await inDb(object, (sql) =>
    putCard(
      sql,
      card("shop", {
        roomId: "team",
        capabilities: {
          workload: { driver: "cf-worker", repoId: "777", appKey: "app" },
          repo: { repo: "acme/shop", repoId: "777" },
        },
      }),
    ),
  );
  await tag(object);
  const lease = (await claim(object))!;
  await inDb(object, (sql) =>
    putCard(
      sql,
      card("shop", {
        roomId: "team",
        capabilities: { workload: { driver: "cf-worker", repoId: "777", appKey: "app" } },
      }),
    ),
  );
  await complete(object, lease, 2);
  const seen = await inDb(object, (sql) =>
    sql
      .exec<{ owner: string; data: string }>(
        `SELECT s.owner, json_extract(d.event, '$.data') AS data FROM deliveries d
         JOIN event_subscriptions s ON s.id = d.subscription_id WHERE s.event_type = 'job.ended' ORDER BY s.owner`,
      )
      .toArray()
      .map(({ owner, data }) => [owner, JSON.parse(data) as Record<string, unknown>] as const),
  );
  const build = { state: "failed", exitCode: 2, name: "release" };
  expect(seen).toEqual([
    ["ana", expect.objectContaining({ ...build, sha: SHA, tag: "v1" })],
    ["bob", expect.objectContaining(build)],
  ]);
  expect(Object.keys(seen[1]![1]).filter((key) => ["sha", "tag", "branch", "pr"].includes(key))).toEqual([]);
  // The op took both fields, and nothing for the one that a tag does not have.
  expect((await deliveries(object)).map(({ error }) => error)).toContainEqual(
    expect.stringContaining(`x-${SHA}-v1-`),
  );
});

describe("a build that runs once at a time on each machine", () => {
  const HOUR = 60 * MINUTE;
  const ONCE = {
    on: "github.pr_synced",
    concurrency: { mode: "cancel-previous", key: "pr", perMachine: 1 },
    startTimeout: 2 * HOUR,
  };
  const pi = { verifier: "place", externalId: "pi" };
  const shaOf = (pr: number, commit: number) => `${pr}${commit}`.padStart(40, "0");
  const pr = (object: string, number: number, commit = 1) =>
    sends(object, "pull_request", {
      action: commit === 1 ? "opened" : "synchronize",
      number,
      sender: { login: "ann", id: 98 },
      pull_request: {
        number,
        title: "Change",
        draft: false,
        user: { login: "ann" },
        base: { ref: "main" },
        head: { ref: `b${number}`, sha: shaOf(number, commit), repo: { id: 777 } },
      },
    });
  const claims = async (object: string, by = mac) => {
    const answer = await op(object, by, "deliveries.claim", { pinnedRecipes: true });
    await settle(object);
    const delivery = answer.data?.["delivery"] as (Lease & { event: { data: { headSha: string } } }) | null;
    return delivery;
  };
  const checkOf = (sha: string) => github.checks.findLast((check) => check.head_sha === sha)!;
  const both = async (object: string, spec: object = ONCE) => {
    await addMachine(object, "pi");
    await runInDurableObject(stub(object), (instance) => instance.online.add("pi"));
    const { data } = await op(object, ana, "subscriptions.list", {});
    const [{ id: subscriptionId }] = data!["subscriptions"] as [{ id: string }];
    const next = { subscriptionId, spec: { ...release, ...spec, runOn: ["mac", "pi"] } };
    expect(await op(object, ana, "subscriptions.update", next)).toMatchObject({ ok: true });
  };

  it("runs the next pull request after this one, and says meanwhile what it waits for", async () => {
    const object = await seed(ONCE);
    await pr(object, 1);
    const first = (await claims(object))!;
    await pr(object, 2);
    expect(await claims(object)).toBeNull();
    const { status, output } = checkOf(shaOf(2, 1));
    expect([status, output.title]).toEqual(["queued", "Waits for a machine: others of this check go first"]);
    expect(output.summary).toMatch(
      /^Each machine already runs as many .*`concurrency\.perMachine`\)\. It waits until .* UTC at the latest \(`startTimeout`\)\./,
    );
    await complete(object, first, 0);
    const second = (await claims(object))!;
    expect(second.event.data.headSha).toBe(shaOf(2, 1));
    await complete(object, second, 1);
    expect(checkOf(shaOf(1, 1)).conclusion).toBe("success");
    expect(checkOf(shaOf(2, 1)).conclusion).toBe("failure");
  });

  it("starts two at once without the setting", async () => {
    const object = await seed({ ...ONCE, concurrency: { mode: "cancel-previous", key: "pr" } });
    await pr(object, 1);
    await pr(object, 2);
    expect([await claims(object), await claims(object)]).not.toContain(null);
  });

  it("builds only the newest commit of a pull request that waits", async () => {
    const object = await seed(ONCE);
    await pr(object, 1);
    const first = (await claims(object))!;
    await pr(object, 2);
    await pr(object, 2, 2);
    expect(checkOf(shaOf(2, 1)).conclusion).toBe("cancelled");
    expect(checkOf(shaOf(1, 1)).status).toBe("in_progress");
    await complete(object, first, 0);
    expect((await claims(object))!.event.data.headSha).toBe(shaOf(2, 2));
    expect(await claims(object)).toBeNull();
  });

  it("waits until the machine says that a stopped run is gone, or its lease would have ended", async () => {
    for (const says of [true, false]) {
      const object = await seed(ONCE);
      await pr(object, 1);
      const { deliveryId, attempt } = (await claims(object))!;
      await pr(object, 1, 2);
      expect(await claims(object)).toBeNull();
      if (says) await op(object, mac, "deliveries.stopped", { deliveryId, attempt });
      else await passes(object, 3 * MINUTE);
      expect((await claims(object))!.event.data.headSha).toBe(shaOf(1, 2));
    }
  });

  it("goes to another machine that has room, whichever comes first", async () => {
    const object = await seed(ONCE);
    await both(object);
    await pr(object, 1);
    expect(await claims(object, pi)).toBeNull();
    const first = (await claims(object))!;
    await pr(object, 2);
    await pr(object, 3);
    expect(await claims(object)).toBeNull();
    expect((await claims(object, pi))!.event.data.headSha).toBe(shaOf(2, 1));
    expect(await claims(object, pi)).toBeNull();
    await complete(object, first, 0);
    expect((await claims(object))!.event.data.headSha).toBe(shaOf(3, 1));
  });

  it("waits for a machine that has no room after another one gave it back", async () => {
    const object = await seed(ONCE);
    await both(object);
    await pr(object, 1);
    const first = (await claims(object))!;
    await pr(object, 2);
    expect(await complete(object, (await claims(object, pi))!, 75, undefined, pi)).toBe("ok");
    await passes(object, MINUTE);
    expect(checkOf(shaOf(2, 1)).output.title).toMatch(/^Waits for the next machine: others/);
    await op(object, mac, "deliveries.heartbeat", { deliveryId: first.deliveryId, attempt: first.attempt });
    expect(await claims(object)).toBeNull();
    expect(await complete(object, first, 0)).toBe("ok");
    expect((await claims(object))!.event.data.headSha).toBe(shaOf(2, 1));
  });

  it("ends as not checked after the longest time, says how long that was, and costs few rows until then", async () => {
    const written = (object: string) =>
      inDb(object, (sql) =>
        Number(
          sql
            .exec<{ v: number }>("SELECT sum(value) AS v FROM meta WHERE key LIKE 'event_rows:%'")
            .toArray()[0]!.v,
        ),
      );
    /** What two hours cost while the first run goes on. */
    const twoHours = async (waits: boolean) => {
      const object = await seed(ONCE);
      await pr(object, 1);
      const { deliveryId, attempt } = (await claims(object))!;
      if (waits) await pr(object, 2);
      const beat = async () => {
        await op(object, mac, "deliveries.heartbeat", { deliveryId, attempt });
        await passes(object, MINUTE);
      };
      const before = await written(object);
      for (let minute = 1; minute < 120; minute++) await beat();
      const rows = (await written(object)) - before;
      if (waits) expect(checkOf(shaOf(2, 1)).status).toBe("queued");
      for (let minute = 0; minute < 3; minute++) await beat();
      return rows;
    };
    const alone = await twoHours(false);
    const rows = (await twoHours(true)) - alone;
    // A lease costs three rows each minute.
    expect(alone).toBeGreaterThan(300);
    expect(rows).toBeLessThanOrEqual(20);
    const { conclusion, output } = checkOf(shaOf(2, 1));
    expect([conclusion, output.title]).toEqual(["cancelled", "Not checked"]);
    expect(output.summary).toContain(
      "No machine took it within 2 hours, the longest time that it may wait (startTimeout). It has no fallback. Nothing ran",
    );
    expect(checkOf(shaOf(1, 1)).status).toBe("in_progress");
  });

  it("goes to GitHub Actions after the longest time", async () => {
    const object = await seed({ ...ONCE, fallback: "build.yml", startTimeout: 10 * MINUTE });
    await pr(object, 1);
    await claims(object);
    await pr(object, 2);
    const built = () => github.runs.map(({ inputs }) => inputs["sha"]);
    await passes(object, 9 * MINUTE);
    expect(built()).not.toContain(shaOf(2, 1));
    await passes(object, 2 * MINUTE);
    expect(built()).toContain(shaOf(2, 1));
  });

  it("stays red when the machine disappears during the run", async () => {
    const object = await seed(ONCE);
    await pr(object, 1);
    await claims(object);
    await passes(object, 5 * MINUTE);
    expect(github.said.at(-1)).toBe("failure: No machine could run it");
  });

  it("is only for what runs on a machine", async () => {
    const object = await seed();
    const spec = {
      on: "github.tagged",
      where: { subject: "shop" },
      handler: { kind: "op", op: "action.run", input: { cardId: "shop", action: "x" } },
      concurrency: { mode: "queue", perMachine: 1 },
    };
    const { error } = await op(object, ana, "subscriptions.create", spec);
    expect(error?.message).toContain("takes no concurrency.perMachine");
  });
});

describe("the push of a build that ended", () => {
  /** The build belongs to its repository, as after a deploy, and each person has a phone. */
  async function builds(spec: object, online = true) {
    const object = await seed(spec, online);
    await wireRepo(object, "w-app", { targetKind: "card", targetId: "shop" });
    await wireRepo(object, "w-runs", { targetKind: "card", targetId: "mac", ops: ["events.run"] });
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => {
      sql.exec("UPDATE event_subscriptions SET owner = ?", SHOP);
      putMeta(sql, VAPID_META_KEY, jwk);
      const shop = { targetKind: "card", targetId: "shop" } as const;
      const shares: Record<string, Parameters<typeof wire>[1] | null> = {
        // ana controls the whole map. Her share asks for a passkey, as the one of an owner often does.
        ana: null,
        bob: { level: "view" },
        carl: { level: "control" },
        muted: { level: "control" },
        asks: { level: "control", asks: "ana" },
        limited: { level: "control", ops: ["compose.restart"] },
        away: null,
      };
      for (const [who, share] of Object.entries(shares)) {
        const email = `${who}@example.com`;
        if (who !== "ana" && who !== "bob")
          putMember(sql, { id: who, kind: "leaf", verifier: "person", externalId: email, body: {} });
        if (share !== null) putWire(sql, wire(`w-${who}`, { ...shop, who, ...share }));
        const keys = { p256dh: "p", auth: "a" };
        writeDevices(sql, who, [{ id: who, endpoint: who, keys, label: null, createdAt: 1 }]);
      }
      putWire(sql, wire("w-owner", { needsPasskey: true }));
      putMeta(sql, "notify_mutes:muted", JSON.stringify({ job: "forever" }));
    });
    // The object keeps its subscriptions in memory.
    await restart(object, online);
    return object;
  }
  const pushes = (object: string) => runInDurableObject(stub(object), (instance) => [...instance.pushes]);

  it("reaches once whoever controls the card, when GitHub failed after each Mac gave it back", async () => {
    const object = await builds({ fallback: "build.yml", notify: "on-fail" });
    await tag(object);
    const why = "the key PRIVATE is gone";
    await complete(object, (await claim(object))!, { _tag: "exited", code: 75, signal: null, why });
    await passes(object, MINUTE);
    expect(github.runs).toHaveLength(1);
    // The run goes on at GitHub.
    expect(await pushes(object)).toEqual([]);
    github.end("failure");
    await passes(object, 20 * MINUTE);
    const [run] = await inDb(object, (sql) =>
      sql.exec<{ id: string; state: string }>("SELECT id, state FROM deliveries").toArray(),
    );
    expect(run!.state).toBe("failed");
    const id = `delivery:${run!.id}`;
    const message = { id, tag: id, title: "release of shop failed", body: "", path: "/" };
    expect((await pushes(object)).toSorted((a, b) => (a.endpoint < b.endpoint ? -1 : 1))).toEqual([
      { endpoint: "ana", message },
      { endpoint: "carl", message },
    ]);
    await restart(object);
    await passes(object, 60 * MINUTE);
    expect(await pushes(object)).toEqual([]);
  });

  it.each<[string | undefined, number, string[]]>([
    // Each red pull request would ring.
    [undefined, 2, []],
    ["never", 2, []],
    ["on-fail", 0, []],
    ["on-fail", 2, ["release of shop failed", "release of shop failed"]],
    ["always", 0, ["release of shop passed", "release of shop passed"]],
  ])("with notify %s and exit code %i says %j", async (notify, code, says) => {
    const object = await builds(notify === undefined ? {} : { notify });
    await tag(object);
    await complete(object, (await claim(object))!, code);
    await settle(object);
    expect((await pushes(object)).map(({ message }) => (message as { title: string }).title)).toEqual(says);
  });

  it("does not say failed when no machine is there and nothing else builds it", async () => {
    const object = await builds({ notify: "on-fail" }, false);
    await tag(object);
    const says = "release of shop was not checked";
    expect(await pushes(object)).toMatchObject([{ message: { title: says } }, { message: { title: says } }]);
  });
});

describe("the fallback on GitHub Actions", () => {
  const FALLBACK = { fallback: "build.yml" };

  it("takes the run and the check over, and gives both its result", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    expect(github.runs).toMatchObject([{ file: "build.yml", ref: "main", inputs: { sha: SHA, tag: "v1" } }]);
    await passes(object, MINUTE);
    const url = `https://github.com/acme/shop/actions/runs/${github.runs[0]!.id}`;
    expect(github.said.at(-1)).toBe("in_progress: Runs on GitHub Actions");
    expect(github.checks).toMatchObject([{ details_url: url }]);
    expect(await deliveries(object)).toMatchObject([
      { state: "leased", check: { title: "Runs on GitHub Actions", url } },
    ]);
    const [job] = await jobs(object);
    expect(job).toMatchObject({ state: "running", summary: "release on GitHub Actions" });
    expect(
      await op(object, ana, "jobs.output", { cardId: "shop", jobId: job!.jobId, from: { out: 0, err: 0 } }),
    ).toMatchObject({
      data: { out: `Runs on GitHub Actions\n${url}\n`, done: false },
    });
    github.end("success");
    await passes(object, 60 * MINUTE);
    expect(github.said.at(-1)).toBe("success: Passed on GitHub Actions");
    expect(github.checks).toHaveLength(1);
    expect(github.runs).toHaveLength(1);
    expect(await jobs(object)).toMatchObject([{ state: "succeeded" }]);
    expect(await deliveries(object)).toMatchObject([{ state: "succeeded" }]);
  });

  it.each([
    ["failure", "failure: Failed on GitHub Actions", "failed"],
    ["cancelled", "cancelled: Cancelled", "canceled"],
    ["timed_out", "timed_out: Took too long on GitHub Actions", "failed"],
    // GitHub counts these as passed for a required check, and nothing was built.
    ["skipped", "failure: GitHub Actions skipped it", "failed"],
    ["neutral", "failure: Failed on GitHub Actions", "failed"],
  ])("ends as %s", async (conclusion, says, state) => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.end(conclusion);
    await passes(object, 60 * MINUTE);
    expect(github.said.at(-1)).toBe(says);
    expect(await deliveries(object)).toMatchObject([{ state }]);
  });

  it("runs the workflow of the branch of a push", async () => {
    const object = await seed({ ...FALLBACK, on: "github.pushed" }, false);
    await push(object, "work");
    expect(github.runs).toMatchObject([{ ref: "work", inputs: { sha: SHA, branch: "work" } }]);
  });

  it("follows one workflow to its end when the object stops between any two calls", async () => {
    // The first try counts the calls, and each later one stops the object after one more of them.
    for (let stopsAfter = 0; stopsAfter < 40; stopsAfter++) {
      github = new GitHub();
      let broken = false;
      const object = await seed(FALLBACK, false);
      vi.stubGlobal("fetch", async (input: string, init: Init) => {
        if (broken) throw new Error("The object stopped");
        const answer = await github.fetch(input, init);
        // GitHub did it, and nobody hears its answer.
        broken = github.calls.length === stopsAfter + 1;
        if (broken) throw new Error("The object stopped");
        return answer;
      });
      const life = async (work: () => Promise<unknown>) => {
        await work();
        if (!broken) return;
        await restart(object, false);
        broken = false;
      };
      await life(() => tag(object));
      for (let step = 0; step < 3; step++) await life(() => passes(object, 6 * MINUTE));
      // Nobody heard which run it started, so kitshn starts one more and follows that.
      const runs = github.calls[stopsAfter]?.endsWith("/dispatches") ? 2 : 1;
      expect(github.runs, `stopped after call ${stopsAfter + 1}`).toHaveLength(runs);
      github.end("success");
      for (let step = 0; step < 3; step++) await life(() => passes(object, 60 * MINUTE));
      expect(github.runs).toHaveLength(runs);
      expect(github.checks).toHaveLength(1);
      expect(github.said.at(-1)).toBe("success: Passed on GitHub Actions");
      expect(await deliveries(object)).toMatchObject([{ state: "succeeded" }]);
      if (github.calls.length <= stopsAfter) return;
    }
    throw new Error("The fallback never came to its end.");
  });

  it("starts it again after a lost answer, and believes only the run that GitHub named", async () => {
    const object = await seed(FALLBACK, false);
    // The start of the first build never reached GitHub. The one of the second did, and its answer got lost.
    github.refuses = { path: /dispatches/, status: 502, message: "Bad gateway" };
    await tag(object);
    github.refuses = null;
    github.loses = /dispatches/;
    await tag(object, "v2", "c".repeat(40));
    github.end("success");
    await passes(object, 31_000);
    const started = (name: string) => github.runs.filter(({ inputs }) => inputs["tag"] === name).length;
    expect([started("v1"), started("v2")]).toEqual([1, 2]);
    for (const run of github.runs.slice(1)) github.end("failure", run);
    await passes(object, 60 * MINUTE);
    expect(github.runs).toHaveLength(3);
    expect(github.checks.map(({ conclusion }) => conclusion)).toEqual(["failure", "failure"]);
    expect(github.said.join()).not.toContain("success");
  });

  it("ends red when GitHub does not name the run that it started, and starts no second one", async () => {
    github.namesRun = false;
    const object = await seed(FALLBACK, false);
    await tag(object);
    await passes(object, 60 * MINUTE);
    expect(github.runs).toHaveLength(1);
    expect(github.said.at(-1)).toBe("failure: GitHub started it, but did not say which run it is");
    expect(await deliveries(object)).toMatchObject([{ state: "failed" }]);
  });

  it("says why GitHub starts nothing", async () => {
    const object = await seed(FALLBACK, false);
    github.refuses = {
      path: /dispatches/,
      status: 422,
      message: "Workflow has no 'workflow_dispatch' trigger",
    };
    await tag(object);
    expect(github.said.at(-1)).toBe("failure: GitHub Actions could not start it");
    expect(github.checks[0]!.output.summary).toContain("Add workflow_dispatch to the workflow build.yml.");
    expect(await deliveries(object)).toMatchObject([{ state: "failed" }]);
  });

  it("stops the workflow with the run, and one that never started starts no more", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    const [job] = await jobs(object);
    expect(await op(object, ana, "jobs.stop", { cardId: "shop", jobId: job!.jobId })).toMatchObject({
      ok: true,
    });
    await settle(object);
    expect(github.runs).toMatchObject([{ conclusion: "cancelled" }]);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    // GitHub needs a while for it, so only its next answer ends the Job.
    expect(await jobs(object)).toMatchObject([{ state: "running" }]);
    await passes(object, MINUTE);
    expect(await jobs(object)).toMatchObject([{ state: "canceled" }]);
    github.down = true;
    await tag(object);
    const [run] = await deliveries(object);
    expect(await op(object, ana, "deliveries.cancel", { deliveryId: run!.id })).toMatchObject({ ok: true });
    github.down = false;
    await passes(object, 5 * MINUTE);
    expect(github.runs).toHaveLength(1);
  });

  it("sets no alarm during a Pause, and starts once it ends, also after a restart", async () => {
    const object = await seed(FALLBACK, false);
    // The first try did not reach GitHub, and then somebody pauses kitshn.
    github.down = true;
    await tag(object);
    expect(await op(object, ana, "pause.set", { paused: true })).toMatchObject({ ok: true });
    github.down = false;
    for (let looks = 0; looks < 3; looks++) await passes(object, 3 * MINUTE);
    expect(await checksDue(object)).toEqual([null]);
    expect(github.runs).toHaveLength(0);
    await restart(object, false);
    expect(await op(object, ana, "pause.set", { paused: false })).toMatchObject({ ok: true });
    await settle(object);
    expect(github.runs).toHaveLength(1);
  });

  it("starts the next run of the queue at once when the one before it ends without an alarm", async () => {
    const object = await seed({ ...FALLBACK, concurrency: { mode: "queue" } }, false);
    github.down = true;
    await tag(object);
    const [first] = await deliveries(object);
    await tag(object);
    github.down = false;
    // By now it is sure that the lost start never started a workflow.
    clock.passes(5 * MINUTE);
    expect(await op(object, ana, "deliveries.cancel", { deliveryId: first!.id })).toMatchObject({ ok: true });
    await settle(object);
    expect(github.runs).toHaveLength(1);
  });

  it("starts the next run of a tag when GitHub says that the stopped workflow ended", async () => {
    const object = await seed({ ...FALLBACK, files: ["*.dmg"] }, false);
    await tag(object);
    const [first] = github.runs;
    await tag(object);
    // The cancel is on its way, and the workflow can still write the release.
    Object.assign(first!, { status: "in_progress", conclusion: null });
    github.refuses = { path: /cancel/, status: 409, message: "It ends already" };
    await passes(object, MINUTE);
    expect(github.runs).toHaveLength(1);
    github.end("cancelled", first);
    await passes(object, MINUTE);
    expect(github.runs).toHaveLength(2);
  });

  it("starts after five minutes without a machine, and nothing during a Pause", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    await passes(object, FALLBACK_AFTER_MS - MINUTE);
    expect(github.runs).toHaveLength(0);
    expect(await op(object, ana, "pause.set", { paused: true })).toMatchObject({ ok: true });
    await passes(object, 2 * MINUTE);
    expect(github.runs).toHaveLength(0);
    expect(await op(object, ana, "pause.set", { paused: false })).toMatchObject({ ok: true });
    await settle(object);
    expect(github.runs).toHaveLength(1);
  });

  it("looks at a long run at most once an hour, and counts its writes", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    const rows = async () =>
      Number(
        await inDb(object, (sql) =>
          getMeta(sql, `event_rows:${new Date(Date.now()).toISOString().slice(0, 10)}`),
        ),
      );
    expect(await rows()).toBeGreaterThan(10);
    for (let hours = 0; hours < 5; hours++) await passes(object, 60 * MINUTE);
    const looks = github.count(/GET .*actions\/runs/);
    for (let minutes = 0; minutes < 12; minutes++) await passes(object, 5 * MINUTE);
    expect(github.count(/GET .*actions\/runs/) - looks).toBeLessThanOrEqual(1);
  });

  it("starts nothing for a run that somebody stops while the token comes", async () => {
    const object = await seed(FALLBACK, false);
    const stopped = meanwhile(
      (path, body) => path.includes("access_tokens") && body.includes("actions"),
      async () => {
        const [run] = await deliveries(object);
        expect(await op(object, ana, "deliveries.cancel", { deliveryId: run!.id })).toMatchObject({
          ok: true,
        });
      },
    );
    await tag(object);
    expect(stopped()).toBe(true);
    await passes(object, 6 * MINUTE);
    expect(github.runs).toEqual([]);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
  });

  it("stops a workflow that starts in the same moment", async () => {
    const object = await seed(FALLBACK, false);
    const stopped = meanwhile(
      (path) => path.endsWith("/dispatches"),
      async () => {
        const [run] = await deliveries(object);
        await op(object, ana, "deliveries.cancel", { deliveryId: run!.id });
      },
    );
    await tag(object);
    expect(stopped()).toBe(true);
    expect(github.runs).toMatchObject([{ conclusion: "cancelled" }]);
  });

  it.each(["refuses it", "names no run"])("ends a stop during a start when GitHub %s", async (how) => {
    const object = await seed(FALLBACK, false);
    github.namesRun = how !== "names no run";
    meanwhile(
      (path) => path.endsWith("/dispatches"),
      async () => {
        const [run] = await deliveries(object);
        await op(object, ana, "deliveries.cancel", { deliveryId: run!.id });
        if (how === "refuses it") github.refuses = { path: /dispatches/, status: 422, message: "no" };
      },
    );
    await tag(object);
    // Else it would hold its tag until the lease ends.
    expect(await jobs(object)).toMatchObject([{ state: "canceled" }]);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    expect(await checksDue(object)).toEqual([null]);
  });

  it("starts nothing when somebody pauses kitshn while the token comes, and starts after the Pause", async () => {
    const object = await seed(FALLBACK, false);
    const paused = meanwhile(
      (path, body) => path.includes("access_tokens") && body.includes("actions"),
      () => op(object, ana, "pause.set", { paused: true }),
    );
    await tag(object);
    expect(paused()).toBe(true);
    await passes(object, 6 * MINUTE);
    expect(github.runs).toEqual([]);
    expect(await op(object, ana, "pause.set", { paused: false })).toMatchObject({ ok: true });
    await settle(object);
    expect(github.runs).toHaveLength(1);
  });

  it("ends at once when somebody stops it before kitshn knows a run", async () => {
    const object = await seed(FALLBACK, false);
    github.loses = /dispatches/;
    await tag(object);
    await stop(object, (await deliveries(object))[0]!.id);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    expect(await jobs(object)).toMatchObject([{ state: "canceled" }]);
    await passes(object, 60 * MINUTE);
    expect(github.runs).toHaveLength(1);
    expect(await checksDue(object)).toEqual([null]);
  });

  it.each([
    [
      "the subscriber may not run it any more",
      (sql: SqlStorage) =>
        putWire(
          sql,
          wire("w-owner", {
            ops: ["event:github.tagged", "github.mint_token", "events.run", "github.set_check_run"],
          }),
        ),
    ],
    ["the card belongs to another repository", relink],
  ])("starts nothing once %s", async (_, change) => {
    const object = await seed(FALLBACK, false);
    github.refuses = { path: /dispatches/, status: 502, message: "not now" };
    await tag(object);
    github.refuses = null;
    await inDb(object, change);
    await restart(object, false);
    await passes(object, 6 * MINUTE);
    await passes(object, 6 * MINUTE);
    expect(github.runs).toEqual([]);
    expect(await deliveries(object)).toMatchObject([{ state: "dead" }]);
  });

  it.each([409, 403, 404, 500])("follows a workflow to its end after a %i for its stop", async (status) => {
    const object = await seed({ ...FALLBACK, files: ["*.dmg"] }, false);
    await tag(object);
    github.refuses = { path: /cancel/, status, message: "refused" };
    await tag(object);
    await passes(object, MINUTE);
    // The older one can still write the release of the tag.
    expect(github.runs).toHaveLength(1);
    github.end("success");
    await passes(object, 5 * MINUTE);
    expect(github.runs).toHaveLength(2);
    expect(github.said).not.toContain("success: Passed on GitHub Actions");
  });

  it("says Cancelled also when the App may no longer read the workflow", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.refuses = { path: /GET .*actions\/runs\//, status: 403, message: "refused" };
    await stop(object, (await deliveries(object))[0]!.id);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    // It still looks for the end.
    github.refuses = null;
    await passes(object, 5 * MINUTE);
    expect(github.runs).toMatchObject([{ conclusion: "cancelled" }]);
  });

  it("never turns green after the run lost its right, whatever its workflow says later", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    await inDb(object, (sql) => relink(sql));
    github.refuses = { path: /cancel/, status: 403, message: "refused" };
    await passes(object, MINUTE);
    expect(await deliveries(object)).toMatchObject([{ state: "dead" }]);
    github.end("success");
    await passes(object, 5 * MINUTE);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    expect(github.said).not.toContain("success: Passed on GitHub Actions");
  });

  it("starts nothing after a Pause that was longer than its lease", async () => {
    const object = await seed(FALLBACK, false);
    github.down = true;
    await tag(object);
    await op(object, ana, "pause.set", { paused: true });
    github.down = false;
    await passes(object, MINUTE);
    clock.passes(4 * 24 * 60 * MINUTE);
    await op(object, ana, "pause.set", { paused: false });
    await settle(object);
    await passes(object, 6 * MINUTE);
    expect(github.runs).toEqual([]);
  });

  it("starts nothing once the card is gone, also for a subscription to its Room", async () => {
    const object = await seed({ ...FALLBACK, where: { subject: { room: "team" } } }, false);
    const gone = meanwhile(
      (path, body) => path.includes("access_tokens") && body.includes("actions"),
      () => inDb(object, (sql) => void sql.exec("DELETE FROM cards WHERE id = 'shop'")),
    );
    await tag(object);
    expect(gone()).toBe(true);
    await passes(object, 6 * MINUTE);
    expect(github.runs).toEqual([]);
  });

  it("gives the run that a person starts a workflow of its own, and stops the newer one", async () => {
    const object = await seed({ ...FALLBACK, concurrency: { mode: "cancel-previous" } }, false);
    await tag(object);
    const [first] = await deliveries(object);
    await tag(object, "v2", "c".repeat(40));
    expect(github.runs[0]?.conclusion).toBe("cancelled");
    await passes(object, MINUTE);
    await again(object, first!.id);
    await passes(object, MINUTE);
    expect(github.runs.map((run) => [run.inputs["tag"], run.conclusion])).toEqual([
      ["v1", "cancelled"],
      ["v2", "cancelled"],
      ["v1", null],
    ]);
  });

  it("does not start while the run waits for its room in the queue", async () => {
    const object = await seed({ ...FALLBACK, concurrency: { mode: "queue" } });
    await tag(object);
    const first = (await claim(object))!;
    await tag(object);
    for (let minute = 0; minute < 6; minute++) {
      await op(object, mac, "deliveries.heartbeat", first);
      await passes(object, MINUTE);
    }
    await complete(object, first, 0);
    expect(await claim(object)).not.toBeNull();
    expect(github.runs).toEqual([]);
  });
});

describe("GitHub Actions without a free machine", () => {
  const FALLBACK = { fallback: "build.yml" };
  const TRYING = (round: number) => `in_progress: GitHub had no machine free. Trying again (${round} of 3)`;
  const NOBODY = "failure: No machine was free";
  const looks = () => github.count(/GET .*\/jobs$/);
  const summary = () => github.checks[0]!.output.summary;

  it.each<[string, object[]]>([
    ["two Mac jobs beside a small one that passed", [unborn, unborn, passed]],
    ["and the jobs after it were skipped", [passed, unborn, job("skipped", false)]],
  ])("tries again when a job got no machine: %s", async (_, all) => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.runs[0]!.jobs = all;
    github.end("failure");
    await passes(object, 20 * MINUTE);
    expect(github.said).toContain(TRYING(2));
    expect(github.runs).toHaveLength(2);
    expect(looks()).toBe(1);
  });

  it.each<[string, object[], string, string]>([
    [
      "a job failed in a step",
      [unborn, job("failure", true, ["success", "failure"])],
      "failure",
      "failure: Failed",
    ],
    [
      "a person rejected the environment of a job",
      [passed, job("failure", false)],
      "failure",
      "failure: Failed",
    ],
    [
      "one job was rejected and another got no machine",
      [unborn, job("failure", false)],
      "failure",
      "failure: Failed",
    ],
    [
      "a job stopped on a machine",
      [unborn, job("cancelled", true, ["success", "cancelled"])],
      "failure",
      "failure: Failed",
    ],
    ["a machine lost its job", [unborn, job("failure", true)], "failure", "failure: Failed"],
    ["a job took too long", [unborn, job("timed_out", true, ["cancelled"])], "failure", "failure: Failed"],
    ["each job that had to run passed", [passed, job("skipped", false)], "failure", "failure: Failed"],
    ["GitHub names no job", [], "failure", "failure: Failed"],
    ["a job has another form", [unborn, { conclusion: "cancelled" }], "failure", "failure: Failed"],
    ["a person cancelled it before a machine was there", [unborn], "cancelled", "cancelled: Cancelled"],
  ])("is no second try when %s", async (_, all, conclusion, says) => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.runs[0]!.jobs = all;
    github.end(conclusion);
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toContain(says);
    expect(github.runs).toHaveLength(1);
    // Only a failed run costs the call.
    expect(looks()).toBe(conclusion === "failure" ? 1 : 0);
  });

  it("is a failure when GitHub does not show all jobs", async () => {
    for (const refused of [false, true]) {
      github = new GitHub();
      vi.stubGlobal("fetch", github.fetch);
      const object = await seed(FALLBACK, false);
      await tag(object);
      github.nobody();
      if (refused) github.refuses = { path: /jobs$/, status: 403, message: "Resource not accessible" };
      else github.jobsInAll = 130;
      await passes(object, 20 * MINUTE);
      expect(github.said.at(-1)).toBe("failure: Failed on GitHub Actions");
      expect(github.runs).toHaveLength(1);
    }
  });

  it("asks each machine once more in each round, and names the reason of the last one, but no machine", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    const giveBack = async (why: string) => {
      const lease = (await claim(object))!;
      await complete(object, lease, { _tag: "exited", code: 75, signal: null, why });
      // One chance in one round.
      expect(await claim(object)).toBeNull();
      return lease;
    };
    const first = await giveBack("on battery.");
    expect(github.runs).toHaveLength(1);
    await passes(object, MINUTE);
    expect(github.said.at(-1)).toBe("in_progress: Runs on GitHub Actions");
    expect(summary()).toContain("Our machines gave it back: on battery.");
    github.nobody();
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe(TRYING(2));
    expect(github.runs).toHaveLength(1);
    const second = await giveBack("the disk is full");
    expect(second).toMatchObject({ deliveryId: first.deliveryId, attempt: 3 });
    await passes(object, MINUTE);
    expect(github.said.at(-1)).toBe("in_progress: Runs on GitHub Actions (2 of 3)");
    expect(summary()).toContain("Our machines gave it back: the disk is full.");
    expect(summary()).not.toMatch(/battery|mac\b/);
    github.nobody();
    await passes(object, 20 * MINUTE);
    // Now the machine is free.
    const third = (await claim(object))!;
    expect(github.said.at(-1)).toBe("in_progress: Runs on our own machine (3 of 3)");
    expect(await complete(object, third, 0)).toBe("ok");
    expect(github.said.at(-1)).toBe("success: Passed");
    expect(github.checks).toHaveLength(1);
    expect(github.runs).toHaveLength(2);
    expect((await jobs(object)).map(({ state }) => state)).toEqual([
      "succeeded",
      "canceled",
      "canceled",
      "canceled",
      "canceled",
    ]);
  });

  it("shows a real failure of a later round as that", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    github.nobody();
    await passes(object, 20 * MINUTE);
    await complete(object, (await claim(object))!, 2, { log: "make failed", notes: [] });
    expect(github.said.at(-1)).toBe("failure: Failed with exit code 2");
    expect(github.checks[0]!.output.text).toContain("make failed");
  });

  it("ends after three rounds without a machine, and is no failed build for whoever repairs those", async () => {
    const object = await seed({ ...FALLBACK, notify: "on-fail" }, false);
    const handler = { kind: "op", op: "files.delete", input: { cardId: "shop", path: null } };
    const on = { on: "job.ended", where: { subject: "shop", match: { state: "failed" } }, handler };
    expect(await op(object, ana, "subscriptions.create", on)).toMatchObject({ ok: true });
    await tag(object);
    for (let round = 0; round < 5; round++) {
      github.nobody();
      await passes(object, 20 * MINUTE);
    }
    expect(github.runs).toHaveLength(3);
    expect(looks()).toBe(3);
    expect(github.said.filter((each) => each.includes("Trying"))).toEqual([TRYING(2), TRYING(3)]);
    expect(github.said.at(-1)).toBe(NOBODY);
    expect(summary()).toContain("GitHub had none for it, 3 times, so the build is not complete.");
    expect(github.checks).toHaveLength(1);
    const [run, ...others] = await deliveries(object);
    expect(others).toEqual([]);
    expect(run).toMatchObject({ state: "failed", check: { title: "No machine was free" } });
    const all = await jobs(object);
    expect(all.map(({ state }) => state)).toEqual(["canceled", "canceled", "canceled"]);
    // The log of each Job leads to its own workflow.
    for (const [index, { jobId }] of all.toReversed().entries()) {
      const output = await op(object, ana, "jobs.output", {
        cardId: "shop",
        jobId,
        from: { out: 0, err: 0 },
      });
      expect(output.data?.["out"]).toContain(`/runs/${github.runs[index]!.id}\n`);
    }
    expect(await checksDue(object)).toEqual([null]);

    // "Re-run" is a new run, with rounds of its own.
    await again(object, run!.id);
    github.nobody();
    await passes(object, 20 * MINUTE);
    expect(github.runs).toHaveLength(5);
    expect(github.said.at(-1)).toContain("GitHub Actions");
  });

  it("goes to GitHub after five minutes when a machine is there and does not take the round", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    github.nobody();
    await passes(object, 20 * MINUTE);
    await passes(object, FALLBACK_AFTER_MS - MINUTE);
    expect(github.runs).toHaveLength(1);
    await passes(object, 2 * MINUTE);
    expect(github.runs).toHaveLength(2);
  });

  it("neither loses nor doubles a round when the object stops between any two calls", async () => {
    for (let stopsAfter = 0; stopsAfter < 60; stopsAfter++) {
      github = new GitHub();
      let broken = false;
      const object = await seed(FALLBACK, false);
      vi.stubGlobal("fetch", async (input: string, init: Init) => {
        if (broken) throw new Error("The object stopped");
        const answer = await github.fetch(input, init);
        broken = github.calls.length === stopsAfter + 1;
        if (broken) throw new Error("The object stopped");
        return answer;
      });
      const life = async (work: () => Promise<unknown>) => {
        await work();
        if (!broken) return;
        await restart(object, false);
        broken = false;
      };
      await life(() => tag(object));
      for (let step = 0; step < 12 && !github.said.includes(NOBODY); step++) {
        for (const run of github.runs) if (run.status !== "completed") github.nobody(run);
        await life(() => passes(object, 30 * MINUTE));
      }
      await life(() => passes(object, 60 * MINUTE));
      // A workflow whose start nobody heard of starts once more in the same round.
      const runs = github.calls[stopsAfter]?.endsWith("/dispatches") ? 4 : 3;
      expect(github.runs, `stopped after call ${stopsAfter + 1}`).toHaveLength(runs);
      expect(github.checks).toHaveLength(1);
      expect(github.said.filter((each) => each === NOBODY)).toHaveLength(1);
      expect(github.said.at(-1)).toBe(NOBODY);
      expect(await deliveries(object)).toMatchObject([{ state: "failed" }]);
      if (github.calls.length <= stopsAfter) return;
    }
    throw new Error("The rounds never came to their end.");
  });

  it("goes on with its round after a restart in each state", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    github.nobody();
    await passes(object, 20 * MINUTE);
    // It waits for a machine.
    await restart(object);
    const lease = (await claim(object))!;
    // A machine has it.
    await restart(object);
    expect(await complete(object, lease, 75)).toBe("ok");
    expect(github.runs).toHaveLength(2);
    // GitHub has it.
    await restart(object);
    github.nobody();
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe(TRYING(3));
    await complete(object, (await claim(object))!, 75);
    github.nobody();
    await restart(object);
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe(NOBODY);
    expect(await claim(object)).toBeNull();
    expect(github.runs).toHaveLength(3);
  });

  it("ends with a newer commit and with Stop, in each part of a round", async () => {
    for (const part of ["waits", "on GitHub"])
      for (const how of ["newer", "stop"]) {
        github = new GitHub();
        vi.stubGlobal("fetch", github.fetch);
        const object = await seed({ ...FALLBACK, concurrency: { mode: "cancel-previous" } });
        await tag(object);
        await complete(object, (await claim(object))!, 75);
        github.nobody();
        await passes(object, 20 * MINUTE);
        expect(github.said.at(-1)).toBe(TRYING(2));
        if (part === "on GitHub") await complete(object, (await claim(object))!, 75);
        const [run] = await deliveries(object);
        const before = github.runs.length;
        if (how === "stop") await stop(object, run!.id);
        else await tag(object, "v2", "c".repeat(40));
        await passes(object, MINUTE);
        expect(github.checks[0], `${part}, ${how}`).toMatchObject({ conclusion: "cancelled" });
        expect(github.runs).toHaveLength(before);
        if (part === "on GitHub") expect(github.runs.at(-1)).toMatchObject({ conclusion: "cancelled" });
        const next = await claim(object);
        expect(next?.deliveryId === run!.id).toBe(false);
        expect(next === null).toBe(how === "stop");
      }
  });

  it("starts no round for a run that somebody stops while GitHub names its jobs", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    github.nobody();
    const [run] = await deliveries(object);
    const stopped = meanwhile(
      (path) => path.endsWith("/jobs?per_page=100"),
      () => op(object, ana, "deliveries.cancel", { deliveryId: run!.id }),
    );
    await passes(object, 20 * MINUTE);
    expect(stopped()).toBe(true);
    expect(github.said.at(-1)).toBe("cancelled: Cancelled");
    expect(await claim(object)).toBeNull();
    expect(await jobs(object)).toMatchObject([{ state: "canceled" }, { state: "canceled" }]);
  });

  it("asks again after a lost answer, and starts one round", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.nobody();
    github.loses = /\/jobs$/;
    await passes(object, 20 * MINUTE);
    expect(github.runs).toHaveLength(1);
    expect(github.said.at(-1)).toBe("in_progress: Runs on GitHub Actions");
    await passes(object, 2 * MINUTE);
    expect(github.runs).toHaveLength(2);
    expect(looks()).toBe(2);
  });

  it("follows the run that a person starts again on GitHub", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    const [run] = github.runs;
    github.nobody();
    // It starts again between the two questions of kitshn.
    meanwhile(
      (path) => path.endsWith("/jobs?per_page=100"),
      async () =>
        Object.assign(run!, {
          status: "queued",
          conclusion: null,
          attempt: 2,
          jobs: [{ ...job(null, false), run_attempt: 2 }],
        }),
    );
    await passes(object, 20 * MINUTE);
    await passes(object, 20 * MINUTE);
    expect(github.runs).toHaveLength(1);
    expect(github.said.at(-1)).toBe("in_progress: Runs on GitHub Actions");
    run!.jobs = [{ ...passed, run_attempt: 2 }];
    github.end("success");
    await passes(object, 60 * MINUTE);
    expect(github.said.at(-1)).toBe("success: Passed on GitHub Actions");
  });

  it("takes the jobs that passed in an older attempt as they are", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    const [run] = github.runs;
    Object.assign(run!, { attempt: 2, jobs: [passed, { ...unborn, run_attempt: 2 }] });
    github.end("failure");
    await passes(object, 20 * MINUTE);
    expect(github.runs).toHaveLength(2);
  });

  const nothing = (run = github.runs.at(-1)!) => {
    run.jobs = [unborn];
    github.end("failure", run);
  };
  const only = (object: string) =>
    inDb(object, (sql) => sql.exec("SELECT * FROM deliveries ORDER BY created_at, id").toArray());

  it("says that nothing was built when no job of the workflow got a machine", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    for (let round = 0; round < 3; round++) {
      nothing();
      await passes(object, 20 * MINUTE);
    }
    expect(github.said.at(-1)).toBe(NOBODY);
    expect(summary()).toContain("GitHub had none for it, 3 times, so nothing was built.");
  });

  it("starts a round also after a machine asked for a delay", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    await complete(object, (await claim(object))!, { _tag: "snooze", delay: 10_000 });
    await passes(object, MINUTE);
    await complete(object, (await claim(object))!, 75);
    nothing();
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe(TRYING(2));
    expect(await only(object)).toMatchObject([{ state: "pending", attempt: 3, attempt_base: 3, snoozes: 0 }]);
  });

  it("is a failure at once when a job failed, also while another one has no end", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.runs[0]!.jobs = [job("failure", true, ["failure"]), job(null, false)];
    github.end("failure");
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe("failure: Failed on GitHub Actions");
    expect(looks()).toBe(1);
  });

  it("is a failure at once when GitHub answers with something else than jobs", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    nothing();
    vi.stubGlobal("fetch", async (input: string, init: Init) =>
      input.includes("/jobs?") ? Response.json([]) : github.fetch(input, init),
    );
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe("failure: Failed on GitHub Actions");
  });

  it("is a failure when the last job runs always and fails because of the others", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.runs[0]!.jobs = [passed, unborn, job("failure", true, ["success", "failure"])];
    github.end("failure");
    await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe("failure: Failed on GitHub Actions");
    expect(github.runs).toHaveLength(1);
  });

  it("ends as cancelled when the branch went between two rounds, and starts no repair", async () => {
    for (const later of [true, false]) {
      github = new GitHub();
      vi.stubGlobal("fetch", github.fetch);
      const object = await seed({ ...FALLBACK, on: "github.pushed" }, false);
      const gone = { path: /dispatches$/, status: 422, message: "No ref found for: refs/heads/main" };
      if (!later) github.refuses = gone;
      await push(object);
      if (later) {
        github.refuses = gone;
        nothing();
        await passes(object, 20 * MINUTE);
      }
      // In the first round it is wrong like any other start.
      expect(github.said.at(-1)).toBe(
        later ? "cancelled: Cancelled" : "failure: GitHub Actions could not start it",
      );
      if (later) expect(summary()).toContain("its branch was gone before the next try");
      expect(await deliveries(object)).toMatchObject([{ state: later ? "canceled" : "failed" }]);
      expect((await jobs(object)).map(({ state }) => state)).toEqual(
        later ? ["canceled", "canceled"] : ["failed"],
      );
      expect(await checksDue(object)).toEqual([null]);
    }
  });

  describe("with a queue", () => {
    const QUEUE = { ...FALLBACK, on: "github.pushed", concurrency: { mode: "queue" } };
    const pushes = async (object: string, letter: string) => {
      // The order of the commits is the order of their time.
      clock.passes(1000);
      await sends(object, "push", {
        ref: "refs/heads/main",
        after: letter.repeat(40),
        pusher: { name: "ann" },
      });
    };
    const built = () => github.runs.map(({ inputs }) => inputs["sha"]![0]).join("");

    it("builds no newer commit between two rounds of an older one, with and without machines", async () => {
      for (const online of [false, true]) {
        github = new GitHub();
        vi.stubGlobal("fetch", github.fetch);
        const object = await seed(QUEUE, online);
        await pushes(object, "a");
        if (online) await complete(object, (await claim(object))!, 75);
        await pushes(object, "b");
        for (let round = 0; round < 2; round++) {
          nothing();
          await passes(object, 20 * MINUTE);
          if (!online) continue;
          const lease = (await claim(object))!;
          // The machine gets the older commit, and nothing else beside it.
          expect(await claim(object)).toBeNull();
          await complete(object, lease, 75);
          await passes(object, MINUTE);
        }
        expect(built(), String(online)).toBe("aaa");
        github.end("success");
        await passes(object, 20 * MINUTE);
        // Now it is the turn of the newer one. The machine does not ask for it, so GitHub gets it after five minutes.
        expect(built()).toBe("aaab");
        github.end("success");
        await passes(object, 20 * MINUTE);
        expect((await deliveries(object)).map(({ state }) => state)).toEqual(["succeeded", "succeeded"]);
      }
    });

    it("builds the older commit first when a machine goes away with it", async () => {
      const object = await seed(QUEUE);
      await pushes(object, "a");
      expect(await claim(object)).not.toBeNull();
      await runInDurableObject(stub(object), (instance) => void instance.online.delete("mac"));
      await pushes(object, "b");
      for (let turn = 0; turn < 4; turn++) {
        await passes(object, 4 * MINUTE);
        if (github.runs.at(-1)?.status === "queued") github.end("success");
      }
      expect(built()).toBe("ab");
    });

    it("lets a commit of another branch go on, and two that both started never wait for each other", async () => {
      const keyed = await seed({ ...QUEUE, concurrency: { mode: "queue", key: "branch" } }, false);
      await pushes(keyed, "a");
      nothing();
      await runInDurableObject(stub(keyed), (instance) => void instance.online.add("mac"));
      await passes(keyed, 20 * MINUTE);
      await sends(keyed, "push", { ref: "refs/heads/work", after: "c".repeat(40), pusher: { name: "ann" } });
      const both = [await claim(keyed), await claim(keyed)];
      expect(both.every((each) => each !== null)).toBe(true);

      github = new GitHub();
      vi.stubGlobal("fetch", github.fetch);
      const object = await seed(QUEUE, false);
      await pushes(object, "a");
      await pushes(object, "b");
      nothing();
      await runInDurableObject(stub(object), (instance) => void instance.online.add("mac"));
      await passes(object, 20 * MINUTE);
      // A kitshn of before could start the newer one in between.
      await inDb(object, (sql) =>
        sql.exec(
          "UPDATE deliveries SET target = 'machine', attempt = 1, attempt_base = 1, next_at = 0, start_by = NULL WHERE attempt = 0",
        ),
      );
      const [older, newer] = await only(object);
      const first = (await claim(object))!;
      expect(first.deliveryId).toBe(older!["id"]);
      await complete(object, first, 0);
      const second = (await claim(object))!;
      expect(second.deliveryId).toBe(newer!["id"]);
      expect(await complete(object, second, 0)).toBe("ok");
    });

    it("starts the newer commit at once when somebody stops the older one between two rounds", async () => {
      const object = await seed(QUEUE, false);
      await pushes(object, "a");
      await pushes(object, "b");
      nothing();
      // The machine is back, so the next round waits for it.
      await runInDurableObject(stub(object), (instance) => void instance.online.add("mac"));
      await passes(object, 20 * MINUTE);
      const [older] = await only(object);
      expect([older!["state"], built()]).toEqual(["pending", "a"]);
      await stop(object, older!["id"] as string);
      // No alarm ran.
      expect(built()).toBe("ab");
    });

    it("keeps the release of a tag for the older run too", async () => {
      const spec = { ...FALLBACK, files: ["*.dmg"], concurrency: { mode: "queue", limit: 5 } };
      const object = await seed(spec, false);
      await tag(object, "v1", "a".repeat(40));
      clock.passes(1000);
      await tag(object, "v1", "b".repeat(40));
      // Another tag does not wait.
      await tag(object, "v2", "c".repeat(40));
      expect(built()).toBe("ac");
      nothing(github.runs[0]);
      await passes(object, 20 * MINUTE);
      expect(built()).toBe("aca");
    });
  });

  it("fences the late words of an older round, and a Stop of its Job", async () => {
    const object = await seed(FALLBACK);
    await tag(object);
    const first = (await claim(object))!;
    // The machine is silent, so its lease ends, and nobody else is there.
    await passes(object, 3 * MINUTE);
    await passes(object, 6 * MINUTE);
    expect(github.runs).toHaveLength(1);
    nothing();
    await passes(object, 20 * MINUTE);
    expect(await complete(object, first, 0)).toBe("fenced");
    const second = (await claim(object))!;
    const oldest = (await jobs(object)).at(-1)!;
    expect(await op(object, ana, "jobs.stop", { cardId: "shop", jobId: oldest.jobId })).toMatchObject({
      ok: false,
    });
    expect(await complete(object, first, 0)).toBe("fenced");
    expect(github.said.at(-1)).toBe("in_progress: Runs on our own machine (2 of 3)");
    expect(await complete(object, second, 0)).toBe("ok");
    expect(github.said.at(-1)).toBe("success: Passed");
  });

  it("starts one round when a second alarm comes while GitHub names the jobs", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    nothing();
    const came = meanwhile(
      (path) => path.endsWith("/jobs?per_page=100"),
      async () => void runInDurableObject(stub(object), (instance) => instance.alarm()),
    );
    await passes(object, 20 * MINUTE);
    expect([came(), github.runs.length, looks(), github.checks.length]).toEqual([true, 2, 1, 1]);
    expect(await only(object)).toMatchObject([{ attempt: 2, attempt_base: 1 }]);
  });

  it("knows the time of its next step in each state", async () => {
    const seconds = (object: string) =>
      runInDurableObject(stub(object), (instance) => {
        const inside = instance as unknown as {
          events(): { nextDue(now: number): number | null };
          checkDue(): number | null;
        };
        const now = Date.now();
        return [inside.events().nextDue(now), inside.checkDue()].map((at) =>
          at === null ? null : Math.round((at - now) / 1000),
        );
      });
    const [waits, onMachine, onGitHub] = [
      // Why it waits can change, so kitshn looks again.
      [FALLBACK_AFTER_MS / 1000, 30],
      [120, null],
      [3 * 24 * 60 * 60, 30],
    ];
    const object = await seed(FALLBACK);
    await tag(object);
    for (let round = 1; round <= 3; round++) {
      expect(await seconds(object), `waits, round ${round}`).toEqual(waits);
      const lease = (await claim(object))!;
      expect(await seconds(object), `on a machine, round ${round}`).toEqual(onMachine);
      await complete(object, lease, 75);
      expect(await seconds(object), `at GitHub, round ${round}`).toEqual(onGitHub);
      nothing();
      await passes(object, 20 * MINUTE);
    }
    expect(await seconds(object)).toEqual([null, null]);
  });

  it.each(["delete", "card", "machine"])("ends a waiting round with its %s", async (how) => {
    const object = await seed(FALLBACK);
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    nothing();
    await passes(object, 20 * MINUTE);
    const { data } = await op(object, ana, "subscriptions.list", {});
    const [{ id: subscriptionId }] = data!["subscriptions"] as [{ id: string }];
    if (how === "delete") await op(object, ana, "subscriptions.delete", { subscriptionId });
    if (how === "card") await op(object, ana, "card.delete", { cardId: "shop" });
    if (how === "machine") await inDb(object, (sql) => sql.exec("DELETE FROM cards WHERE id = 'mac'"));
    await settle(object);
    for (let turn = 0; turn < 3; turn++) await passes(object, 20 * MINUTE);
    expect(github.said.at(-1)).toBe(how === "machine" ? "failure: It did not start" : "cancelled: Cancelled");
    expect(github.runs).toHaveLength(1);
    expect((await checksDue(object)).every((due) => due === null)).toBe(true);
    const open = await inDb(object, (sql) =>
      sql.exec("SELECT 1 FROM jobs WHERE state IN ('queued', 'running')").toArray(),
    );
    expect(open).toEqual([]);
  });

  it("goes to GitHub at once when the machine that is left fell silent, but not while it starts again", async () => {
    const object = await seed(FALLBACK);
    await addMachine(object, "pi");
    await runInDurableObject(stub(object), (instance) => void instance.online.add("pi"));
    const { data } = await op(object, ana, "subscriptions.list", {});
    const [{ id: subscriptionId }] = data!["subscriptions"] as [{ id: string }];
    const spec = { ...release, ...FALLBACK, runOn: ["mac", "pi"] };
    await op(object, ana, "subscriptions.update", { subscriptionId, spec });
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    expect(github.said.at(-1)).toBe("in_progress: Waits for the next machine");
    const leaves = (silent: boolean) =>
      runInDurableObject(stub(object), (instance, { storage: { sql } }) => {
        instance.online.delete("pi");
        if (silent) instance.machineFellSilent();
        else instance.machineWentOffline("pi" as CardId, Date.now());
        return sql.exec("SELECT target FROM deliveries").toArray();
      });
    expect(await leaves(false)).toEqual([{ target: "machine" }]);
    expect(await leaves(true)).toEqual([{ target: "edge-fallback" }]);
  });

  it("gives each of two machines one chance in a round", async () => {
    const object = await seed(FALLBACK);
    await addMachine(object, "pi");
    await runInDurableObject(stub(object), (instance) => instance.online.add("pi"));
    const { data } = await op(object, ana, "subscriptions.list", {});
    const [{ id: subscriptionId }] = data!["subscriptions"] as [{ id: string }];
    const spec = { ...release, ...FALLBACK, runOn: ["mac", "pi"] };
    await op(object, ana, "subscriptions.update", { subscriptionId, spec });
    await tag(object);
    const had: string[] = [];
    const machines = { mac, pi: { verifier: "place", externalId: "pi" } };
    const asks = async (code: number) => {
      for (const name of ["mac", "pi", "mac", "pi"] as const) {
        const { data: got } = await op(object, machines[name], "deliveries.claim", { pinnedRecipes: true });
        const lease = got?.["delivery"] as Lease | null;
        if (!lease) continue;
        had.push(name);
        const outcome = { _tag: "exited", code: name === "pi" ? code : 75, signal: null };
        await op(object, machines[name], "deliveries.complete", {
          deliveryId: lease.deliveryId,
          attempt: lease.attempt,
          outcome,
        });
        await settle(object);
      }
    };
    await asks(75);
    nothing();
    await passes(object, 20 * MINUTE);
    await asks(1);
    expect(had).toEqual(["mac", "pi", "mac", "pi"]);
    expect(github.said.at(-1)).toBe("failure: Failed with exit code 1");
    expect(github.runs).toHaveLength(1);
  });

  it("starts nothing during a Pause, and goes on after it", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.nobody();
    expect(await op(object, ana, "pause.set", { paused: true })).toMatchObject({ ok: true });
    await passes(object, 20 * MINUTE);
    await passes(object, 20 * MINUTE);
    expect(github.runs).toHaveLength(1);
    expect(await op(object, ana, "pause.set", { paused: false })).toMatchObject({ ok: true });
    await settle(object);
    await passes(object, MINUTE);
    expect(github.runs).toHaveLength(2);
  });
});

describe("an edit of a build", () => {
  const FALLBACK = { fallback: "build.yml" };
  const QUEUE = { on: "github.pushed", concurrency: { mode: "queue" } };
  const OTHER = { handler: { kind: "command", run: "make other" } };
  const AGAIN = "in_progress: The settings of this build changed, so it starts again";
  const listOf = async (object: string) => {
    const { data } = await op(object, ana, "subscriptions.list", {});
    return data!["subscriptions"] as { id: string; version: number; spec: object }[];
  };
  /** Changes the only subscription, as its owner does. */
  async function edits(object: string, more: object) {
    const [{ id: subscriptionId, spec }] = (await listOf(object)) as unknown as [
      { id: string; spec: object },
    ];
    const { error } = await op(object, ana, "subscriptions.update", {
      subscriptionId,
      spec: { ...spec, ...more },
    });
    expect(error?.message).toBeUndefined();
    await settle(object);
  }
  type Open = { id: string; state: string; error: string | null; attempt: number; version: number };
  const runs = (object: string) =>
    inDb(object, (sql) =>
      sql
        .exec<Open>(
          "SELECT id, state, error, attempt, subscription_version AS version FROM deliveries ORDER BY subscription_version, created_at",
        )
        .toArray(),
    );
  const ended = async (object: string) => {
    expect((await checksDue(object)).every((due) => due === null)).toBe(true);
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT 1 FROM jobs WHERE state IN ('queued','running')").toArray(),
      ),
    ).toEqual([]);
  };

  /** Brings a build into each state that it can have while it goes on. */
  const STATES: Record<string, { online: boolean; reach(object: string): Promise<Lease | null> }> = {
    "waits for a machine": { online: true, reach: async () => null },
    "runs on a machine": { online: true, reach: (object) => claim(object) },
    "waits for the next machine": {
      online: true,
      async reach(object) {
        await complete(object, (await claim(object))!, 75);
        github.nobody();
        await passes(object, 20 * MINUTE);
        return null;
      },
    },
    "runs on GitHub Actions": { online: false, reach: async () => null },
  };

  it.each(Object.entries(STATES))(
    "goes on in the same check with the new settings when it %s",
    async (_name, { online, reach }) => {
      const object = await seed(FALLBACK, online);
      await tag(object);
      const lease = await reach(object);
      const before = github.runs.length;
      await edits(object, OTHER);
      if (online) expect(github.said).toContain(AGAIN);
      else
        expect(github.checks[0]!.output.summary).toContain(
          "The settings of this build changed, so it started again.",
        );
      if (lease !== null) {
        // Nothing of the old version counts any more.
        expect(await op(object, mac, "deliveries.heartbeat", lease)).toMatchObject({
          data: { status: "canceled" },
        });
        expect(await complete(object, lease, 0)).toBe("fenced");
        expect(github.said.at(-1)).toBe(AGAIN);
      }
      if (online) {
        const next = (await claim(object))!;
        expect(next).toMatchObject({ handler: OTHER.handler });
        expect(await complete(object, next, 0)).toBe("ok");
      } else {
        await passes(object, 5 * MINUTE);
        expect(github.runs.map(({ conclusion }) => conclusion)).toEqual(["cancelled", null]);
        github.end("success");
      }
      for (let turn = 0; turn < 3; turn++) await passes(object, 20 * MINUTE);
      expect(github.checks).toHaveLength(1);
      expect(github.said.at(-1)).toBe(online ? "success: Passed" : "success: Passed on GitHub Actions");
      expect(github.said.filter((said) => said.startsWith("cancelled"))).toEqual([]);
      expect(github.runs).toHaveLength(before + (online ? 0 : 1));
      const old = ["canceled", "The settings of this build changed, and a new run took its place."];
      // What only waited is still the same run.
      const ran = lease !== null || !online;
      expect((await runs(object)).map(({ state, error }) => [state, error])).toEqual([
        ...(ran ? [old] : []),
        ["succeeded", null],
      ]);
      await ended(object);
    },
  );

  it.each(Object.entries(STATES))(
    "leaves it alone when only a limit changed and it %s",
    async (_name, { online, reach }) => {
      const object = await seed(FALLBACK, online);
      await tag(object);
      const lease = await reach(object);
      const [said, [before]] = [[...github.said], await runs(object)];
      await edits(object, { timeout: 1_800_000, notify: "always" });
      expect(github.said).toEqual(said);
      expect(await runs(object)).toEqual([{ ...before, version: 2 }]);
      if (online) expect(await complete(object, lease ?? (await claim(object))!, 0)).toBe("ok");
      else github.end("success");
      await passes(object, 20 * MINUTE);
      expect(github.said.at(-1)).toMatch(/^success/);
      await ended(object);
    },
  );

  it("takes prerelease together with files", async () => {
    const object = await seed({ files: ["*.dmg"] });
    await edits(object, { prerelease: false });
    await tag(object);
    expect(await claim(object)).toMatchObject({ files: ["*.dmg"], prerelease: false });
  });

  it("counts its rounds from the start again", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    for (let round = 0; round < 2; round++) {
      github.nobody();
      await passes(object, 20 * MINUTE);
    }
    await edits(object, OTHER);
    for (let round = 0; round < 3; round++) {
      await passes(object, 20 * MINUTE);
      github.nobody();
    }
    await passes(object, 20 * MINUTE);
    expect(github.runs).toHaveLength(6);
    expect(github.said.at(-1)).toBe("failure: No machine was free");
    expect(github.checks).toHaveLength(1);
  });

  it("ends with the reason when it does not take the commit any more", async () => {
    const object = await seed({ ...FALLBACK, on: "github.pushed" }, false);
    await push(object, "main");
    await edits(object, { where: { subject: "shop", match: { branch: "release" } } });
    await passes(object, 5 * MINUTE);
    expect(github.said.at(-1)).toBe("cancelled: The settings of this build changed");
    expect(github.checks[0]!.output.summary).toContain("it does not take this commit any more");
    expect(github.runs.map(({ conclusion }) => conclusion)).toEqual(["cancelled"]);
    expect(await runs(object)).toHaveLength(1);
    await ended(object);
  });

  it("starts nothing that a new event would not start either, and names no reason on the commit", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    await inDb(object, relink);
    await edits(object, OTHER);
    expect(await op(object, mac, "deliveries.heartbeat", lease)).toMatchObject({
      data: { status: "canceled" },
    });
    expect(await claim(object)).toBeNull();
    expect(github.said.at(-1)).toBe("cancelled: The settings of this build changed");
    expect(github.checks[0]!.output.summary).toContain("It did not start again.");
    expect(github.checks[0]!.output.summary).not.toContain("another repository");
    expect((await runs(object)).map(({ error }) => error)).toEqual([
      expect.stringContaining("another repository"),
    ]);
  });

  it("ends a run with its right also after an edit that left it alone", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    await edits(object, { timeout: 1_800_000 });
    const beat = async () => (await op(object, mac, "deliveries.heartbeat", lease)).data;
    expect(await beat()).toMatchObject({ status: "ok" });
    await inDb(object, relink);
    expect(await beat()).toMatchObject({ status: "canceled" });
  });

  it("stops at once on a machine that the new version does not name", async () => {
    const object = await seed();
    await addMachine(object, "pi");
    await runInDurableObject(stub(object), (instance) => instance.online.add("pi"));
    await tag(object);
    const lease = (await claim(object))!;
    await edits(object, { runOn: "pi" });
    expect(await op(object, mac, "deliveries.heartbeat", lease)).toMatchObject({
      data: { status: "canceled" },
    });
    await op(object, mac, "deliveries.stopped", lease);
    expect(await claim(object)).toBeNull();
    const pi = { verifier: "place", externalId: "pi" };
    const { data } = await op(object, pi, "deliveries.claim", { pinnedRecipes: true });
    expect(data).toMatchObject({ delivery: { attempt: 1 } });
  });

  it("keeps the order of a queue", async () => {
    const object = await seed({ on: "github.pushed", concurrency: { mode: "queue" } });
    for (const letter of ["a", "b", "c"]) {
      clock.passes(1000);
      const more = { after: letter.repeat(40), pusher: { name: "ann" } };
      await sends(object, "push", { ref: "refs/heads/main", ...more });
    }
    await edits(object, OTHER);
    const order: string[] = [];
    for (let turn = 0; turn < 3; turn++) {
      const lease = (await claim(object)) as Lease & { event: { data: { sha: string } } };
      order.push(lease.event.data.sha[0]!);
      await complete(object, lease, 0);
    }
    expect(order).toEqual(["a", "b", "c"]);
    expect(github.checks).toHaveLength(3);
  });

  it("keeps a commit that ran in front of the newer ones in a queue", async () => {
    const object = await seed({ on: "github.pushed", concurrency: { mode: "queue" } });
    for (const letter of ["a", "b"]) await pushes(object, letter);
    const old = (await claim(object))!;
    await edits(object, OTHER);
    // The old run of the first one may still go on, so the second one does not start either.
    expect(await claim(object)).toBeNull();
    await op(object, mac, "deliveries.stopped", old);
    const order: string[] = [];
    for (let turn = 0; turn < 2; turn++) {
      const lease = (await claim(object)) as Lease & { event: { data: { sha: string } } };
      order.push(lease.event.data.sha[0]!);
      expect(await claim(object)).toBeNull();
      await complete(object, lease, 0);
    }
    expect(order).toEqual(["a", "b"]);
  });

  it("finds its check when the answer to the first one got lost, and Re-run on GitHub finds the run", async () => {
    const object = await seed();
    github.loses = /POST .*check-runs/;
    await tag(object);
    await edits(object, OTHER);
    await passes(object, 5 * MINUTE);
    await edits(object, { handler: { kind: "command", run: "make third" } });
    await passes(object, 5 * MINUTE);
    await complete(object, (await claim(object))!, 1);
    expect(github.checks).toHaveLength(1);
    expect(github.said.at(-1)).toBe("failure: Failed with exit code 1");
    const check = { external_id: github.checks[0]!.external_id, head_sha: SHA };
    expect(await sends(object, "check_run", { action: "rerequested", check_run: check })).toBe(1);
    expect(await claim(object)).toMatchObject({ handler: { run: "make third" } });
  });

  it("does not touch it with a deploy that changes nothing, or only the code of the function", async () => {
    const REVISION = "c".repeat(40);
    const fn = (revision: string) => ({
      handler: { kind: "recipe", repo: "shop", path: "kitshn.recipe.ts", export: "release", revision },
    });
    for (const [first, second, changed] of [
      [{}, {}, 0],
      [fn(SHA), fn(SHA), 0],
      [fn(SHA), fn(REVISION), 1],
    ] as const) {
      const recipe = { source: "acme/shop", name: "release" };
      const deploys = async (object: string, more: object) => {
        const expected = (await listOf(object)).map(({ id, version }) => ({ id, version }));
        const input = { source: "acme/shop", expected, keep: [], specs: [{ ...release, recipe, ...more }] };
        const { data, error } = await op(object, ana, "subscriptions.replace", input);
        expect(error?.message).toBeUndefined();
        await settle(object);
        return data!["changed"];
      };
      github = new GitHub();
      vi.stubGlobal("fetch", github.fetch);
      const object = await seed();
      const [{ id: subscriptionId }] = (await listOf(object)) as unknown as [{ id: string }];
      await op(object, ana, "subscriptions.delete", { subscriptionId });
      expect(await deploys(object, first)).toBe(1);
      await tag(object);
      const lease = (await claim(object))!;
      const said = [...github.said];
      expect(await deploys(object, second)).toBe(changed);
      expect(await op(object, mac, "deliveries.heartbeat", lease)).toMatchObject({ data: { status: "ok" } });
      expect(github.said).toEqual(said);
      expect(await complete(object, lease, 0)).toBe("ok");
      expect(github.said.at(-1)).toBe("success: Passed");
      expect(await runs(object)).toHaveLength(1);
    }
  });

  /** An edit without the wait for the background, so that it can come during a call of GitHub. */
  async function edit(object: string, more: object) {
    const [{ id: subscriptionId, spec }] = (await listOf(object)) as unknown as [
      { id: string; spec: object },
    ];
    const input = { subscriptionId, spec: { ...spec, ...more } };
    const { error } = await op(object, ana, "subscriptions.update", input);
    expect(error?.message).toBeUndefined();
  }
  const rows = (object: string) =>
    inDb(object, (sql) =>
      sql
        .exec<{ state: string; error: string | null; at: string; sha: string }>(
          `SELECT state, error, json_extract(attempts,'$[#-1].state') AS at, json_extract(event,'$.data.sha') AS sha
           FROM deliveries ORDER BY subscription_version, created_at, id`,
        )
        .toArray(),
    );
  const pushes = async (object: string, letter: string, branch = "main") => {
    clock.passes(1000);
    await sends(object, "push", {
      ref: `refs/heads/${branch}`,
      after: letter.repeat(40),
      pusher: { name: "ann" },
    });
  };

  it.each([{}, { concurrency: { mode: "queue" } }])(
    "never builds one commit twice at the same time on machines: %j",
    async (more) => {
      const object = await seed(more);
      await tag(object);
      const old = (await claim(object))!;
      await edit(object, OTHER);
      await settle(object);
      // The old process still runs: its machine did not ask or answer yet.
      expect((await rows(object))[0]).toMatchObject({ state: "canceled", at: "stopping" });
      expect(await claim(object)).toBeNull();
      await op(object, mac, "deliveries.stopped", old);
      await settle(object);
      expect(await claim(object)).toMatchObject({ attempt: 1 });
    },
  );

  it("cancels the old workflow before it starts the new one", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.calls.length = 0;
    await edit(object, OTHER);
    await settle(object);
    await passes(object, 5 * MINUTE);
    const calls = github.calls.filter((each) => /dispatches|cancel/.test(each));
    expect(calls.map((each) => (each.includes("cancel") ? "cancel" : "dispatch"))).toEqual([
      "cancel",
      "dispatch",
    ]);
  });

  it.each(["edit", "stop"])("cancels the workflow when an %s comes while GitHub starts it", async (how) => {
    const object = await seed(FALLBACK, false);
    const came = meanwhile(
      (path) => path.includes("/dispatches"),
      async () => {
        if (how === "edit") return edit(object, OTHER);
        const [{ id: deliveryId }] = (await deliveries(object)) as unknown as [{ id: string }];
        return op(object, ana, "deliveries.cancel", { deliveryId });
      },
    );
    await tag(object);
    for (let turn = 0; turn < 3; turn++) await passes(object, 5 * MINUTE);
    expect(came()).toBe(true);
    expect(github.runs[0]!.conclusion).toBe("cancelled");
  });

  it("leaves one workflow for the release of a tag when an edit comes while GitHub starts it", async () => {
    const files = { files: ["dist/*"] };
    const object = await seed({ ...FALLBACK, ...files }, false);
    meanwhile(
      (path) => path.includes("/dispatches"),
      () => edit(object, OTHER),
    );
    await tag(object);
    for (let turn = 0; turn < 3; turn++) await passes(object, 5 * MINUTE);
    expect(github.runs.filter(({ conclusion }) => conclusion === null)).toHaveLength(1);
  });

  it("keeps one check when an edit comes while GitHub makes it", async () => {
    const object = await seed();
    const came = meanwhile(
      (path) => path.endsWith("/check-runs"),
      () => edit(object, OTHER),
    );
    await tag(object);
    for (let turn = 0; turn < 3; turn++) await passes(object, 5 * MINUTE);
    expect(came()).toBe(true);
    await complete(object, (await claim(object))!, 0);
    await passes(object, 5 * MINUTE);
    expect(github.checks).toHaveLength(1);
    expect(github.said.at(-1)).toBe("success: Passed");
  });

  it("ends a build that edits its own subscription each time, and a person can start it again", async () => {
    const object = await seed();
    await tag(object);
    let started = 0;
    for (; started < 25; started++) {
      const lease = await claim(object);
      if (lease === null) break;
      await edit(object, { handler: { kind: "command", run: `make ${started}` } });
      await settle(object);
      await op(object, mac, "deliveries.stopped", lease);
      await settle(object);
    }
    // The first run, and three times again.
    expect(started).toBe(4);
    expect(github.said.at(-1)).toBe("cancelled: The settings of this build changed");
    expect(github.checks[0]!.output.summary).toContain("does not start again by itself");
    const [last] = (await deliveries(object)) as unknown as [{ id: string }];
    await again(object, last.id);
    expect(await claim(object)).toMatchObject({ attempt: 1 });
  });

  it.each([{ catchUp: true }, {}])(
    "keeps each commit that waits while the machine is away: %j",
    async (more) => {
      const object = await seed({ on: "github.pushed", concurrency: { mode: "queue" }, ...more });
      for (const letter of ["a", "b", "c"]) await pushes(object, letter);
      await runInDurableObject(stub(object), (instance) => void instance.online.delete("mac"));
      await passes(object, MINUTE);
      // Without an edit all three wait on.
      expect((await rows(object)).map(({ state }) => state)).toEqual(["pending", "pending", "pending"]);
      await edit(object, OTHER);
      await settle(object);
      const open = (await rows(object)).filter(({ state }) => state === "pending");
      expect(open.map(({ sha }) => sha[0])).toEqual(["a", "b", "c"]);
    },
  );

  it("says that the event of the build changed", async () => {
    const object = await seed();
    const [{ id: first, spec: made }] = (await listOf(object)) as unknown as [{ id: string; spec: object }];
    await op(object, ana, "subscriptions.delete", { subscriptionId: first });
    const spec = { ...made, recipe: { source: "acme/shop", name: "release" } };
    const input = { source: "acme/shop", expected: [], keep: [], specs: [spec] };
    expect((await op(object, ana, "subscriptions.replace", input)).error?.message).toBeUndefined();
    const [{ id, version }] = (await listOf(object)) as unknown as [{ id: string; version: number }];
    await tag(object);
    const { error } = await op(object, ana, "subscriptions.replace", {
      source: "acme/shop",
      expected: [{ id, version }],
      keep: [],
      specs: [{ ...spec, on: "github.pushed" }],
    });
    expect(error?.message).toBeUndefined();
    await settle(object);
    expect(github.said.at(-1)).toMatch(/^cancelled/);
    expect(github.checks[0]!.output.summary).toContain("it waits for another event now");
  });

  it("waits until the old run let go of the release", async () => {
    const object = await seed({ files: ["dist/*"] });
    await tag(object);
    const old = (await claim(object))!;
    await edit(object, OTHER);
    await settle(object);
    expect(await claim(object)).toBeNull();
    await op(object, mac, "deliveries.stopped", old);
    expect(await claim(object)).toMatchObject({ attempt: 1 });
  });

  it("goes with cancel-previous", async () => {
    const object = await seed({ on: "github.pushed", concurrency: { mode: "cancel-previous" } });
    await pushes(object, "a");
    await claim(object);
    await edit(object, OTHER);
    await pushes(object, "b");
    await edit(object, { handler: { kind: "command", run: "make third" } });
    await settle(object);
    const open = (await rows(object)).filter(({ state }) => state === "pending" || state === "leased");
    expect(open.map(({ sha }) => sha[0])).toEqual(["b"]);
    expect(github.checks).toHaveLength(2);
    expect(github.checks[0]!.conclusion).toBe("cancelled");
  });

  it("waits for a machine when the edit takes the fallback away", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    const [{ id: subscriptionId, spec }] = (await listOf(object)) as unknown as [
      { id: string; spec: object },
    ];
    const { fallback: _gone, ...without } = spec as { fallback?: string };
    await op(object, ana, "subscriptions.update", { subscriptionId, spec: without });
    await settle(object);
    for (let turn = 0; turn < 2; turn++) await passes(object, 5 * MINUTE);
    expect(github.runs.map(({ conclusion }) => conclusion)).toEqual(["cancelled"]);
    expect(github.said.at(-1)).toBe(AGAIN);
    await runInDurableObject(stub(object), (instance) => void instance.online.add("mac"));
    expect(await claim(object)).toMatchObject({ handler: { run: "make release" } });
  });

  it.each([{}, { concurrency: { mode: "queue" } }, { files: ["dist/*"] }])(
    "waits for the end of a workflow that GitHub needs a while to cancel: %j",
    async (more) => {
      const object = await seed({ ...FALLBACK, ...more }, false);
      await tag(object);
      vi.stubGlobal("fetch", async (input: string, init: Init) =>
        input.endsWith("/cancel") ? new Response(null, { status: 202 }) : github.fetch(input, init),
      );
      await edit(object, OTHER);
      await settle(object);
      for (let turn = 0; turn < 2; turn++) await passes(object, MINUTE);
      expect(github.runs.map(({ conclusion }) => conclusion)).toEqual([null]);
      github.end("cancelled", github.runs[0]);
      for (let turn = 0; turn < 2; turn++) await passes(object, 5 * MINUTE);
      expect(github.runs).toHaveLength(2);
    },
  );

  it.each([true, false])("does the same for two Re-runs with and without an edit: %s", async (edited) => {
    const object = await seed();
    await tag(object);
    if (edited) await edit(object, OTHER);
    await settle(object);
    await complete(object, (await claim(object))!, 1);
    const check = { external_id: github.checks[0]!.external_id, head_sha: SHA };
    expect(await sends(object, "check_run", { action: "rerequested", check_run: check })).toBe(1);
    expect(await sends(object, "check_run", { action: "rerequested", check_run: check })).toBe(1);
    expect(github.checks).toHaveLength(3);
  });

  it("does not wait for a machine that went away with the old run longer than its lease", async () => {
    const object = await seed();
    await addMachine(object, "pi");
    await runInDurableObject(stub(object), (instance) => instance.online.add("pi"));
    await tag(object);
    await claim(object);
    await edits(object, { ...OTHER, runOn: "pi" });
    const claims = async () => {
      const pi = { verifier: "place", externalId: "pi" };
      return (await op(object, pi, "deliveries.claim", { pinnedRecipes: true })).data!["delivery"];
    };
    expect(await claims()).toBeNull();
    // Nobody hears of the old machine again.
    await passes(object, 2 * MINUTE);
    expect(await claims()).toMatchObject({ attempt: 1 });
  });

  it("writes few rows for what waits, and starts nothing over the daily limit until midnight", async () => {
    const spent = (object: string) =>
      inDb(object, (sql) =>
        Number(
          sql.exec<{ v: string }>("SELECT value AS v FROM meta WHERE key LIKE 'event_rows:%'").toArray()[0]
            ?.v ?? 0,
        ),
      );
    const object = await seed({ on: "github.pushed", concurrency: { mode: "queue" } });
    for (const letter of "0123456789") await pushes(object, letter);
    const before = await spent(object);
    await edit(object, OTHER);
    expect((await spent(object)) - before).toBeLessThan(10 * 10);
    await settle(object);
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    await inDb(object, (sql) => putMeta(sql, `event_rows:${day}`, "50000"));
    await edit(object, { handler: { kind: "command", run: "make third" } });
    await settle(object);
    expect(await claim(object)).toBeNull();
    await passes(object, 24 * 60 * MINUTE);
    expect(await claim(object)).toMatchObject({ handler: { run: "make third" } });
  });

  it.each(["filter", "too often"])(
    "keeps the room of a queue until the stopped build is gone: %s",
    async (how) => {
      const object = await seed(QUEUE);
      await pushes(object, "a", "release");
      if (how === "too often")
        for (let each = 0; each < 3; each++) {
          const lease = (await claim(object))!;
          await edit(object, { handler: { kind: "command", run: `make ${each}` } });
          await op(object, mac, "deliveries.stopped", lease);
        }
      await pushes(object, "b");
      const old = (await claim(object))!;
      expect(old).toMatchObject({ event: { data: { branch: "release" } } });
      if (how === "filter") await edit(object, { where: { subject: "shop", match: { branch: "main" } } });
      else await edit(object, OTHER);
      // The process of the first one can still write.
      expect(await claim(object)).toBeNull();
      await op(object, mac, "deliveries.stopped", old);
      expect(await claim(object)).toMatchObject({ event: { data: { branch: "main" } } });
    },
  );

  it("keeps the room also when a second edit changes the key", async () => {
    const object = await seed(QUEUE);
    await pushes(object, "a");
    await pushes(object, "b");
    const old = (await claim(object))!;
    await edit(object, OTHER);
    expect(await claim(object)).toBeNull();
    await edit(object, { concurrency: { mode: "queue", key: "branch" } });
    expect(await claim(object)).toBeNull();
    await op(object, mac, "deliveries.stopped", old);
    expect(await claim(object)).not.toBeNull();
  });

  it.each(["down", "refuses"])(
    "waits an hour at most for a GitHub that does not end the workflow: %s",
    async (how) => {
      const object = await seed({ ...QUEUE, ...FALLBACK }, false);
      await pushes(object, "a");
      expect(github.runs).toHaveLength(1);
      if (how === "down") github.down = true;
      else
        github.refuses = {
          path: /actions\/runs/,
          status: 403,
          message: "Resource not accessible by integration",
        };
      await edit(object, OTHER);
      await pushes(object, "b");
      await runInDurableObject(stub(object), (instance) => void instance.online.add("mac"));
      let hours = 0;
      for (; hours < 100; hours++) {
        const open = await inDb(object, (sql) =>
          sql.exec("SELECT 1 FROM deliveries WHERE state = 'canceled' AND next_at IS NOT NULL").toArray(),
        );
        if (open.length === 0) break;
        await passes(object, 60 * MINUTE);
      }
      expect(hours).toBeGreaterThan(0);
      expect(hours).toBeLessThanOrEqual(2);
    },
  );

  it("waits for a machine that is away when an edit names it, also after another one gave it back", async () => {
    const object = await seed();
    await addMachine(object, "pi");
    await addMachine(object, "nas");
    await runInDurableObject(stub(object), (instance) => instance.online.add("pi"));
    await edit(object, { runOn: ["mac", "pi"] });
    await tag(object);
    await complete(object, (await claim(object))!, 75);
    expect((await rows(object))[0]).toMatchObject({ state: "pending" });
    await edit(object, { runOn: "nas" });
    await passes(object, MINUTE);
    expect((await rows(object))[0]).toMatchObject({ state: "pending" });
  });

  it("waits for it as one that never started", async () => {
    const object = await seed();
    await addMachine(object, "nas");
    await tag(object);
    await edit(object, { runOn: "nas" });
    await passes(object, MINUTE);
    expect((await rows(object))[0]).toMatchObject({ state: "pending" });
  });

  it.each(["a Stop of the new run", "an edit without the queue"])(
    "gives the room free while GitHub does not end the old workflow: %s",
    async (how) => {
      const object = await seed({ ...QUEUE, ...FALLBACK }, false);
      await pushes(object, "a");
      const message = "Resource not accessible by integration";
      github.refuses = { path: /actions\/runs/, status: 403, message };
      await edits(object, OTHER);
      await runInDurableObject(stub(object), (instance) => void instance.online.add("mac"));
      await pushes(object, "b");
      if (how === "a Stop of the new run") {
        const { id } = (await runs(object)).find(
          ({ state, version }) => state === "pending" && version === 2,
        )!;
        await stop(object, id);
        // The old workflow can still write, for an hour at most.
        expect(await claim(object)).toBeNull();
        expect(github.runs).toHaveLength(1);
        await passes(object, 61 * MINUTE);
        // No machine took it for five minutes, so GitHub builds it.
        expect(github.runs[1]!.inputs["sha"]).toBe("b".repeat(40));
      } else {
        await edits(object, { concurrency: undefined });
        expect(await claim(object)).toMatchObject({ event: { data: { sha: "b".repeat(40) } } });
      }
    },
  );
});
