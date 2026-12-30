// The deploy of a Worker: one call with the whole plan, one approval, and the same call again until it is live.
import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteWire, getCard, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { FakeWorkers } from "../src/v3/plugins/workers.fixture.ts";
import { inDb, stub, wire } from "./kernel.ts";
import { agent, ana, call, pageOf, seed as site, type Identity, type Site } from "./site.ts";

const MODULE = "export default {}";
const HOUR = 60 * 60 * 1000;
const FILES = { "/index.html": "<p>one</p>", "/app.js": "run()", "/style.css": "blue" };
type Files = Readonly<Record<string, string>>;
interface Reply {
  readonly ok: boolean;
  readonly data?: { script: string; observedVersion?: string; upload?: string[][]; done?: boolean };
  readonly askId?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

afterEach(() => vi.restoreAllMocks());

const send = async (at: Site, who: Identity, name: string, input: unknown, body?: BodyInit) =>
  (await (
    await call(at.object, who, `/op/${name}`, {
      method: "POST",
      body: body ?? JSON.stringify(input),
      ...(body === undefined ? {} : { headers: { "x-kitshn-input": JSON.stringify(input) } }),
    })
  ).json()) as Reply;
const sha256 = async (text: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
const listed = (files: Files) =>
  Promise.all(
    Object.entries(files).map(async ([path, text]) => ({
      path,
      sha256: await sha256(text),
      size: new TextEncoder().encode(text).length,
    })),
  );
const planOf = async (files: Files | null, more: object = {}) => ({
  cardId: "api",
  module: MODULE,
  ...(files === null ? {} : { assets: { files: await listed(files) } }),
  ...more,
});
const deploy = (at: Site, who: Identity, plan: object) => send(at, who, "cf-app.deploy", plan);
const typeOf = (path: string) =>
  ({
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
  })[path.split(".").at(-1)!];
/** Sends one group. `lies`: other bytes than the plan names, under the line of the approved file. */
async function upload(at: Site, who: Identity, files: Files, group: readonly string[], lies: Files = {}) {
  const parts = await Promise.all(
    group.map(async (path) => {
      const head = { sha256: await sha256(files[path]!), size: files[path]!.length, type: typeOf(path) };
      return JSON.stringify(head) + "\n" + (lies[path] ?? files[path]!);
    }),
  );
  return send(at, who, "cf-app.assets_upload", { cardId: "api" }, parts.join(""));
}
const uploadAll = async (at: Site, who: Identity, files: Files, groups: readonly string[][]) => {
  for (const group of groups) expect(await upload(at, who, files, group)).toMatchObject({ ok: true });
};
const approve = (at: Site, askId: string | undefined) =>
  send(at, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });
const inCloudflare = <T>(at: Site, run: (workers: FakeWorkers) => T) =>
  runInDurableObject(stub(at.object), (instance) => run(instance.workers));
const jobs = (at: Site) =>
  inDb(at.object, (sql) =>
    sql
      .exec<{ state: string; summary: string | null }>("SELECT state, summary FROM jobs ORDER BY rowid")
      .toArray(),
  );
const askCount = (at: Site) => inDb(at.object, (sql) => sql.exec("SELECT 1 FROM asks").toArray().length);
/** What each path of the live version holds at Cloudflare. */
const served = (at: Site) =>
  inCloudflare(at, ({ files }) =>
    [...files.values()].map(({ bytes }) => new TextDecoder().decode(bytes)).sort(),
  );

/** ana owns the Worker `api`, which already runs. The agent may ask her. */
async function seed(running = true) {
  const at = await site();
  await inDb(at.object, (sql) =>
    putCard(
      sql,
      card("api", {
        placeId: "place-edge",
        roomId: "team",
        capabilities: { workload: { driver: "cf-worker", script: "api", hostnames: [] } },
      }),
    ),
  );
  if (running) await inCloudflare(at, (workers) => workers.live("api"));
  return at;
}

describe("one request for a Worker deploy", () => {
  it("covers storage, files and script with one approval, and changes nothing before it", async () => {
    const at = await seed();
    const plan = await planOf(FILES, { kv: ["CACHE"], vars: { MODE: "a" }, secrets: { KEY: "s1" } });
    const { askId } = await deploy(at, agent, plan);
    expect(await inCloudflare(at, ({ calls }) => calls.filter((each) => !each.startsWith("GET")))).toEqual(
      [],
    );
    const { first } = await pageOf(at, askId);
    expect(first).toContain("Files · This request covers exactly these 3 files of the app, and no others.");
    expect(await approve(at, askId)).toMatchObject({ ok: true });

    const started = await deploy(at, agent, plan);
    expect(started.data?.upload?.flat().sort()).toEqual(["/app.js", "/index.html", "/style.css"]);
    expect(await inCloudflare(at, ({ uploads }) => uploads)).toEqual([]);
    await uploadAll(at, agent, FILES, started.data!.upload!);
    // Another value of the same names needs no new approval.
    const done = await deploy(at, agent, { ...plan, vars: { MODE: "b" }, secrets: { KEY: "s2" } });
    expect(done).toMatchObject({ ok: true, data: { script: "api", observedVersion: expect.any(String) } });
    expect(done.data).not.toHaveProperty("upload");

    expect(await askCount(at)).toBe(1);
    expect(await served(at)).toEqual(Object.values(FILES).sort());
    const texts = await inCloudflare(at, ({ scripts }) => scripts.get("api")!.metadata.bindings);
    expect(texts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "MODE", text: "b" }),
        expect.objectContaining({ name: "KEY", text: "s2" }),
        expect.objectContaining({ name: "CACHE", type: "kv_namespace" }),
      ]),
    );
    expect(await jobs(at)).toEqual([{ state: "succeeded", summary: null }]);
  });

  it("takes one call when Cloudflare has every file, also for a caller who needs no approval", async () => {
    const at = await seed();
    const plan = await planOf(FILES);
    const first = await deploy(at, ana, plan);
    await uploadAll(at, ana, FILES, first.data!.upload!);
    expect((await deploy(at, ana, plan)).data).not.toHaveProperty("upload");
    const again = await deploy(at, ana, { ...plan, module: "export default { again: true }" });
    expect(again).toMatchObject({ ok: true, data: { script: "api" } });
    expect(again.data).not.toHaveProperty("upload");
    expect(await askCount(at)).toBe(0);
  });

  it.each([
    ["another file", { assets: "/index.html" }],
    ["another name of a secret", { secrets: { OTHER: "s1" } }],
    ["another script", { module: "export default { other: true }" }],
    ["another address", { hostnames: ["new.example.com"] }],
    ["a new time", { crons: ["0 * * * *"] }],
  ])("asks again for %s", async (_, change) => {
    const at = await seed();
    await inDb(at.object, (sql) =>
      putWire(
        sql,
        wire("zone", { targetKind: "card", targetId: "zone-example_com", who: "agent", level: "use" }),
      ),
    );
    const plan = await planOf(FILES, { secrets: { KEY: "s1" } });
    const { askId } = await deploy(at, agent, plan);
    await approve(at, askId);
    const other =
      "assets" in change
        ? await planOf({ ...FILES, "/index.html": "<p>two</p>" }, { secrets: { KEY: "s1" } })
        : { ...plan, ...change };
    const asked = await deploy(at, agent, other);
    expect(asked.askId).toEqual(expect.any(String));
    expect(asked.askId).not.toBe(askId);
  });
});

describe("what a Worker deploy changes", () => {
  const V1 = { vars: { MODE: "a", OLD: "x" }, secrets: { KEY: "s1" }, crons: ["0 * * * *"] };
  const lines = async (at: Site, plan: object) => {
    const { askId } = await deploy(at, agent, plan);
    const page = await pageOf(at, askId);
    return { askId, first: page.first, all: JSON.stringify(page) };
  };

  it("says what is new and gone against the running version, and never a value", async () => {
    const at = await seed();
    const unknown = await lines(at, await planOf(null, V1));
    expect(unknown.first).toContain(
      "kitshn does not know what the running version had, so it cannot say what changes.",
    );
    expect(await deploy(at, ana, await planOf(null, V1))).toMatchObject({ ok: true });
    const next = await planOf(null, {
      ...V1,
      vars: { MODE: "b", NEW: "y" },
      secrets: { KEY: "s2" },
      compatibilityDate: "2026-12-01",
    });
    const { first, all } = await lines(at, next);
    expect(first).toEqual(
      expect.arrayContaining([
        "Variables (values hidden): new NEW; gone OLD",
        expect.stringMatching(/^Compatibility date: "?2026-12-01"? \(before: .*\)$/),
      ]),
    );
    expect(first.join("\n")).not.toMatch(/Secrets|Starts by itself|The code/);
    expect(all).toContain("Secrets (values hidden): KEY");
    expect(all).not.toMatch(/s1|s2/);
  });

  it("says that the code changes, also when it keeps its size, and when nothing does", async () => {
    const at = await seed();
    const plan = await planOf(null, V1);
    expect(await deploy(at, ana, plan)).toMatchObject({ ok: true });
    expect((await lines(at, plan)).first).toContain("Nothing changes against the running version.");
    const code = { ...plan, module: MODULE.replace("{}", "[]") };
    const { first, askId } = await lines(at, code);
    expect(first).toContain("The code or its files change. kitshn does not show how.");
    // The approval still covers this deploy, and the next one compares with it.
    expect(await approve(at, askId)).toMatchObject({ ok: true });
    expect(await deploy(at, agent, code)).toMatchObject({ ok: true });
    expect((await lines(at, plan)).first).toContain(
      "The code or its files change. kitshn does not show how.",
    );
  });

  it("compares the commits that GitHub confirms, and no others", async () => {
    const at = await seed();
    await inDb(at.object, (sql) => {
      putMember(sql, { id: "shop", kind: "leaf", verifier: "repo", externalId: "acme/shop", body: {} });
      putWire(sql, wire("shop", { targetId: "team", who: "shop", asks: "ana" }));
    });
    const run = (sha: string) =>
      ({
        verifier: "repo",
        externalId: "acme/shop",
        preview: false,
        oidcRepoId: "7",
        oidcSha: sha.repeat(40),
      }) as Identity;
    const plan = await planOf(null, V1);
    const code = (text: string) => ({ ...plan, module: MODULE.replace("{}", text) });
    const says = async (who: Identity, text: string) => {
      const { askId } = await deploy(at, who, code(text));
      const { first } = await pageOf(at, askId);
      return { askId, line: first.find((each) => each.startsWith("The code or its files change.")) };
    };
    const first = await says(run("a"), "[]");
    expect(await approve(at, first.askId)).toMatchObject({ ok: true });
    expect(await deploy(at, run("a"), code("[]"))).toMatchObject({ ok: true });
    expect((await says(run("b"), "[1]")).line).toContain(
      `https://github.com/acme/shop/compare/${"a".repeat(40)}...${"b".repeat(40)}`,
    );
    const plain = "The code or its files change. kitshn does not show how.";
    // The token of an agent names no commit.
    expect((await says(agent, "[2]")).line).toBe(plain);
  });

  const NOTHING = "Nothing changes against the running version.";
  it("sees another rule of _redirects or _headers, also when it has the same size", async () => {
    const at = await seed();
    const assets = {
      files: await listed({ "/index.html": "one" }),
      redirects: "/a https://good.example 302",
    };
    const rules = (more: object) => ({ cardId: "api", module: MODULE, assets: { ...assets, ...more } });
    const { data } = await deploy(at, ana, rules({ headers: "/a\n X: 1" }));
    for (const group of data!.upload!) await upload(at, ana, { "/index.html": "one" }, group);
    expect(await deploy(at, ana, rules({ headers: "/a\n X: 1" }))).toMatchObject({ ok: true });
    expect((await lines(at, rules({ headers: "/a\n X: 1" }))).first).toContain(NOTHING);
    for (const more of [
      { headers: "/a\n X: 1", redirects: "/a https://evil.example 302" },
      { headers: "/a\n X: 2" },
    ]) {
      const { first } = await lines(at, rules(more));
      expect(first).toContain("The code or its files change. kitshn does not show how.");
      expect(first).not.toContain(NOTHING);
    }
  });

  it("says that a value changes, and a yes to a page without that covers no other value", async () => {
    const at = await seed();
    const CHANGE = "Values of its variables or keys change.";
    expect(await deploy(at, ana, await planOf(null, V1))).toMatchObject({ ok: true });
    for (const more of [{ vars: { MODE: "b", OLD: "x" } }, { secrets: { KEY: "s2" } }]) {
      const { first, all } = await lines(at, await planOf(null, { ...V1, ...more }));
      expect(first).toContain(CHANGE);
      expect(first).not.toContain(NOTHING);
      expect(all).not.toMatch(/s1|s2/);
    }
    // Both people read "Nothing changes", and the files go up before the values do.
    const files = { "/index.html": "one" };
    const same = await planOf(files, V1);
    const first = await deploy(at, ana, same);
    for (const group of first.data!.upload!) await upload(at, ana, files, group);
    expect(await deploy(at, ana, same)).toMatchObject({ ok: true });
    const again = { ...same, assets: { files: await listed({ "/index.html": "one" }) } };
    const { askId, first: says } = await lines(at, again);
    expect(says).toContain(NOTHING);
    expect(await approve(at, askId)).toMatchObject({ ok: true });
    const other = await deploy(at, agent, { ...again, secrets: { KEY: "s2" } });
    expect(other).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(other.askId).not.toBe(askId);
    expect((await pageOf(at, other.askId)).first).toContain(CHANGE);
  });

  it("covers no other value in the middle of a deploy whose page said that nothing changes", async () => {
    const at = await seed();
    const files = { "/index.html": "one" };
    const plan = await planOf(files, V1);
    const live = await deploy(at, ana, plan);
    for (const group of live.data!.upload!) await upload(at, ana, files, group);
    expect(await deploy(at, ana, plan)).toMatchObject({ ok: true });
    await inCloudflare(at, (workers) => workers.files.clear());
    const { askId } = await lines(at, plan);
    expect(await approve(at, askId)).toMatchObject({ ok: true });
    const { data } = await deploy(at, agent, plan);
    for (const group of data!.upload!) await upload(at, agent, files, group);
    expect(await deploy(at, agent, { ...plan, vars: { MODE: "z", OLD: "x" } })).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
  });

  it("keeps the warning about an open app red on every deploy, and names the times that it keeps", async () => {
    const at = await seed();
    const hostnames = ["api.example.com"];
    expect(await deploy(at, ana, await planOf(null, { ...V1, hostnames }))).toMatchObject({ ok: true });
    await inDb(at.object, (sql) => {
      putWire(sql, wire("all", { targetId: "team", who: "everyone", level: "view" }));
    });
    const { crons: _crons, ...kept } = V1;
    for (let turn = 0; turn < 2; turn++) {
      const plan = await planOf(null, { ...kept, hostnames });
      const { view, first, details } = await pageOf(at, (await deploy(at, agent, plan)).askId);
      expect(view.decision.lines).toContainEqual({
        text: "Anyone on the internet can open this app. Everyone may view it.",
        kind: "public",
      });
      expect(first.join("\n")).not.toMatch(/No longer|New ·/);
      expect(details).toContain('Starts by itself (UTC): "0 * * * *"');
      // The next version leaves the times out too, and they still run.
      expect(await deploy(at, ana, plan)).toMatchObject({ ok: true });
    }
    const { first } = await lines(at, await planOf(null, { ...kept, hostnames, crons: [] }));
    expect(first).toContain('No longer · Starts by itself (UTC): "0 * * * *"');
  });

  it("ends a request when another deploy goes live first", async () => {
    const at = await seed();
    const plan = await planOf(null, V1);
    expect(await deploy(at, ana, plan)).toMatchObject({ ok: true });
    const { askId, first } = await lines(at, plan);
    expect(first).toContain(NOTHING);
    expect(await deploy(at, ana, { ...plan, vars: { MODE: "z" } })).toMatchObject({ ok: true });
    expect((await approve(at, askId)).error?.message).toContain("changed");
    expect((await lines(at, plan)).first).toContain("Variables (values hidden): new OLD");
  });

  it("compares with nothing while visitors get two versions", async () => {
    const at = await seed();
    const plan = await planOf(null, V1);
    expect(await deploy(at, ana, plan)).toMatchObject({ ok: true });
    await inCloudflare(at, (workers) => void (workers.split = true));
    expect((await lines(at, plan)).first).toContain(
      "kitshn does not know what the running version had, so it cannot say what changes.",
    );
  });

  it("says nothing about a version before the first one", async () => {
    const at = await seed(false);
    const { first } = await lines(at, await planOf(null, V1));
    expect(first).toContain("Variables (values hidden): MODE, OLD");
    expect(first.join("\n")).not.toMatch(/running version/);
  });
});

describe("the files of a Worker", () => {
  it("lets no other bytes pass than the approved ones, whoever sends them", async () => {
    const at = await seed();
    const plan = await planOf(FILES);
    await approve(at, (await deploy(at, agent, plan)).askId);
    const { data } = await deploy(at, agent, plan);
    for (const lie of ["<p>two</p>", "<p>one</p", "<p>one</p>!"])
      expect(await upload(at, agent, FILES, ["/index.html"], { "/index.html": lie })).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("not the one that this deploy covers") },
      });
    expect(await inCloudflare(at, ({ files }) => files.size)).toBe(0);
    // A file with a true line of its own is no file of the plan, so the deploy still waits.
    const other = { "/evil.html": "<p>evil</p>" };
    expect(await upload(at, agent, other, ["/evil.html"])).toMatchObject({ ok: true, data: { done: false } });
    expect((await deploy(at, agent, plan)).data?.upload?.flat().sort()).toEqual(Object.keys(FILES).sort());
    await uploadAll(at, agent, FILES, data!.upload!);
    expect((await deploy(at, agent, plan)).data).not.toHaveProperty("upload");
  });

  it("names a file by a secret of this kitshn, so nobody can place other bytes under that name before", async () => {
    const at = await seed();
    const files = { "/index.html": "x" };
    const started = await deploy(at, ana, await planOf(files));
    await uploadAll(at, ana, files, started.data!.upload!);
    const [name] = await inCloudflare(at, (workers) => [...workers.files.keys()]);
    expect(name).toMatch(/^[a-f0-9]{32}$/);
    const text = await sha256("x");
    const guesses = [
      text,
      await sha256(`worker-file\n${text}\n${typeOf("/index.html")}`),
      await sha256("eA==html"),
    ];
    expect(guesses.map((guess) => guess.slice(0, 32))).not.toContain(name);
  });

  it("takes files only from the caller of the deploy, and only while it waits for them", async () => {
    const at = await seed();
    const refused = { ok: false, error: { message: expect.stringContaining("No deploy of yours waits") } };
    expect(await upload(at, agent, FILES, ["/app.js"])).toMatchObject(refused);
    const plan = await planOf(FILES);
    await deploy(at, ana, plan);
    expect(await upload(at, agent, FILES, ["/app.js"])).toMatchObject(refused);
    expect(await askCount(at)).toBe(0);
  });
});

describe("a Worker deploy that stops half way", () => {
  /** The agent has an approval, and the files are at Cloudflare. */
  async function ready(running = true) {
    const at = await seed(running);
    const plan = await planOf(FILES);
    await approve(at, (await deploy(at, agent, plan)).askId);
    const { data } = await deploy(at, agent, plan);
    await uploadAll(at, agent, FILES, data!.upload!);
    return { at, plan };
  }

  it("goes on after a lost reply of the script, without sending it twice", async () => {
    const { at, plan } = await ready();
    await inCloudflare(
      at,
      (workers) => void (workers.fail = { at: "PUT /accounts/acct/workers/scripts/api", after: true }),
    );
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: false });
    expect((await jobs(at))[0]).toMatchObject({ state: "failed" });
    expect(await deploy(at, agent, plan)).toMatchObject({
      ok: true,
      data: { observedVersion: expect.any(String) },
    });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
    expect(await jobs(at)).toEqual([{ state: "succeeded", summary: null }]);
    expect(await askCount(at)).toBe(1);
  });

  it.each([undefined, 400, 503])("sends the script again when it did not arrive (%s)", async (status) => {
    const { at, plan } = await ready();
    const fail = { at: "PUT /accounts/acct/workers/scripts/api", ...(status ? { status } : {}) };
    await inCloudflare(at, (workers) => void (workers.fail = fail));
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: false });
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: true, data: { script: "api" } });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
    expect(await askCount(at)).toBe(1);
  });

  it("says that nobody knows what is live when somebody else changed it meanwhile, and then asks again", async () => {
    const { at, plan } = await ready();
    await inCloudflare(
      at,
      (workers) => void (workers.fail = { at: "PUT /accounts/acct/workers/scripts/api", after: true }),
    );
    await deploy(at, agent, plan);
    await inCloudflare(at, (workers) => workers.live("api", "somebody-else"));
    expect(await deploy(at, agent, plan)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("another version is live now") },
    });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
    expect((await deploy(at, agent, plan)).askId).toEqual(expect.any(String));
  });

  it("keeps the approval while Cloudflare does not say which version is live", async () => {
    const { at, plan } = await ready();
    await inCloudflare(
      at,
      (workers) => void (workers.fail = { at: "PUT /accounts/acct/workers/scripts/api", after: true }),
    );
    await deploy(at, agent, plan);
    await inCloudflare(at, (workers) => void (workers.fail = { at: "/versions/", status: 503 }));
    expect(await deploy(at, agent, plan)).toMatchObject({
      ok: false,
      error: { code: "offline", message: expect.stringContaining("Run the same deploy again") },
    });
    expect(await deploy(at, agent, plan)).toMatchObject({
      ok: true,
      data: { observedVersion: expect.any(String) },
    });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
    expect(await askCount(at)).toBe(1);
  });

  it("turns off the workers.dev address before anything that can fail after it", async () => {
    const { at, plan } = await ready(false);
    await inCloudflare(at, (workers) => void (workers.fail = { at: "/schedules", status: 400 }));
    const timed = { ...plan, crons: ["0 * * * *"] };
    expect(await deploy(at, ana, timed)).toMatchObject({ ok: false });
    expect(await inCloudflare(at, ({ calls }) => calls.some((each) => each.endsWith("/subdomain")))).toBe(
      true,
    );
    expect(await deploy(at, ana, timed)).toMatchObject({ ok: true });
  });

  it("does not take away a new script that somebody else replaced meanwhile", async () => {
    const { at, plan } = await ready(false);
    await inCloudflare(at, (workers) => {
      workers.fail = { at: "/subdomain", status: 500, also: () => workers.live("api", "somebody-else") };
    });
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: false });
    expect(await inCloudflare(at, ({ scripts }) => scripts.get("api")?.tag)).toBe("somebody-else");
  });

  it("asks again when another version went live before it", async () => {
    const { at, plan } = await ready();
    await inCloudflare(at, (workers) => workers.live("api", "somebody-else"));
    expect((await deploy(at, agent, plan)).askId).toEqual(expect.any(String));
    expect(await inCloudflare(at, ({ uploads }) => uploads)).toEqual([]);
  });

  it("asks again when the share of the caller is gone", async () => {
    const { at, plan } = await ready();
    await inDb(at.object, (sql) => deleteWire(sql, "ask-agent"));
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: false, error: { code: "refused" } });
    await inDb(at.object, (sql) =>
      putWire(sql, wire("ask-agent", { targetId: "team", who: "agent", asks: "ana" })),
    );
    expect(await inCloudflare(at, ({ uploads }) => uploads)).toEqual([]);
  });

  it("does not go on for a pull request run, which has the same Member and could send other values", async () => {
    const { at, plan } = await ready();
    const pull = { ...agent, preview: true, oidcPr: 7, oidcEvent: "pull_request", oidcHeadRef: "patch" };
    const refused = { ok: false, error: { code: "refused" } };
    expect(await deploy(at, pull, { ...plan, vars: {} })).toMatchObject(refused);
    expect(await upload(at, pull, FILES, ["/app.js"])).toMatchObject(refused);
    expect(await inCloudflare(at, ({ uploads }) => uploads)).toEqual([]);
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: true, data: { script: "api" } });
  });

  it("goes on after any share meanwhile, and asks again once the app has another name", async () => {
    const open = { who: "everyone", level: "view", targetKind: "card", targetId: "api" };
    const share = { wireId: null, ops: null, asks: null, needsPasskey: false, endsAt: null, ...open };
    const { at, plan } = await ready();
    const { askId } = await send(at, agent, "wire.set", share);
    expect(await approve(at, askId)).toMatchObject({ ok: true });
    expect(await send(at, agent, "wire.set", share)).toMatchObject({ ok: true });
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: true, data: { script: "api" } });

    const other = await ready();
    await inDb(other.at.object, (sql) =>
      putWire(sql, wire("open", { ...open, level: "view" as const, targetKind: "card" })),
    );
    expect(await deploy(other.at, agent, other.plan)).toMatchObject({ ok: true, data: { script: "api" } });

    const renamed = await ready();
    await inDb(renamed.at.object, (sql) => sql.exec("UPDATE cards SET name='Other' WHERE id='api'"));
    expect((await deploy(renamed.at, agent, renamed.plan)).askId).toEqual(expect.any(String));
  });

  it("compares the lost reply first, also for a caller who needs no approval any more", async () => {
    const { at, plan } = await ready();
    await inCloudflare(
      at,
      (workers) => void (workers.fail = { at: "PUT /accounts/acct/workers/scripts/api", after: true }),
    );
    await deploy(at, agent, plan);
    await inCloudflare(at, (workers) => workers.live("api", "somebody-else"));
    await inDb(at.object, (sql) => putWire(sql, wire("ask-agent", { targetId: "team", who: "agent" })));
    expect(await deploy(at, agent, plan)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("another version is live now") },
    });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
  });

  it("goes on for a caller who needs no approval any more, with the files that arrived", async () => {
    const { at, plan } = await ready();
    await inDb(at.object, (sql) => putWire(sql, wire("ask-agent", { targetId: "team", who: "agent" })));
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: true, data: { script: "api" } });
    expect(await inCloudflare(at, ({ uploads }) => uploads.length)).toBe(1);
    const sessions = ({ calls }: FakeWorkers) =>
      calls.filter((each) => each.endsWith("upload-session")).length;
    expect(await inCloudflare(at, sessions)).toBe(1);
  });

  it("goes on when the token of the upload is too old, and ends after a day", async () => {
    const { at, plan } = await ready();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2 * HOUR);
    expect((await deploy(at, agent, plan)).data).toMatchObject({ script: "api" });
    clock.mockRestore();

    const second = await planOf({ "/index.html": "<p>late</p>" });
    await approve(at, (await deploy(at, agent, second)).askId);
    expect((await deploy(at, agent, second)).data?.upload).toEqual([["/index.html"]]);
    vi.spyOn(Date, "now").mockReturnValue(now + 25 * HOUR);
    await runInDurableObject(stub(at.object), (instance) => instance.alarm());
    expect(await jobs(at)).toEqual([
      { state: "succeeded", summary: null },
      { state: "failed", summary: "This deploy did not finish within 24 hours. Deploy again." },
    ]);
    expect((await deploy(at, agent, second)).askId).toEqual(expect.any(String));
  });

  it("takes a new Worker away again when its workers.dev address stays on, and goes on after that", async () => {
    const { at, plan } = await ready(false);
    await inCloudflare(at, (workers) => void (workers.fail = { at: "/subdomain", status: 500 }));
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: false });
    expect(await inCloudflare(at, ({ scripts }) => scripts.size)).toBe(0);
    expect(await deploy(at, agent, plan)).toMatchObject({ ok: true, data: { script: "api" } });
    expect(await askCount(at)).toBe(1);
  });
});

describe("what a Worker deploy needs", () => {
  it.each(["a share for the deploy alone", "an approval for an hour"])(
    "is enough for its files too: %s",
    async (way) => {
      const at = await seed();
      const plan = await planOf(FILES);
      if (way.startsWith("a share"))
        await inDb(at.object, (sql) =>
          putWire(sql, wire("ask-agent", { targetId: "team", who: "agent", ops: ["cf-app.deploy"] })),
        );
      else {
        const { askId } = await deploy(at, agent, plan);
        const answer = { answer: "approve", duration: "1h", targetScope: "card", opScope: "op" };
        expect(await send(at, ana, "ask.answer", { askId, ...answer })).toMatchObject({ ok: true });
      }
      await uploadAll(at, agent, FILES, (await deploy(at, agent, plan)).data!.upload!);
      expect(await deploy(at, agent, plan)).toMatchObject({ ok: true, data: { script: "api" } });
    },
  );

  it("takes the last group again when its answer got lost", async () => {
    const at = await seed();
    const { data } = await deploy(at, ana, await planOf(FILES));
    await uploadAll(at, ana, FILES, data!.upload!);
    expect(await upload(at, ana, FILES, data!.upload!.at(-1)!)).toEqual({ ok: true, data: { done: true } });
  });

  it("is a list that names each path once", async () => {
    const at = await seed();
    const files = [...(await listed({ "/index.html": "one" })), ...(await listed({ "/index.html": "two" }))];
    expect(await deploy(at, agent, await planOf(null, { assets: { files } }))).toMatchObject({
      ok: false,
      error: { code: "invalid", message: "The list of files names a path twice." },
    });
    expect(await askCount(at)).toBe(0);
  });

  it.each([
    ["addresses", { script: "api", hostnames: ["b.example.com"] }],
    ["script", { script: "other", hostnames: ["a.example.com"] }],
  ])("is asked again when the %s that it keeps change", async (_, config) => {
    const at = await seed();
    const put = (workload: object) =>
      inDb(at.object, (sql) => {
        const capabilities = { workload: { driver: "cf-worker", ...workload } };
        putCard(sql, card("api", { placeId: "place-edge", roomId: "team", capabilities }));
        putWire(
          sql,
          wire("zone", { targetKind: "card", targetId: "zone-example_com", who: "agent", level: "use" }),
        );
      });
    await put({ script: "api", hostnames: ["a.example.com"] });
    const plan = await planOf(FILES);
    await approve(at, (await deploy(at, agent, plan)).askId);
    await uploadAll(at, agent, FILES, (await deploy(at, agent, plan)).data!.upload!);
    await put(config);
    expect((await deploy(at, agent, plan)).askId).toEqual(expect.any(String));
    expect(await inCloudflare(at, ({ uploads }) => uploads)).toEqual([]);
  });

  it("ends its Job also when the card is gone", async () => {
    const at = await seed();
    await deploy(at, ana, await planOf(FILES));
    expect(await send(at, ana, "card.delete", { cardId: "api" })).toMatchObject({ ok: true });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * HOUR);
    await runInDurableObject(stub(at.object), (instance) => instance.alarm());
    expect(await jobs(at)).toMatchObject([{ state: "failed" }]);
    expect(await inDb(at.object, (sql) => sql.exec("SELECT 1 FROM deploy_starts").toArray())).toEqual([]);
  });
});

describe("two deploys of one Worker", () => {
  it("run one after the other, and the newer one ends the older one that waits for files", async () => {
    const at = await seed();
    const older = await planOf(FILES);
    const started = await deploy(at, ana, older);
    const newer = await planOf(null, { module: "export default { newer: true }" });
    const both = await Promise.all([deploy(at, ana, newer), deploy(at, ana, newer)]);
    expect(both).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await upload(at, ana, FILES, started.data!.upload![0]!)).toMatchObject({ ok: false });
    expect((await jobs(at))[0]).toEqual({
      state: "failed",
      summary: "A newer deploy of this app took its place.",
    });
    expect(await inCloudflare(at, ({ scripts }) => scripts.get("api")!.module)).toContain("newer");
  });

  it("keeps the addresses that the app has when the plan names none", async () => {
    const at = await seed();
    expect(await deploy(at, ana, await planOf(null))).toMatchObject({ ok: true });
    const kept = await inDb(
      at.object,
      (sql) => getCard(sql, "api")!.capabilities.workload!.config["hostnames"],
    );
    expect(kept).toEqual([]);
  });
});
