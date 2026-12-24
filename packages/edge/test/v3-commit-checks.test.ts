// What a commit shows on GitHub for a run of kitshn, and the run on GitHub Actions that takes its place
// (events/commit-check, events/fallback). The real calls of `github-app.ts` go to a stand-in for GitHub.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { Printed } from "@kitshn/core";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMeta, putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { FALLBACK_AFTER_MS } from "../src/v3/kernel/pubsub.ts";
import { webhookSecret } from "../src/v3/plugins/github-webhook.ts";
import { githubWebhook } from "../src/v3/worker.ts";
import { inDb, stub, wire } from "./kernel.ts";
import { addMachine, ana, bob, op, seed as seedMap, send } from "./new-app.ts";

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
  readonly created: number;
  status: string;
  conclusion: string | null;
}
/** GitHub, as its API answers now. */
class GitHub {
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
  /** GitHub before 2026-03-10 names no run in the answer of a dispatch. */
  namesRun = true;
  #ids = 100;

  start(file: string, ref: string, inputs: Record<string, string>) {
    const run = {
      id: ++this.#ids,
      file,
      ref,
      inputs,
      created: Date.now(),
      status: "queued",
      conclusion: null,
    };
    this.runs.push(run);
    return run;
  }
  readonly fetch = async (input: string, init: { method: string; body?: string }): Promise<Response> => {
    const url = new URL(input);
    const path = `${init.method} ${url.pathname}`;
    this.calls.push(path);
    if (this.down) throw new Error("GitHub is down");
    if (this.refuses?.path.test(path))
      return Response.json({ message: this.refuses.message }, { status: this.refuses.status });
    const answer = this.#answer(
      path,
      url.searchParams,
      init.body === undefined ? null : JSON.parse(init.body),
    );
    if (this.loses?.test(path)) {
      this.loses = null;
      throw new Error("The connection broke");
    }
    return answer;
  };
  #answer(path: string, query: URLSearchParams, body: Record<string, unknown> | null): Response {
    const ran = (run: Run) => ({
      id: run.id,
      status: run.status,
      conclusion: run.conclusion,
      run_attempt: 1,
      html_url: `https://github.com/acme/shop/actions/runs/${run.id}`,
    });
    if (path === "GET /app/installations") return Response.json([{ id: 5 }]);
    if (path === "POST /app/installations/5/access_tokens")
      return Response.json({ token: "t", expires_at: new Date(Date.now() + 60 * MINUTE).toISOString() });
    if (path === "GET /installation/repositories")
      return Response.json({ repositories: [{ id: 777, full_name: "acme/shop", default_branch: "main" }] });
    if (path === "POST /repos/acme/shop/check-runs") {
      const check = { id: ++this.#ids, ...body } as unknown as Check;
      this.checks.push(check);
      this.#say(check);
      return Response.json({ id: check.id, html_url: "https://github.com/x" });
    }
    if (path === `GET /repos/acme/shop/commits/${SHA}/check-runs`)
      return Response.json({
        check_runs: this.checks.filter(({ name }) => name === query.get("check_name")),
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
    const listed = /^GET \/repos\/acme\/shop\/actions\/workflows\/(.+)\/runs$/.exec(path)?.[1];
    if (listed !== undefined) {
      const since = Date.parse(query.get("created")!.slice(2));
      const found = this.runs.filter(
        (run) => run.file === listed && run.ref === query.get("branch") && run.created >= since,
      );
      return Response.json({ workflow_runs: found.map(ran) });
    }
    const [, runId, cancel] = /^\w+ \/repos\/acme\/shop\/actions\/runs\/(\d+)(\/cancel)?$/.exec(path) ?? [];
    const run = this.runs.find(({ id }) => id === Number(runId));
    if (run === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    if (cancel !== undefined) Object.assign(run, { status: "completed", conclusion: "cancelled" });
    return Response.json(ran(run));
  }
  #say = ({ status, conclusion, output }: Check) =>
    void this.said.push(`${status === "completed" ? conclusion : status}: ${output.title}`);
  readonly end = (conclusion: string, run = this.runs.at(-1)!) =>
    void Object.assign(run, { status: "completed", conclusion });
  readonly count = (path: RegExp) => this.calls.filter((each) => path.test(each)).length;
}

let github: GitHub;
let offset = 0;
beforeEach(() => {
  github = new GitHub();
  vi.stubGlobal("fetch", github.fetch);
  offset = 0;
  const clock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const setUp = (object: string, online = true) =>
  runInDurableObject(stub(object), async (instance) => {
    instance.app = { id: "1", key: KEY };
    if (online) instance.online.add("mac");
    await instance.stopReconciler();
  });
/** The object stops and starts again, with nothing but its database. */
async function restart(object: string, online = true) {
  await evictDurableObject(stub(object));
  await setUp(object, online);
}
const settle = (object: string) => runInDurableObject(stub(object), (instance) => instance.backgroundDone());
/** Time passes, and the alarm runs until nothing of a check is due. */
async function passes(object: string, ms: number) {
  offset += ms;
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
async function seed(spec: object = {}, online = true) {
  const object = await seedMap();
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
const tag = (object: string) =>
  sends(object, "push", { ref: "refs/tags/v1", after: "b".repeat(40), head_commit: { id: SHA } });
const push = (object: string, branch = "main") =>
  sends(object, "push", { ref: `refs/heads/${branch}`, after: SHA, pusher: { name: "ann" } });

type Lease = { readonly deliveryId: string; readonly attempt: number };
const claim = async (object: string) => {
  const answer = await op(object, mac, "deliveries.claim", { pinnedRecipes: true });
  await settle(object);
  return answer.data?.["delivery"] as Lease | null;
};
async function complete(object: string, lease: Lease, end: object | number, printed?: Printed) {
  const { data, error } = await op(object, mac, "deliveries.complete", {
    deliveryId: lease.deliveryId,
    attempt: lease.attempt,
    outcome: typeof end === "number" ? { _tag: "exited", code: end, signal: null } : end,
    ...(printed && { printed }),
  });
  expect(error?.message).toBeUndefined();
  await settle(object);
  return data?.["status"];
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
    ["finds no machine", 75, "failure: No machine could run it"],
  ])("tells a run that %s", async (_, end, says) => {
    const object = await seed();
    await tag(object);
    await complete(object, (await claim(object))!, end);
    expect(github.said.at(-1)).toBe(says);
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

  it("ends without the notes when GitHub refuses them", async () => {
    const object = await seed();
    await tag(object);
    const lease = (await claim(object))!;
    const answer = github.fetch;
    vi.stubGlobal("fetch", async (input: string, init: { method: string; body?: string }) =>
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
    const again = (more: object = {}) =>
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
    expect(await again({ external_id: "x" })).toBe(0);
    expect(await again()).toBe(1);
    // It runs already.
    expect(await again()).toBe(0);
    expect(github.checks).toHaveLength(2);
    expect(github.checks[1]!.external_id).not.toBe(check!.external_id);
    const second = (await claim(object))!;
    expect(second).toMatchObject({ deliveryId: first.deliveryId, attempt: 2 });
    await complete(object, second, 0);
    expect(github.said.at(-1)).toBe("success: Passed");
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

  it("starts once and follows it to its end when the object stops between any two calls", async () => {
    // The first try counts the calls, and each later one stops the object after one more of them.
    for (let stopsAfter = 0; stopsAfter < 40; stopsAfter++) {
      github = new GitHub();
      let broken = false;
      const object = await seed(FALLBACK, false);
      vi.stubGlobal("fetch", async (input: string, init: { method: string; body?: string }) => {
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
      expect(github.runs, `stopped after call ${stopsAfter + 1}`).toHaveLength(1);
      github.end("success");
      for (let step = 0; step < 3; step++) await life(() => passes(object, 60 * MINUTE));
      expect(github.runs).toHaveLength(1);
      expect(github.checks).toHaveLength(1);
      expect(github.said.at(-1)).toBe("success: Passed on GitHub Actions");
      expect(await deliveries(object)).toMatchObject([{ state: "succeeded" }]);
      if (github.calls.length <= stopsAfter) return;
    }
    throw new Error("The fallback never came to its end.");
  });

  it("starts it again only when GitHub shows no run of a lost start", async () => {
    const object = await seed(FALLBACK, false);
    // Somebody else started the same workflow long before.
    github.start("build.yml", "main", {}).created -= 60 * MINUTE;
    github.refuses = { path: /dispatches/, status: 502, message: "Bad gateway" };
    await tag(object);
    expect(github.runs).toHaveLength(1);
    github.refuses = null;
    // A run shows up a moment after the call, so one look is not enough.
    await passes(object, 31_000);
    expect(github.runs).toHaveLength(1);
    await passes(object, 5 * MINUTE);
    expect(github.runs).toHaveLength(2);
  });

  it("never takes the run of another commit for its own after a lost answer", async () => {
    const object = await seed(FALLBACK, false);
    await tag(object);
    github.loses = /dispatches/;
    await tag(object);
    await passes(object, MINUTE);
    const [first, second, ...more] = github.runs;
    expect(more).toEqual([]);
    github.end("success", first);
    github.end("failure", second);
    await passes(object, 60 * MINUTE);
    expect(github.checks.map(({ conclusion }) => conclusion)).toEqual(["success", "failure"]);
  });

  it("finds the run of a GitHub that names none in its answer", async () => {
    github.namesRun = false;
    const object = await seed(FALLBACK, false);
    await tag(object);
    await passes(object, MINUTE);
    expect(github.runs).toHaveLength(1);
    expect(github.said.at(-1)).toBe("in_progress: Runs on GitHub Actions");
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
    offset += 5 * MINUTE;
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
});
