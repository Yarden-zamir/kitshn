// kitshn sets up the webhook of its GitHub App itself (K-2118): when it asks GitHub, what it sends, and what a person
// reads while something is missing. The real calls of `github-app.ts` go to a stand-in for GitHub.
import { runInDurableObject } from "cloudflare:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteMeta,
  deleteWire,
  getMeta,
  GITHUB_HEARD_KEY,
  putCard,
  putMeta,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { LOOK_AGAIN_MS } from "../src/v3/kernel/github-hook.ts";
import { githubWebhook } from "../src/v3/worker.ts";
import { inDb, stub, wire } from "./kernel.ts";
import { addMachine, ana, bob, op, run, seed as seedMap, send, SHOP, wireRepo } from "./new-app.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const newKey = async () => exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
const KEY = await newKey();

const SETTINGS = "https://github.com/settings/apps/my-kitshn";
const ACCEPT = "https://github.com/settings/installations/5";
const ENOUGH = {
  events: ["push", "pull_request"],
  permissions: { contents: "write", pull_requests: "write", checks: "write", actions: "write" } as Record<
    string,
    string
  >,
};
/** GitHub, as its API answers now. */
class GitHub {
  readonly calls: string[] = [];
  hook: { url: string; secret: string; content_type: string; insecure_ssl: string } | null = null;
  active = true;
  down = false;
  key = true;
  /** What it sent, and the status that it got. null: it answers 500 for that. */
  sent: { at: number; status: number }[] | null = [];
  /** Repos for which GitHub answers 502. */
  readonly broken = new Set<string>();
  owner = { login: "ann", type: "User" };
  app = structuredClone(ENOUGH);
  /** The installation that holds acme/shop. null: none does. */
  held: (typeof ENOUGH & { suspended_at?: string }) | null = structuredClone(ENOUGH);

  readonly fetch = async (input: string, init?: { method: string; body?: string }): Promise<Response> => {
    const path = new URL(input).pathname;
    this.calls.push(`${init?.method} ${path}`);
    const missing = () => Response.json({ message: "Not Found" }, { status: 404 });
    if (this.down) throw new Error("GitHub is down");
    if (!this.key) return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (path === "/app")
      return Response.json({
        slug: "my-kitshn",
        html_url: "https://github.com/apps/my-kitshn",
        owner: this.owner,
        ...this.app,
      });
    if (path === "/app/hook/config") {
      if (!this.active) return missing();
      this.hook = JSON.parse(init!.body!) as NonNullable<GitHub["hook"]>;
      return Response.json({ ...this.hook, secret: "********" });
    }
    if (path === "/app/hook/deliveries")
      return this.sent === null
        ? Response.json({ message: "Oops" }, { status: 500 })
        : Response.json(
            this.sent.map(({ at, status }, id) => ({
              id,
              delivered_at: new Date(at).toISOString(),
              status_code: status,
              event: "push",
              repository_id: 999,
            })),
          );
    if (this.broken.has(path.slice("/repos/".length, -"/installation".length)))
      return Response.json({ message: "Bad gateway" }, { status: 502 });
    return this.held === null && /^\/(repos\/acme|repositories\/777)\//.test(path)
      ? missing()
      : Response.json({
          account: { login: "acme" },
          html_url: ACCEPT,
          suspended_at: null,
          ...ENOUGH,
          ...this.held,
        });
  };
}

let github: GitHub;
let offset = 0;
const passes = (ms: number) => void (offset += ms);
beforeEach(() => {
  github = new GitHub();
  vi.stubGlobal("fetch", github.fetch);
  offset = 0;
  const clock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function seed() {
  const object = await seedMap();
  await runInDurableObject(stub(object), async (instance, { storage }) => {
    putCard(
      storage.sql,
      card("shop", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "777" } } }),
    );
    putCard(storage.sql, card("notes", { roomId: "team" }));
    instance.app = { id: "1", key: KEY };
    await instance.stopReconciler();
  });
  return object;
}
const pushes = {
  on: "github.pushed",
  where: { subject: "shop" },
  handler: { kind: "op", op: "files.delete", input: { cardId: "notes", path: null } },
};
const pulls = { ...pushes, on: "github.pr_synced" };
/** Subscribes, and answers what is still missing. */
async function subscribe(object: string, spec: object = pushes, who = ana) {
  const answer = await op(object, who, "subscriptions.create", spec);
  expect(answer.error?.message).toBeUndefined();
  return (answer.data?.["github"] ?? []) as string[];
}
const timeless = (line: string) => line.replace(/\d{4}-\d\d-\d\d at \d\d:\d\d UTC/, "<time>");
/** What Health reads. */
async function health(object: string) {
  const response = await send(object, ana, "/api/installation");
  expect(response.status).toBe(200);
  const { github: gaps } = (await response.json()) as { github: { text: string; url: string | null }[] };
  return gaps.map(({ text, url }) => timeless(url === null ? text : `${text} ${url}.`));
}
/** What a list of the subscriptions says of GitHub. */
const listed = async (object: string, who = ana) =>
  (((await op(object, who, "subscriptions.list", {})).data?.["github"] ?? []) as string[]).map(timeless);
const alarm = (object: string) => runInDurableObject(stub(object), (instance) => instance.alarm());

async function sign(secret: string, body: string) {
  const raw = new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
/** GitHub sends `event` to the Worker, signed with `secret`. */
async function sends(object: string, secret: string, event = "push") {
  const body = JSON.stringify({
    ref: "refs/heads/main",
    after: "a".repeat(40),
    repository: { id: 777, full_name: "acme/shop", owner: { login: "acme" } },
  });
  const response = await githubWebhook(
    new Request("https://kit.example.com/join/hooks/github", {
      method: "POST",
      body,
      headers: {
        "x-github-event": event,
        "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": await sign(secret, body),
      },
    }),
    { GITHUB_APP_KEY: KEY },
    stub(object),
  );
  return { status: response.status, body: await response.json() };
}
const TICK_PUSH = `GitHub does not tell kitshn about pushes yet. Tick Push on ${SETTINGS}/permissions.`;
const TICK_ACTIVE = `If there were pushes since then, tick Active under Webhook and save on ${SETTINGS}.`;
const SILENT = `GitHub has not sent anything since kitshn set up the webhook on <time>. ${TICK_ACTIVE}`;
const QUIET = 10 * 60_000;

describe("the first subscription to an event of GitHub", () => {
  it("sets the address and a secret that the Worker takes, and no other secret", async () => {
    const object = await seed();
    expect(await subscribe(object)).toEqual([]);
    expect(github.calls).toEqual([
      "GET /app",
      "PATCH /app/hook/config",
      "GET /app/hook/deliveries",
      "GET /repos/acme/shop/installation",
    ]);
    const { secret, ...rest } = github.hook!;
    expect(rest).toEqual({
      url: "https://kit.example.com/join/hooks/github",
      content_type: "json",
      insecure_ssl: "0",
    });
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await sends(object, secret)).toEqual({
      status: 202,
      body: { ok: true, data: { cards: 1, deliveries: 1 } },
    });
    expect((await sends(object, `${secret}0`)).status).toBe(401);
    // Nothing keeps the secret.
    const kept = await inDb(object, (sql) =>
      sql
        .exec<{ value: string }>("SELECT value FROM meta")
        .toArray()
        .map((row) => row.value),
    );
    expect(kept.filter((value) => value.includes(secret))).toEqual([]);
  });

  it("goes on while GitHub is down, and the alarm repeats it after an hour", async () => {
    const object = await seed();
    github.down = true;
    expect(await subscribe(object)).toEqual([
      "GitHub did not answer, so kitshn could not check its webhook. It tries again in an hour.",
    ]);
    // It may repair itself, so Health is quiet.
    expect(await health(object)).toEqual([]);
    github.down = false;
    await alarm(object);
    expect(github.hook).toBeNull();
    passes(HOUR);
    await alarm(object);
    expect(github.hook).not.toBeNull();
  });

  it("happens in the alarm when kitshn stopped before it asked GitHub", async () => {
    const object = await seed();
    await subscribe(object);
    // The subscription is there, and what GitHub said is not.
    await inDb(object, (sql) => deleteMeta(sql, "github_webhook"));
    github.hook = null;
    passes(HOUR);
    await alarm(object);
    expect(github.hook).not.toBeNull();
  });
});

describe("the daily check", () => {
  it("sets a changed address and the secret of a changed key on the next day", async () => {
    const object = await seed();
    await subscribe(object);
    const { secret } = github.hook!;
    const key = await newKey();
    await runInDurableObject(stub(object), (instance) => {
      instance.host = "new.example.com";
      instance.app = { id: "1", key };
    });
    passes(DAY - 60_000);
    await alarm(object);
    expect(github.calls).toHaveLength(4);
    passes(60_000);
    // The check has its own wake, and the next one does the other work.
    await alarm(object);
    expect(github.hook!.url).toBe("https://new.example.com/join/hooks/github");
    expect(github.hook!.secret).not.toBe(secret);
    await alarm(object);
    expect(github.calls).toHaveLength(8);
    const due = await runInDurableObject(stub(object), (_, { storage }) => storage.getAlarm());
    expect(due).toBeLessThanOrEqual(Date.now() + DAY);
  });

  it("wakes a quiet kitshn, in an hour after a failure", async () => {
    // Away from midnight, when daily work of its own is due.
    passes(DAY - (Date.now() % DAY) + 6 * HOUR);
    const object = await seed();
    github.down = true;
    await subscribe(object);
    const wake = (app: boolean) =>
      runInDurableObject(stub(object), (instance, { storage }) => {
        const { githubApp } = instance as unknown as { githubApp: () => unknown };
        if (!app) Object.assign(instance, { githubApp: () => null });
        const next = instance["nextAlarm"](storage.sql, Date.now(), null) ?? Infinity;
        Object.assign(instance, { githubApp });
        return next;
      });
    const { at } = JSON.parse((await inDb(object, (sql) => getMeta(sql, "github_webhook")))!) as {
      at: number;
    };
    expect(await wake(true)).toBe(at + HOUR);
    expect(await wake(false)).toBeGreaterThan(at + HOUR);
  });

  it("never happens without a subscription to an event of GitHub", async () => {
    const object = await seed();
    const other = { ...pushes, on: "job.ended", where: { subject: "notes" } };
    expect(await subscribe(object, other)).toEqual([]);
    passes(2 * DAY);
    await alarm(object);
    expect(await health(object)).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("ends with the last subscription, and so does the entry in Health", async () => {
    const object = await seed();
    github.app.events = [];
    const created = await op(object, ana, "subscriptions.create", pushes);
    expect(await health(object)).toEqual([TICK_PUSH]);
    await op(object, ana, "subscriptions.delete", { subscriptionId: created.data?.["subscriptionId"] });
    const calls = github.calls.length;
    passes(2 * DAY);
    await alarm(object);
    expect(await health(object)).toEqual([]);
    expect(github.calls).toHaveLength(calls);
  });

  it("waits for Resume in a kitshn that came back from a copy", async () => {
    const object = await seed();
    await subscribe(object);
    const calls = github.calls.length;
    await runInDurableObject(stub(object), (instance) => {
      (instance as unknown as { returned: object | null }).returned = { resumedAt: null };
    });
    passes(2 * DAY);
    await alarm(object);
    expect(github.calls).toHaveLength(calls);
  });
});

describe("what a person reads", () => {
  it("names the box of the event that the subscription needs, until somebody ticks it", async () => {
    const object = await seed();
    github.app.events = [];
    expect(await subscribe(object)).toEqual([TICK_PUSH]);
    expect(await health(object)).toEqual([TICK_PUSH]);
    github.app.events = ["push"];
    passes(LOOK_AGAIN_MS);
    expect(await health(object)).toEqual([]);
  });

  it("names each missing permission, and only those that a subscription needs", async () => {
    const object = await seed();
    github.app = { events: [], permissions: { contents: "read" } };
    await addMachine(object, "mac");
    const command = { ...pulls, runOn: "mac", handler: { kind: "command", run: "make" } };
    expect(await subscribe(object, { ...command, fallback: "pr.yml" })).toEqual([
      `GitHub does not tell kitshn about pull requests yet. The GitHub App may not write checks and start workflows yet. Set Pull requests to Read-only, set Checks to Read and write, set Actions to Read and write and tick Pull request on ${SETTINGS}/permissions.`,
    ]);
    github.app.permissions = { pull_requests: "read", checks: "write" };
    github.app.events = ["pull_request"];
    expect(await subscribe(object, command)).toEqual([
      `The GitHub App may not start workflows yet. Set Actions to Read and write on ${SETTINGS}/permissions.`,
    ]);
    github.app = { ...ENOUGH, permissions: { ...ENOUGH.permissions, checks: "read" } };
    const check = { op: "github.set_check_run", input: { cardId: "shop" } };
    expect(await subscribe(object, { ...pushes, handler: { kind: "op", ...check } })).toEqual([
      `The GitHub App may not write checks yet. Set Checks to Read and write on ${SETTINGS}/permissions.`,
    ]);
  });

  it("asks for the right to write a release only for a build with files", async () => {
    const object = await seed();
    github.app = { events: [], permissions: { checks: "write" } };
    await addMachine(object, "mac");
    const tagged = {
      on: "github.tagged",
      where: { subject: "shop" },
      runOn: "mac",
      handler: { kind: "command", run: "make" },
    };
    const says = (todo: string) =>
      `GitHub does not tell kitshn about pushes yet.${todo} and tick Push on ${SETTINGS}/permissions.`;
    expect(await subscribe(object, tagged)).toEqual([says(" Set Contents to Read-only")]);
    expect(await subscribe(object, { ...tagged, files: ["*.dmg"] })).toEqual([
      says(" The GitHub App may not write releases yet. Set Contents to Read and write"),
    ]);
    github.app = { ...ENOUGH, permissions: { ...ENOUGH.permissions, contents: "read" } };
    passes(LOOK_AGAIN_MS);
    expect(await listed(object)).toEqual([
      `The GitHub App may not write releases yet. Set Contents to Read and write on ${SETTINGS}/permissions.`,
    ]);
  });

  it("sends the person to the installation for a permission that waits there", async () => {
    const object = await seed();
    github.held = { events: [], permissions: { metadata: "read" } };
    const waits = `The new permissions of the GitHub App wait for acme. Accept them on ${ACCEPT}.`;
    expect(await subscribe(object)).toEqual([waits]);
    // As long as the page of the App lacks it, nobody can accept it.
    github.app.events = [];
    passes(LOOK_AGAIN_MS);
    expect(await health(object)).toEqual([TICK_PUSH]);
  });

  it.each([
    [
      "no webhook at all",
      () => (github.active = false),
      `The webhook of the GitHub App is off. Tick Active, enter the Webhook URL https://kit.example.com/join/hooks/github and save on ${SETTINGS}.`,
    ],
    [
      "no installation on the repo",
      () => (github.held = null),
      "The GitHub App has no access to acme/shop. Give it access on https://github.com/apps/my-kitshn/installations/new.",
    ],
    [
      "a suspended installation",
      () => (github.held!.suspended_at = "2026-12-01T00:00:00Z"),
      `The GitHub App is suspended for acme. Change that on ${ACCEPT}.`,
    ],
    [
      "a key that GitHub refuses",
      () => (github.key = false),
      "GitHub refuses the ID or the key of the GitHub App. Check both on https://github.com/settings/apps.",
    ],
    [
      "an App of an organization",
      () => {
        github.owner = { login: "acme", type: "Organization" };
        github.app.events = [];
      },
      "GitHub does not tell kitshn about pushes yet. Tick Push on https://github.com/organizations/acme/settings/apps/my-kitshn/permissions.",
    ],
  ])("says it for %s", async (_, breaks, text) => {
    breaks();
    const object = await seed();
    expect(await subscribe(object)).toEqual([text]);
    expect(await health(object)).toEqual([text]);
  });

  // Its events come through the repository that deploys it, and nobody linked that (`events/unlinked-app`).
  describe("for an app without a link", () => {
    const unlinked = async () => {
      const object = await seed();
      await inDb(object, (sql) => {
        const workload = { driver: "cf-worker", repoId: "777", appKey: "app" };
        putCard(sql, card("shop", { roomId: "team", capabilities: { workload } }));
      });
      return object;
    };
    const LOST = (repo: string) =>
      `The GitHub App has no access to ${repo}. Give it access on https://github.com/apps/my-kitshn/installations/new.`;
    const WAITS = `The new permissions of the GitHub App wait for acme. Accept them on ${ACCEPT}.`;

    it.each([
      ["no access", () => (github.held = null), [LOST("the repository of shop")]],
      [
        "permissions that nobody accepted",
        () => (github.held = { events: [], permissions: { metadata: "read" } }),
        [WAITS],
      ],
      ["nothing missing", () => {}, []],
    ])("says it for %s, and finds the repository by its number", async (_, breaks, says) => {
      breaks();
      const object = await unlinked();
      expect(await subscribe(object)).toEqual(says);
      expect(await health(object)).toEqual(says);
      expect(github.calls).toContain("GET /repositories/777/installation");
    });

    it("says it in the answer of a deploy with builds, with the name of its own repository", async () => {
      const object = await unlinked();
      await addMachine(object, "mac");
      await wireRepo(object, "w-shop", { targetKind: "card", targetId: "shop", level: "control" });
      await inDb(object, (sql) =>
        putWire(
          sql,
          wire("w-mac", {
            who: SHOP,
            targetKind: "card",
            targetId: "mac",
            level: "control",
            ops: ["events.run"],
          }),
        ),
      );
      const build = {
        on: "github.tagged",
        where: { subject: "shop" },
        runOn: "mac",
        handler: { kind: "command", run: "make" },
        recipe: { source: "acme/shop", name: "build" },
      };
      const deploy = async () => {
        const input = { source: "acme/shop", expected: [], keep: [], specs: [build] };
        const { data, error } = await op(object, run(1), "subscriptions.replace", input);
        expect(error?.message).toBeUndefined();
        return data?.["github"] ?? [];
      };
      github.held = null;
      expect(await deploy()).toEqual([LOST("acme/shop")]);
      github.held = { events: [], permissions: { metadata: "read" } };
      passes(LOOK_AGAIN_MS);
      expect(await deploy()).toEqual([WAITS]);
      github.held = structuredClone(ENOUGH);
      passes(LOOK_AGAIN_MS);
      expect(await deploy()).toEqual([]);
    });

    it("says nothing of its repository to somebody who gets no event of it", async () => {
      const object = await unlinked();
      github.held = null;
      await inDb(object, (sql) =>
        putWire(sql, wire("w-bob-team", { who: "bob", targetId: "team", level: "use" })),
      );
      const room = { ...pushes, where: { subject: { room: "team" } } };
      const answer = await op(object, bob, "subscriptions.create", {
        ...room,
        handler: { kind: "op", op: "sites.read", input: { cardId: "notes" } },
      });
      expect(answer.error?.message).toBeUndefined();
      expect(answer.data?.["github"] ?? []).toEqual([]);
      expect(await subscribe(object, room)).toEqual([LOST("the repository of shop")]);
    });
  });

  it("says in the deploy and in Health that kitshn has no GitHub App", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => void (instance.app = null));
    expect(await health(object)).toEqual([]);
    const says = await subscribe(object);
    expect(says).toEqual([expect.stringMatching(/^kitshn has no GitHub App.*KITSHN_GITHUB_APP_KEY\.$/)]);
    expect(await health(object)).toEqual(says);
    expect(github.calls).toEqual([]);
  });

  it("keeps what GitHub said when it gives no answer for one repo", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("two", { roomId: "team", capabilities: { repo: { repo: "acme/two", repoId: "778" } } }),
      ),
    );
    github.app.events = [];
    github.held = null;
    github.broken.add("acme/shop");
    const lost = (repo: string) =>
      `The GitHub App has no access to ${repo}. Give it access on https://github.com/apps/my-kitshn/installations/new.`;
    expect(await subscribe(object, { ...pushes, where: { subject: { room: "team" } } })).toEqual([
      TICK_PUSH,
      lost("acme/two"),
    ]);
    // An answer that it gave before stays until there is a newer one.
    github.broken.clear();
    passes(LOOK_AGAIN_MS);
    const all = [TICK_PUSH, lost("acme/shop"), lost("acme/two")];
    expect((await health(object)).toSorted()).toEqual(all.toSorted());
    github.broken.add("acme/shop");
    passes(LOOK_AGAIN_MS);
    expect((await health(object)).toSorted()).toEqual(all.toSorted());
  });

  it("asks about every repo in turn when there are more than one check can ask about", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      for (let i = 0; i < 49; i++) {
        const repo = { repo: `acme/r${i}`, repoId: String(1000 + i) };
        putCard(sql, card(`r${i}`, { roomId: "team", capabilities: { repo } }));
      }
    });
    const asked = () => github.calls.filter((call) => call.endsWith("/installation"));
    await subscribe(object, { ...pushes, where: { subject: { room: "team" } } });
    expect(new Set(asked()).size).toBe(40);
    passes(DAY);
    await alarm(object);
    expect(asked()).toHaveLength(80);
    expect(new Set(asked()).size).toBe(50);
  });

  it("answers a list too, and asks GitHub at most once a minute for it", async () => {
    const object = await seed();
    github.app.events = [];
    await subscribe(object);
    const calls = github.calls.length;
    expect(await listed(object)).toEqual([TICK_PUSH]);
    expect(github.calls).toHaveLength(calls);
    // Somebody who neither subscribed nor controls the app reads nothing of it.
    expect(await listed(object, bob)).toEqual([]);
    passes(LOOK_AGAIN_MS);
    expect(await listed(object, bob)).toEqual([]);
    expect(github.calls).toHaveLength(calls);
    github.app.events = ["push"];
    expect(await listed(object)).toEqual([]);
    const repaired = github.calls.length;
    expect(repaired).toBeGreaterThan(calls);
    passes(LOOK_AGAIN_MS);
    expect(await listed(object)).toEqual([]);
    expect(github.calls).toHaveLength(repaired);
  });

  it("tells whoever controls the app, also without a subscription of their own", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      const workload = { driver: "cf-worker", repoId: "777", appKey: "app" };
      putCard(sql, card("shop", { roomId: "team", capabilities: { workload } }));
    });
    await wireRepo(object, "w-shop", { targetKind: "card", targetId: "shop", level: "control" });
    github.held = null;
    const recipe = { source: "acme/shop", name: "build" };
    const input = {
      source: "acme/shop",
      expected: [],
      keep: [],
      specs: [
        {
          ...pushes,
          handler: { kind: "op", op: "files.delete", input: { cardId: "shop", path: null } },
          recipe,
        },
      ],
    };
    expect((await op(object, run(1), "subscriptions.replace", input)).error?.message).toBeUndefined();
    const lost = (repo: string) =>
      `The GitHub App has no access to ${repo}. Give it access on https://github.com/apps/my-kitshn/installations/new.`;
    const bobs = (level: "use" | "control") =>
      inDb(object, (sql) =>
        putWire(sql, wire("w-bob-shop", { who: "bob", targetKind: "card", targetId: "shop", level })),
      );
    await bobs("use");
    expect(await listed(object, bob)).toEqual([]);
    await bobs("control");
    // Only the repository itself reads its name here, because nobody linked it.
    expect(await listed(object, bob)).toEqual([lost("the repository of shop")]);
    expect(await listed(object, run(1))).toEqual([lost("acme/shop")]);
  });

  it("names no repo to a Member who may no longer see its card", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("two", { roomId: "team", capabilities: { repo: { repo: "acme/two", repoId: "778" } } }),
      );
      putWire(sql, wire("w-bob-team", { who: "bob", targetId: "team" }));
    });
    github.held = null;
    const names = (lines: string[]) => new Set(lines.map((line) => /acme\/\w+/.exec(line)?.[0]));
    expect(names(await subscribe(object, { ...pushes, where: { subject: { room: "team" } } }, bob))).toEqual(
      new Set(["acme/shop", "acme/two"]),
    );
    await inDb(object, (sql) => {
      deleteWire(sql, "w-bob-team");
      putWire(sql, wire("w-bob-two", { who: "bob", targetKind: "card", targetId: "two", level: "view" }));
    });
    expect(names(await listed(object, bob))).toEqual(new Set(["acme/two"]));
    expect(names(await health(object))).toEqual(new Set(["acme/shop", "acme/two"]));
  });

  it("tries again in an hour after GitHub gave Health no answer", async () => {
    // Away from midnight, when daily work of its own is due.
    passes(DAY - (Date.now() % DAY) + 6 * HOUR);
    const object = await seed();
    github.app.events = [];
    await subscribe(object);
    // The first alarms of a new object do other work.
    await runInDurableObject(stub(object), (_, { storage }) => storage.deleteAlarm());
    passes(LOOK_AGAIN_MS);
    github.down = true;
    // What GitHub said before still counts.
    expect(await health(object)).toEqual([TICK_PUSH]);
    const { at } = JSON.parse((await inDb(object, (sql) => getMeta(sql, "github_webhook")))!) as {
      at: number;
    };
    expect(await runInDurableObject(stub(object), (_, { storage }) => storage.getAlarm())).toBe(at + HOUR);
  });

  it("tells a Member only about their own subscriptions, and an owner about all", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putRoom(sql, { id: "bobs", parentRoomId: null, name: "Bobs" });
      const repo = { repo: "bob/own", repoId: "888" };
      putCard(sql, card("own", { roomId: "bobs", capabilities: { repo } }));
      putWire(sql, wire("w-bob", { who: "bob", targetId: "bobs" }));
    });
    github.held = null;
    const lost =
      "The GitHub App has no access to acme/shop. Give it access on https://github.com/apps/my-kitshn/installations/new.";
    expect(await subscribe(object)).toEqual([lost]);
    const own = {
      ...pushes,
      where: { subject: "own" },
      handler: { kind: "op", op: "files.delete", input: { cardId: "own", path: null } },
    };
    expect(await subscribe(object, own, bob)).toEqual([]);
    expect(github.calls).toContain("GET /repos/bob/own/installation");
    expect(await health(object)).toEqual([lost]);
  });

  it("repeats it in a deploy that changes nothing, and asks GitHub no more once all is there", async () => {
    const object = await seed();
    github.app.events = [];
    const recipe = { repo: "shop", source: "acme/shop", name: "build" };
    const replace = (expected: object[]) =>
      op(object, ana, "subscriptions.replace", {
        repo: "shop",
        source: "acme/shop",
        expected,
        keep: [],
        specs: [{ ...pushes, recipe }],
      });
    expect((await replace([])).data).toEqual({ changed: 1, github: [TICK_PUSH] });
    expect((await replace([])).data).toEqual({ changed: 0, github: [TICK_PUSH] });
    github.app.events = ["push"];
    passes(LOOK_AGAIN_MS);
    expect((await replace([])).data).toEqual({ changed: 0 });
    const calls = github.calls.length;
    expect((await replace([])).data).toEqual({ changed: 0 });
    expect(github.calls).toHaveLength(calls);
  });
});

describe("what GitHub says that it sent", () => {
  const failed = (what: string) =>
    `GitHub's last message ${what}, so kitshn does not know what it said. Send it again under Recent Deliveries on ${SETTINGS}/advanced.`;

  it.each([
    [
      "a message that arrived, whatever the ones before got",
      [
        [2, 401],
        [1, 202],
      ],
      [],
    ],
    [
      "a refused message",
      [
        [1, 401],
        [2, 202],
      ],
      [failed("failed with 401")],
    ],
    ["a login page instead of kitshn", [[1, 302]], [failed("failed with 302")]],
    ["no answer at all", [[1, 0]], [failed("got no answer")]],
    ["a failure that GitHub no longer keeps", [[4 * 24 * 60, 401]], []],
  ] as const)("reads %s", async (_, sent, says) => {
    const object = await seed();
    github.sent = sent.map(([minutes, status]) => ({ at: Date.now() - minutes * 60_000, status }));
    expect(await subscribe(object)).toEqual(says);
    expect(await health(object)).toEqual(says);
    expect(await listed(object)).toEqual(says);
  });

  it("finds a message that failed after the setup, and is quiet once it arrived", async () => {
    const object = await seed();
    expect(await subscribe(object)).toEqual([]);
    passes(QUIET);
    github.sent = [{ at: Date.now(), status: 503 }];
    expect(await listed(object)).toEqual([failed("failed with 503")]);
    passes(LOOK_AGAIN_MS);
    github.sent.unshift({ at: Date.now(), status: 202 });
    await sends(object, github.hook!.secret);
    expect(await listed(object)).toEqual([]);
  });

  it("says that nothing was sent beside another gap, but not where GitHub has nothing to tell", async () => {
    const object = await seed();
    await addMachine(object, "mac");
    delete github.app.permissions["checks"];
    const checks = `The GitHub App may not write checks yet. Set Checks to Read and write on ${SETTINGS}/permissions.`;
    const build = { ...pushes, runOn: "mac", handler: { kind: "command", run: "make" } };
    expect(await subscribe(object, build)).toEqual([checks]);
    passes(QUIET);
    expect(await listed(object)).toEqual([checks, SILENT]);
    github.held = { events: [], permissions: { metadata: "read" } };
    passes(LOOK_AGAIN_MS);
    expect(await listed(object)).toEqual([checks, expect.stringContaining("Accept them on")]);
  });

  it("says no more than it knows when GitHub does not list what it sent", async () => {
    const object = await seed();
    github.sent = null;
    expect(await subscribe(object)).toEqual([]);
    passes(QUIET);
    expect(await health(object)).toEqual([
      `Nothing came from GitHub since kitshn set up the webhook on <time>. ${TICK_ACTIVE}`,
    ]);
  });

  it("says no more than it knows of the time before the three days that GitHub lists", async () => {
    const object = await seed();
    await subscribe(object);
    passes(4 * DAY);
    expect(await health(object)).toEqual([
      `Nothing came from GitHub since kitshn set up the webhook on <time>. ${TICK_ACTIVE}`,
    ]);
  });

  it("says that the messages arrive somewhere else", async () => {
    const object = await seed();
    await subscribe(object);
    passes(QUIET);
    github.sent = [{ at: Date.now(), status: 200 }];
    expect(await health(object)).toEqual([
      `GitHub says that its messages arrive, but none came here since kitshn set up the webhook on <time>. Look where they go under Recent Deliveries on ${SETTINGS}/advanced.`,
    ]);
  });
});

describe("a message with a correct signature", () => {
  it("ends the entry that says that nothing ever came", async () => {
    const object = await seed();
    await subscribe(object);
    // Nobody pushed yet, so at first it says nothing.
    expect(await health(object)).toEqual([]);
    passes(DAY);
    expect(await health(object)).toEqual([SILENT]);
    expect((await sends(object, "a secret of somebody else", "ping")).status).toBe(401);
    expect(await health(object)).toEqual([SILENT]);
    expect((await sends(object, github.hook!.secret, "ping")).status).toBe(200);
    expect(await health(object)).toEqual([]);
  });

  it("counts only since the present address and secret are in place", async () => {
    const object = await seed();
    await subscribe(object);
    await sends(object, github.hook!.secret);
    await runInDurableObject(stub(object), (instance) => void (instance.host = "new.example.com"));
    passes(DAY);
    await alarm(object);
    expect(github.hook!.url).toContain("new.example.com");
    passes(DAY);
    // The message of the first day went to the old address.
    expect(await health(object)).toEqual([SILENT]);
    await sends(object, github.hook!.secret);
    expect(await health(object)).toEqual([]);
  });

  it("counts for a new setup also on the day of the last message", async () => {
    const object = await seed();
    await subscribe(object);
    passes(DAY - HOUR);
    await sends(object, github.hook!.secret);
    await runInDurableObject(stub(object), (instance) => void (instance.host = "new.example.com"));
    passes(HOUR);
    await alarm(object);
    await sends(object, github.hook!.secret);
    passes(DAY);
    expect(await health(object)).toEqual([]);
  });

  it("writes the time at most once a day", async () => {
    const object = await seed();
    await subscribe(object);
    const heard = () => inDb(object, (sql) => getMeta(sql, GITHUB_HEARD_KEY));
    await sends(object, github.hook!.secret);
    const first = await heard();
    expect(Number(first)).toBeGreaterThan(0);
    passes(DAY - 60_000);
    await sends(object, github.hook!.secret, "issues");
    expect(await heard()).toBe(first);
    passes(60_000);
    await sends(object, github.hook!.secret, "issues");
    expect(Number(await heard())).toBeGreaterThanOrEqual(Number(first) + DAY);
  });
});

it("reads a state that an unknown version wrote as none", async () => {
  const object = await seed();
  await inDb(object, (sql) => putMeta(sql, "github_webhook", '{"at":"soon"}'));
  expect(await subscribe(object)).toEqual([]);
  expect(github.hook).not.toBeNull();
});
