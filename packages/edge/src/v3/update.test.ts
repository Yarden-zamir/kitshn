import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOST, freshRoutes, migratedRoutes, ok } from "./install.fixture.ts";

// An update that breaks something goes back by itself. The real installer runs with the real curl against a Cloudflare
// that keeps its versions and deployments. Only `sleep` and `date` are fakes, so a minute costs nothing.

const installer = join(import.meta.dirname, "../../public/install");
const SCRIPT = "/accounts/acc/workers/scripts/kitshn";
const KEY = "a-key-of-the-check-that-no-log-may-show-0001";
const PAGES = ["one.example.com", "two.example.com", "three.example.com"];

interface Answer {
  map: boolean;
  files: boolean;
  alarm: boolean;
  connected: number;
  reached: number;
  reads: number;
  pages: string[];
  kernel: string | null;
}
const works: Omit<Answer, "kernel"> = {
  map: true,
  files: true,
  alarm: true,
  connected: 2,
  reached: 2,
  reads: 21,
  pages: PAGES,
};
interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

class Cloudflare {
  readonly calls: Call[] = [];
  /** The version that serves, or two that share the traffic. */
  serving = ["v-old"];
  private made = 0;
  /** Seconds since the upload. Before it: -1. */
  uploadedAt: number | null = null;
  now = () => 0;
  bindings: { type: string; name: string; text?: string; class_name?: string }[] = [
    ...(migratedRoutes[`GET ${SCRIPT}/settings`] as { result: { bindings: [] } }).result.bindings,
    { type: "plain_text", name: "KITSHN_VERSION", text: "release-old" },
    { type: "plain_text", name: "KITSHN_CHECK_KEY", text: KEY },
  ];
  routes: Record<string, unknown> = {
    ...migratedRoutes,
    [`GET /accounts/acc/workers/scripts`]: ok([{ id: "kitshn", migration_tag: "v2" }]),
  };
  /** What the new version, and what the old one answers. `after` counts seconds from the upload. */
  fresh: (after: number) => Partial<Answer> | null = () => ({});
  old: () => Partial<Answer> | null = () => ({});
  page: (host: string, version: string, after: number) => number = () => 200;
  /** Seconds until the edge serves a new version. */
  lag = 0;
  intercept: (method: string, path: string, cloud: Cloudflare) => unknown = () => undefined;

  after = () => (this.uploadedAt === null ? -1 : this.now() - this.uploadedAt);
  /** The version that answers a visitor now. */
  live() {
    const current = this.serving[0]!;
    return current !== "v-old" && this.after() < this.lag ? "v-old" : current;
  }
  version() {
    this.serving = [`v-new-${++this.made}`];
    this.uploadedAt ??= this.now();
    return ok({});
  }
  puts = (path: string) => this.calls.filter((call) => call.method === "PUT" && call.path === SCRIPT + path);
  backs = () =>
    this.calls.filter(({ method, path }) => method === "POST" && path.startsWith(SCRIPT + "/deployments"));

  api(method: string, path: string, body: string): unknown {
    const custom = this.intercept(method, path, this);
    if (custom !== undefined) return custom;
    const [bare] = path.split("?");
    switch (`${method} ${bare}`) {
      case `GET ${SCRIPT}/settings`:
        return ok({ bindings: this.bindings });
      case `GET ${SCRIPT}/deployments`:
        return ok({
          deployments: [
            {
              versions: this.serving.map((id) => ({ version_id: id, percentage: 100 / this.serving.length })),
            },
            { versions: [{ version_id: "v-older", percentage: 100 }] },
          ],
        });
      case `POST ${SCRIPT}/deployments`:
        this.serving = (JSON.parse(body) as { versions: { version_id: string }[] }).versions.map(
          (v) => v.version_id,
        );
        return ok({ id: "deployment" });
      case `PUT ${SCRIPT}`:
      case `PUT ${SCRIPT}/secrets`:
        return this.version();
    }
    const route = this.routes[`${method} ${path}`] ?? this.routes[`${method} ${bare}`];
    if (route !== undefined) return route;
    const sent = body.startsWith("{") ? (JSON.parse(body) as { domain?: string }) : {};
    return ok({ ...sent, id: "made", aud: `aud-${sent.domain ?? ""}` });
  }

  /** Answers a request, or `null` for a lost connection. */
  answer(host: string, method: string, path: string, headers: IncomingMessage["headers"], body: string) {
    this.calls.push({
      method,
      path: host === "api.cloudflare.com" ? path.slice("/client/v4".length) : host + path,
      body,
    });
    if (host === "api.cloudflare.com")
      return { status: 200, body: this.api(method, path.slice("/client/v4".length), body) };
    const version = this.live();
    if (host !== HOST) {
      const status = this.page(host, version, this.after());
      return status === 0 ? null : { status, body: {} };
    }
    const answer = version === "v-old" ? this.old() : this.fresh(this.after());
    if (answer === null) return { status: 503, body: {} };
    // An unknown address gives the page of the map.
    if (headers["x-kitshn-check-key"] !== this.key()) return { status: 200, body: "<html>" };
    return { status: 200, body: { worker: version, kernel: version, ...works, ...answer } };
  }
  /** The key of the version that serves: the upload can bring the first one. */
  key() {
    const upload = this.puts("")[0]?.body ?? "";
    const sent = /"name":"KITSHN_CHECK_KEY","text":"([^"]+)"/.exec(upload)?.[1];
    return this.live() === "v-old"
      ? this.bindings.find(({ name }) => name === "KITSHN_CHECK_KEY")?.text
      : sent;
  }
}

const CURL = `#!/bin/sh
# The real curl, with each https address on the local port.
for arg do
  shift
  case "$arg" in https://*) arg="http://127.0.0.1:$PORT/\${arg#https://}" ;; esac
  set -- "$@" "$arg"
done
exec ${spawnSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).stdout.trim()} -q "$@"
`;

async function update(cloud: Cloudflare, env: Record<string, string> = {}, needs: string | null = "19") {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-update-"));
  const clock = join(dir, "clock");
  cloud.now = () => Number(readFileSync(clock, "utf8"));
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("latin1");
    request.on("data", (part: string) => (body += part));
    request.on("end", () => {
      const [, host, rest] = /^\/([^/]+)(\/.*)$/.exec(request.url!)!;
      const answer = cloud.answer(host!, request.method!, rest!, request.headers, body);
      if (answer === null) return void request.socket.destroy();
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    writeFileSync(clock, "1000000");
    const program = (name: string, text: string) => writeFileSync(join(dir, name), text, { mode: 0o755 });
    program("curl", CURL);
    program("sleep", `#!/bin/sh\necho $(($(cat "${clock}") + $1)) >"${clock}"\n`);
    program("date", `#!/bin/sh\ncat "${clock}"\n`);
    const bundle = join(dir, "bundle");
    mkdirSync(bundle);
    writeFileSync(join(bundle, "version"), "release-new\n");
    writeFileSync(join(bundle, "assets.json"), "{}");
    writeFileSync(join(bundle, "worker.js"), "export default {};");
    if (needs !== null) writeFileSync(join(bundle, "needs-reader"), needs + "\n");
    spawnSync("tar", ["-czf", join(dir, "bundle.tar.gz"), "-C", bundle, "."]);
    const child = spawn("sh", [installer], {
      env: {
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        PORT: String((server.address() as AddressInfo).port),
        TMPDIR: dir,
        CLOUDFLARE_API_TOKEN: "token",
        KITSHN_HOST: HOST,
        KITSHN_OWNER_EMAILS: "owner@example.com",
        KITSHN_BUNDLE: join(dir, "bundle.tar.gz"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (part) => (out += part));
    child.stderr.on("data", (part) => (err += part));
    const status = await new Promise<number | null>((done) => child.on("close", done));
    const all = out + err;
    // The log of a release is public.
    for (const secret of [KEY, "x-kitshn-check-key", ...PAGES]) expect(all).not.toContain(secret);
    expect(all).not.toContain("jq: error");
    expect(existsSync(join(dir, "bundle.tar.gz"))).toBe(true);
    return { status, out, err, all, waited: cloud.now() - 1000000 };
  } finally {
    const end = cloud.now();
    cloud.now = () => end;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const cloudflare = (changes: Partial<Cloudflare> = {}) => Object.assign(new Cloudflare(), changes);
const lastLine = (text: string) => text.trimEnd().split("\n").at(-1);

describe.concurrent("an update", { timeout: 60_000 }, () => {
  it("that works costs one line and no wait", async () => {
    const cloud = cloudflare();
    const { status, out, err, waited } = await update(cloud);
    expect(status, err).toBe(0);
    expect(waited).toBe(0);
    expect(out).toContain(
      "checked: the map works, connected machines: 2, public pages that answer as before: 3\n",
    );
    expect(out).not.toMatch(/waiting|note: {4}this update/);
    expect(cloud.backs()).toEqual([]);
    expect(cloud.live()).toMatch(/^v-new/);
    // An object that stays active would keep the old code for longer than the check waits.
    expect(cloud.puts("")[0]!.body).toContain('"code_update_strategy":{"mode":"immediate"}');
    expect(cloud.puts("")[0]!.body).toContain('{"type":"version_metadata","name":"CF_VERSION_METADATA"}');
    // Each page once before and once after.
    for (const page of PAGES) expect(cloud.calls.filter(({ path }) => path === page + "/")).toHaveLength(2);
  });

  it.each<[string, Partial<Cloudflare>, string]>([
    [
      "whose map cannot read its data",
      { fresh: () => ({ map: false, kernel: null, alarm: false, connected: 0, reached: 0, pages: [] }) },
      "the map does not load its data",
    ],
    ["whose map lost a file", { fresh: () => ({ files: false }) }, "the map does not find its own files"],
    ["that arms no alarm", { fresh: () => ({ alarm: false }) }, "work that is due has no alarm"],
    [
      "that breaks only the pages",
      {
        page: (host, version) =>
          version === "v-old" ? 200 : ({ [PAGES[0]!]: 500, [PAGES[1]!]: 404 }[host] ?? 200),
      },
      "2 of 3 public pages no longer answer",
    ],
    [
      "that drops the connection of a page",
      { page: (host, version) => (version !== "v-old" && host === PAGES[2] ? 0 : 302) },
      "1 of 3 public pages no longer answer",
    ],
    [
      "that no machine can reach",
      { fresh: () => ({ connected: 0, reached: 0 }) },
      "none of the 2 connected machines came back",
    ],
    ["that answers nothing", { fresh: () => null }, "it does not answer the check"],
    ["that never appears", { lag: 1000 }, "Cloudflare still serves another version"],
    [
      "whose old kernel stays",
      { fresh: () => ({ kernel: "v-old" }) },
      "the map still runs in another version",
    ],
  ])("%s goes back", async (_, changes, reason) => {
    const cloud = cloudflare(changes);
    const { status, err, waited, out } = await update(cloud);
    expect(err).toContain(`kitshn: the check of release-new failed: ${reason}.\n`);
    expect(lastLine(err)).toBe(
      "kitshn: went back to release-old with its settings and secrets. It passes the same check.",
    );
    expect(out).not.toContain("Installed kitshn");
    expect(status).toBe(3);
    expect(cloud.serving).toEqual(["v-old"]);
    expect(waited).toBeGreaterThanOrEqual(60);
    expect(waited).toBeLessThan(70);
    expect(cloud.backs().map(({ path, body }) => [path, JSON.parse(body) as unknown])).toEqual([
      [
        `${SCRIPT}/deployments?force=true`,
        {
          strategy: "percentage",
          versions: [{ version_id: "v-old", percentage: 100 }],
          annotations: { "workers/message": "kitshn went back" },
          code_update_strategy: { mode: "immediate" },
        },
      ],
    ]);
  });

  it("that appears late, and whose pages and machines come later still, stays", async () => {
    const cloud = cloudflare({
      lag: 20,
      fresh: (after) =>
        after < 35 ? { connected: 0, reached: 0, ...(after < 30 && { map: false, pages: [] }) } : {},
      page: (_host, version, after) => (version !== "v-old" && after < 45 ? 503 : 200),
    });
    const { status, err, waited } = await update(cloud);
    expect(status, err).toBe(0);
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(60);
    expect(cloud.backs()).toEqual([]);
  });

  it("goes back for a page that breaks only after the first look at the map failed", async () => {
    const cloud = cloudflare({
      fresh: (after) => (after < 10 ? { map: false, kernel: null, pages: [] } : {}),
      page: (_host, version) => (version === "v-old" ? 200 : 500),
    });
    expect((await update(cloud)).err).toContain("3 of 3 public pages no longer answer");
  });

  it("that restarts the only machine for its own update stays", async () => {
    const cloud = cloudflare({
      old: () => ({ connected: 1, reached: 1 }),
      fresh: () => ({ connected: 0, reached: 1 }),
    });
    const { status, err } = await update(cloud);
    expect(status, err).toBe(0);
  });

  it("does not count a page that was broken before, that somebody closed, or that a bot check hides", async () => {
    const cloud = cloudflare({
      old: () => ({ pages: [...PAGES, "broken.example.com"] }),
      fresh: () => ({ pages: [PAGES[0]!, PAGES[1]!, "broken.example.com", "new.example.com"] }),
      page: (host, version) => {
        if (host === "broken.example.com" || host === "new.example.com") return 500;
        return version === "v-old" ? 200 : host === PAGES[0] ? 403 : host === PAGES[1] ? 429 : 404;
      },
    });
    const { status, err, waited } = await update(cloud);
    expect(status, err).toBe(0);
    expect(waited).toBe(0);
  });

  it("stays when the problem was there before, and says that it is still there", async () => {
    const limit = () => ({ map: false, kernel: null, alarm: false, connected: 0, reached: 0, pages: [] });
    const cloud = cloudflare({ old: limit, fresh: limit });
    const { status, err } = await update(cloud);
    expect(err).toContain(
      "installed release-new, but as before this update, the map does not load its data.",
    );
    expect(cloud.backs()).toEqual([]);
    expect(cloud.live()).toMatch(/^v-new/);
    // The release must not give this version to others.
    expect(status).toBe(4);
    // The version that holds the fix.
    expect((await update(cloudflare({ old: limit }))).status).toBe(0);
  });

  const drop = (name: string) => (cloud: Cloudflare) => {
    cloud.bindings = cloud.bindings.filter((binding) => binding.name !== name);
  };
  it.each<[string, string, (cloud: Cloudflare) => void, Record<string, string>, string]>([
    [
      "from a version without the check",
      "the version that runs does not answer the check",
      drop("KITSHN_CHECK_KEY"),
      {},
      "19",
    ],
    [
      "from a version that does not answer",
      "the version that runs does not answer the check",
      (c) => (c.old = () => null),
      {},
      "19",
    ],
    [
      "to data that the old version cannot read",
      "the version that runs cannot read the data of the new one",
      () => {},
      {},
      "22",
    ],
    [
      "with other Durable Object classes",
      "the Durable Object classes change",
      (c) => (c.routes["GET /accounts/acc/workers/scripts"] = ok([{ id: "kitshn", migration_tag: "v1" }])),
      {},
      "19",
    ],
    ["with a first master key", "the master key changes", drop("KITSHN_STORES_KEY"), {}, "19"],
    [
      "with another master key",
      "the master key changes",
      () => {},
      { KITSHN_SET_STORES_KEY: "1", KITSHN_STORES_KEY: "s".repeat(32) },
      "19",
    ],
    [
      "while two versions share the traffic",
      "Cloudflare does not name one version that runs",
      (c) => (c.serving = ["v-old", "v-canary"]),
      {},
      "19",
    ],
  ])("%s says that it cannot go back", async (_, reason, prepare, env, needs) => {
    const good = cloudflare();
    prepare(good);
    const { status, out, err } = await update(good, env, needs);
    expect(status, err).toBe(0);
    const line = `note:    this update cannot go back by itself, because ${reason}.\n`;
    expect(out.indexOf(line)).toBeGreaterThan(0);
    expect(out.indexOf(line)).toBeLessThan(out.indexOf("uploaded the Worker"));

    const bad = cloudflare({ fresh: () => ({ files: false }) });
    prepare(bad);
    const failed = await update(bad, env, needs);
    expect(failed.err).toContain("the check of release-new failed: the map does not find its own files.");
    expect(lastLine(failed.err)).toContain("kitshn: the new version stays.");
    expect(failed.status).toBe(4);
    expect(bad.backs()).toEqual([]);
  });

  it("does not check a first installation, whose new address may need minutes", async () => {
    const cloud = cloudflare({ routes: freshRoutes, fresh: () => null });
    const { status, out, err } = await update(cloud);
    expect(status, err).toBe(0);
    expect(out).toContain("this update cannot go back by itself, because this is the first installation.");
    expect(cloud.calls.filter(({ path }) => path.startsWith(HOST))).toEqual([]);
  });

  it("does not check an older release that does not know the check", async () => {
    const { status, out, err } = await update(cloudflare({ fresh: () => null }), {}, null);
    expect(status, err).toBe(0);
    expect(out).toContain("because the version to install does not know the check.");
  });

  it("keeps the key that it made once", async () => {
    const first = cloudflare();
    drop("KITSHN_CHECK_KEY")(first);
    await update(first);
    expect(first.key()).toMatch(/^.{43}=$/);
    const second = cloudflare();
    await update(second);
    expect(second.key()).toBe(KEY);
  });
});

describe.concurrent("the way back", { timeout: 60_000 }, () => {
  const broken = { fresh: () => ({ files: false }) };
  it("leads to the version from before the first secret, although later ones look newer", async () => {
    const cloud = cloudflare({
      ...broken,
      bindings: [...new Cloudflare().bindings, { type: "secret_text", name: "KITSHN_V3_BACKUP" }],
    });
    // An update of a secret comes before the upload here, and the token after it.
    const { status } = await update(cloud, { KITSHN_SET_TOKEN: "1" });
    expect(cloud.puts("/secrets").length).toBeGreaterThanOrEqual(2);
    expect(status).toBe(3);
    expect(cloud.serving).toEqual(["v-old"]);
  });

  it("says when the old version does not pass either", async () => {
    let uploaded = false;
    const cloud = cloudflare({
      ...broken,
      old: () => (uploaded ? { map: false, kernel: null, pages: [] } : {}),
      intercept: (method, path) => void (uploaded ||= method === "PUT" && path === SCRIPT),
    });
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toMatch(
      /went back to release-old .* It does not pass the check either: the map does not load its data\. Look at the logs/,
    );
    expect(status).toBe(3);
  });

  it("never guesses when another version runs in the meantime", async () => {
    let looks = 0;
    const cloud = cloudflare({
      ...broken,
      intercept: (method, path, c) => {
        if (method === "GET" && path === SCRIPT + "/deployments" && c.uploadedAt !== null && ++looks === 2)
          c.serving = ["v-somebody"];
      },
    });
    const { status, err } = await update(cloud);
    expect(status).toBe(4);
    expect(err).toContain("somebody else changed the Worker");
    expect(lastLine(err)).toContain(
      "the new version stays. To choose another one, open https://dash.cloudflare.com/",
    );
    expect(cloud.backs()).toEqual([]);
  });

  it("says that the new version stays when Cloudflare refuses, and believes a lost answer only after a look", async () => {
    const isBack = (method: string, path: string) =>
      method === "POST" && path.startsWith(SCRIPT + "/deployments");
    const refused = cloudflare({
      ...broken,
      intercept: (method, path) =>
        isBack(method, path)
          ? { success: false, errors: [{ code: 10220, message: "secret changed" }] }
          : undefined,
    });
    const no = await update(refused);
    expect(no.status).toBe(4);
    expect(no.err).toContain("Cloudflare did not go back: 10220: secret changed");
    expect(refused.live()).toMatch(/^v-new/);

    const lost = cloudflare({
      ...broken,
      intercept: (method, path, c) => {
        if (!isBack(method, path)) return;
        c.serving = ["v-old"];
        return { success: false, errors: [] };
      },
    });
    expect((await update(lost)).status).toBe(3);
  });

  it("lists what stays outside the Worker", async () => {
    const cloud = cloudflare(broken);
    const hosts = [HOST, "pages.example.com"].map((hostname) => ({ hostname, service: "kitshn" }));
    cloud.routes["GET /accounts/acc/workers/domains"] = ok(hosts);
    const { out } = await update(cloud);
    const list = out.slice(out.indexOf("These changes of this run are outside the Worker and stay:"));
    expect(list).toContain("\n  files.example.com now serves the Worker\n");
    expect(list).not.toContain("uploaded the Worker");
  });

  it("also takes a run that stops half way, and a second run repairs it", async () => {
    for (const [method, path] of [
      ["GET", SCRIPT + "/secrets"],
      ["POST", SCRIPT + "/subdomain"],
      ["PUT", SCRIPT + "/secrets"],
    ]) {
      const cloud = cloudflare({
        intercept: (m, p) =>
          m === method && p === path ? { success: false, errors: [{ code: 1, message: "down" }] } : undefined,
      });
      const { status, err } = await update(cloud, { KITSHN_SET_TOKEN: "1" });
      expect(err).toContain("kitshn: this run stopped before its end.");
      expect(cloud.serving).toEqual(["v-old"]);
      // Not the status of a failed check: the release may try once more.
      expect(status).toBe(1);
      cloud.intercept = () => undefined;
      cloud.uploadedAt = null;
      expect((await update(cloud)).status).toBe(0);
      expect(cloud.serving[0]).toMatch(/^v-new/);
    }
  });
});
