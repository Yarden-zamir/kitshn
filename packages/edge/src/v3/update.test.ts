import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLOCK_PROGRAMS, ENROLLED, HOST, freshRoutes, migratedRoutes, ok } from "./install.fixture.ts";

// An update that breaks something goes back by itself. The real installer runs with the real curl against a Cloudflare
// that keeps its versions, their secrets and its deployments. Only `sleep` and `date` are fakes, so a minute costs
// nothing.

const installer = join(import.meta.dirname, "../../public/install");
const SCRIPT = "/accounts/acc/workers/scripts/kitshn";
const KEY = "a-key-of-the-check-that-no-log-may-show-0001";
const TOKEN = "an-api-token-that-no-log-may-show";
const PAGES = ["one.example.com", "two.example.com", "three.example.com"];
const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const OLD = uuid(0);
const OTHER = uuid(999);
const ASSET = "ab".repeat(16);

interface Answer {
  map: boolean;
  files: boolean;
  alarm: boolean;
  connected: number;
  reached: number;
  reads: number;
  pages: string[];
  kernel: string | null;
  /** Since 3.1. */
  changedOver?: boolean | null | undefined;
  /** Why this version never starts here. */
  refused?: string | null;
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
interface Binding {
  readonly type: string;
  readonly name: string;
  readonly text?: string;
  readonly class_name?: string;
}
interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}
/** A lost connection. */
const LOST = Symbol("lost");
/** The status of a page that hangs until curl gives up. */
const HANGS = 418;
/** The status of a page whose visit leaves no line, as when no process can start. */
const SILENT = 417;

class Cloudflare {
  readonly calls: Call[] = [];
  readonly versions = new Map<string, Binding[]>([
    [
      OLD,
      [
        ...(
          migratedRoutes[`GET ${SCRIPT}/settings`] as { result: { bindings: Binding[] } }
        ).result.bindings.map((binding) =>
          binding.type === "secret_text" ? { ...binding, text: "old " + binding.name } : binding,
        ),
        { type: "plain_text", name: "KITSHN_VERSION", text: "release-old" },
      ],
    ],
  ]);
  /** The version that is deployed, or two that share the traffic. */
  deployed = [OLD];
  /** Seconds on the clock at the first upload, and at the first way back. */
  uploadedAt: number | null = null;
  backAt: number | null = null;
  now = () => 0;
  routes: Record<string, unknown> = {
    ...migratedRoutes,
  };
  /** What the new version, and what the old one answers. `after` counts seconds from the upload. */
  fresh: (after: number) => Partial<Answer> | null = () => ({});
  old: (after: number) => Partial<Answer> | null = () => ({});
  page: (host: string, version: string, after: number) => number = () => 200;
  /** Seconds until the edge serves a new version, and what the list of deployments names. */
  lag = 0;
  listed = (): string[] => this.deployed;
  /** The version that the settings describe. */
  settingsOf: "running" | "last" = "running";
  /** `undefined` lets the call through. */
  intercept: (method: string, path: string, cloud: Cloudflare) => unknown = () => undefined;

  /** Seconds since the upload. Before it: -1. */
  after = () => (this.uploadedAt === null ? -1 : this.now() - this.uploadedAt);
  /** The version that answers a visitor now. */
  live() {
    const current = this.deployed[0]!;
    return current !== OLD && this.after() < this.lag ? OLD : current;
  }
  bindings = (version = this.deployed[0]!) => this.versions.get(version) ?? [];
  described = (version: "running" | "last") =>
    this.bindings(version === "last" ? [...this.versions.keys()].at(-1) : undefined);
  secrets = (version?: string) =>
    Object.fromEntries(
      this.bindings(version)
        .filter(({ type }) => type === "secret_text")
        .map(({ name, text }) => [name, text]),
    );
  drop(name: string) {
    this.versions.set(
      OLD,
      this.bindings(OLD).filter((binding) => binding.name !== name),
    );
  }
  /** A new version. It inherits from the version that was uploaded last, which may not be the one that runs. */
  upload(body: string) {
    const metadata = JSON.parse(/\{"main_module".*\}/.exec(body)![0]) as { bindings: Binding[] };
    const kept = this.described("last").filter(
      ({ type, name }) => type === "secret_text" && !metadata.bindings.some((each) => each.name === name),
    );
    const id = uuid(this.versions.size);
    this.versions.set(id, [...metadata.bindings, ...kept]);
    this.deployed = [id];
    this.uploadedAt ??= this.now();
    return ok({ id: "kitshn", deployment_id: id.replaceAll("-", "") });
  }
  uploads = () => this.calls.filter(({ method, path }) => method === "PUT" && path.split("?")[0] === SCRIPT);
  backs = () =>
    this.calls.filter(({ method, path }) => method === "POST" && path.startsWith(SCRIPT + "/deployments"));

  api(method: string, path: string, body: string): unknown {
    const custom = this.intercept(method, path, this);
    if (custom !== undefined) return custom;
    const [bare] = path.split("?");
    const hide = ({ text, ...binding }: Binding) =>
      binding.type === "secret_text" ? binding : { ...binding, text };
    switch (`${method} ${bare}`) {
      case `GET ${SCRIPT}/settings`:
        if (this.routes[`GET ${SCRIPT}/settings`] !== migratedRoutes[`GET ${SCRIPT}/settings`]) break;
        return ok({ bindings: this.described(this.settingsOf).map(hide) });
      case `GET ${SCRIPT}/versions`:
        return ok({ items: [...this.versions.keys()].reverse().map((id) => ({ id })) });
      case `GET ${SCRIPT}/deployments`: {
        const listed = this.listed();
        return ok({
          deployments: [
            { versions: listed.map((id) => ({ version_id: id, percentage: 100 / listed.length })) },
            { versions: [{ version_id: uuid(998), percentage: 100 }] },
          ],
        });
      }
      case `POST ${SCRIPT}/deployments`:
        this.backAt ??= this.now();
        this.deployed = (JSON.parse(body) as { versions: { version_id: string }[] }).versions.map(
          (v) => v.version_id,
        );
        return ok({ id: "deployment" });
      case `PUT ${SCRIPT}`:
        return this.upload(body);
      case `PUT ${SCRIPT}/secrets`:
        // As Cloudflare does it after a way back, until the next upload.
        return { success: false, errors: [{ code: 10215, message: "the latest version is not deployed" }] };
    }
    if (method === "GET" && bare!.startsWith(SCRIPT + "/versions/")) {
      const id = bare!.slice((SCRIPT + "/versions/").length);
      return ok({ id, resources: { bindings: this.bindings(id).map(hide) } });
    }
    const route = this.routes[`${method} ${path}`] ?? this.routes[`${method} ${bare}`];
    if (route !== undefined) return route;
    const sent = body.startsWith("{") ? (JSON.parse(body) as { domain?: string }) : {};
    return ok({ ...sent, id: "made", aud: `aud-${sent.domain ?? ""}` });
  }

  /** Answers a request, or `null` for a lost connection. */
  answer(host: string, method: string, path: string, headers: IncomingMessage["headers"], body: string) {
    const api = host === "api.cloudflare.com";
    this.calls.push({ method, path: api ? path.slice("/client/v4".length) : host + path, body });
    if (api) {
      const answer = this.api(method, path.slice("/client/v4".length), body);
      if (answer === LOST) return null;
      return { status: (answer as { httpStatus?: number }).httpStatus ?? 200, body: answer };
    }
    const version = this.live();
    if (host !== HOST) {
      const status = this.page(host, version, this.after());
      return status === 0 ? null : { status, body: {} };
    }
    const answer = version === OLD ? this.old(this.after()) : this.fresh(this.after());
    if (answer === null) return { status: 503, body: {} };
    const key = this.bindings(version).find(({ name }) => name === "KITSHN_CHECK_KEY")?.text;
    // An unknown address gives the page of the map.
    if (headers["x-kitshn-check-key"] !== (version === OTHER ? KEY : key))
      return { status: 200, body: "<html>" };
    if (path === "/deploy/passkeys") return { status: 200, body: ENROLLED };
    return { status: 200, body: { worker: version, kernel: version, ...works, ...answer } };
  }
}

const path = (program: string) =>
  spawnSync("sh", ["-c", "command -v " + program], { encoding: "utf8" }).stdout.trim();
const CURL = `#!/bin/sh
# The real curl, with each https address on the local port.
limit=none visit="" page="" last="" url=""
for arg do
  shift
  [ "$last" != --max-time ] || limit=$arg
  last=$arg
  case "$arg" in
  https://*)
    url=$arg
    arg="http://127.0.0.1:$PORT/\${arg#https://}" ;;
  "%{http_code} "*) visit=1 ;;
  */page[0-9]*) page=\${arg##*/page} ;;
  esac
  set -- "$@" "$arg"
done
echo "$limit $url" >>"$CLOCK.limits"
echo "$*" >>"$CLOCK.args"
[ -n "$visit" ] || exec ${path("curl")} -q "$@"
set -- "$@" -H "x-visit: $page $limit"
out=$(${path("curl")} -q "$@")
code=$?
case "$out" in
"${SILENT} "*) exit 0 ;;
"${HANGS} "*)
  # The server moved the clock on by all the time that this request had.
  out="000 \${out#* }" code=28 ;;
esac
printf '%s\\n' "$out"
exit "$code"
`;

interface Run {
  readonly env?: Record<string, string>;
  /** The oldest reader of its data that the bundle names. */
  readonly needs?: string | null;
  /** When somebody made the commit of the bundle. null: a bundle that does not say so. */
  readonly commitTime?: number | null;
  /** The bundle is the latest release, as for somebody who names none. */
  readonly latest?: boolean;
  /** The `gh` of this computer. Without one, nobody is signed in. */
  readonly gh?: string;
  /** Another `jq`, which gets the path of the real one. */
  readonly jq?: (real: string) => string;
  /** Runs it in a terminal, which joins both outputs. */
  readonly terminal?: boolean;
  /** Runs it with the shell functions of install.ps1, the entry for Windows. */
  readonly windows?: boolean;
}
const windowsEntry = readFileSync(join(import.meta.dirname, "../../public/install.ps1"), "utf8");
const windowsFunction = (name: string) =>
  new RegExp(`^${name}\\(\\) \\{\\n[^]*?\\n\\}$`, "m").exec(windowsEntry)![0];
/** `script` gives a command a terminal. Its options differ between macOS and Linux. */
const terminalOf = (command: string) =>
  process.platform === "darwin"
    ? ["script", "-q", "/dev/null", "sh", "-c", command]
    : ["script", "-qec", command, "/dev/null"];
async function update(
  cloud: Cloudflare,
  {
    env = {},
    needs = "19",
    commitTime = null,
    latest = false,
    jq,
    gh = "#!/bin/sh\nexit 1\n",
    terminal = false,
    windows = false,
  }: Run = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-update-"));
  const clock = join(dir, "clock");
  let end: number | null = null;
  cloud.now = () => end ?? Number(readFileSync(clock, "utf8"));
  /** A slow computer must not see a clock that goes back, or an empty file. */
  const forward = (to: number) => {
    if (to <= cloud.now()) return;
    writeFileSync(clock + ".next", String(to));
    renameSync(clock + ".next", clock);
  };
  /**
   * The installer visits 20 pages at once and then waits for all of them, so they start together, however slow this
   * computer is. A page that comes later than the first one of its group still started with it.
   */
  const groups = new Map<number, { readonly start: number; readonly pages: Set<number> }>();
  const hangs = (page: number, limit: number) => {
    const number = Math.floor((page - 1) / 20);
    let group = groups.get(number);
    // The same page again, or a group that is over: this is the next visit.
    if (!group || group.pages.has(page) || cloud.now() > group.start + 10)
      groups.set(number, (group = { start: cloud.now(), pages: new Set() }));
    group.pages.add(page);
    // 0 is no limit.
    forward(group.start + (limit > 0 ? limit : 1000));
  };
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("latin1");
    request.on("data", (part: string) => (body += part));
    request.on("end", () => {
      const asked = /^\/([^/]+)(\/.*)$/.exec(request.url!);
      // Another program on this computer that tries every port.
      if (!asked) return void response.writeHead(404).end();
      const [, host, rest] = asked;
      if (rest === "/Yarden-zamir/kitshn/releases/latest/download/kitshn-edge.tar.gz")
        return void response.end(readFileSync(join(dir, "bundle.tar.gz")));
      const answer = cloud.answer(host!, request.method!, rest!, request.headers, body);
      if (answer === null) return void request.socket.destroy();
      if (answer.status === HANGS) {
        const [page, limit] = String(request.headers["x-visit"]).split(" ").map(Number);
        hangs(page!, limit!);
      }
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    writeFileSync(clock, "1000000");
    const program = (name: string, text: string) => writeFileSync(join(dir, name), text, { mode: 0o755 });
    program(windows ? "curl.exe" : "curl", CURL);
    if (windows) {
      program("jq.exe", `#!/bin/sh\nexec ${path("jq")} "$@"\n`);
      program("start.sh", `${windowsFunction("curl")}\n${windowsFunction("jq")}\n. "$INSTALLER"\n`);
    }
    program("gh", gh);
    program("sleep", CLOCK_PROGRAMS.sleep);
    program("date", CLOCK_PROGRAMS.date);
    if (jq) program("jq", `#!/bin/sh\n${jq(path("jq"))}\n`);
    const bundle = join(dir, "bundle");
    mkdirSync(bundle);
    writeFileSync(join(bundle, "version"), "release-new\n");
    writeFileSync(
      join(bundle, "assets.json"),
      JSON.stringify({ "/a.png": { hash: ASSET, type: "image/png", size: 1 } }),
    );
    mkdirSync(join(bundle, "assets", "ab"), { recursive: true });
    writeFileSync(join(bundle, "assets", "ab", ASSET), "a");
    writeFileSync(join(bundle, "worker.js"), "export default {};//deploy/passkeys");
    if (needs !== null) writeFileSync(join(bundle, "needs-reader"), needs + "\n");
    if (commitTime !== null) writeFileSync(join(bundle, "commit-time"), commitTime + "\n");
    spawnSync("tar", ["-czf", join(dir, "bundle.tar.gz"), "-C", bundle, "."]);
    const [command, ...args] = windows
      ? ["bash", "start.sh"]
      : terminal
        ? terminalOf(`sh '${installer}'`)
        : ["sh", installer];
    const child = spawn(command!, args, {
      cwd: dir,
      env: {
        INSTALLER: installer,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        CLOCK: clock,
        PORT: String((server.address() as AddressInfo).port),
        TMPDIR: dir,
        CLOUDFLARE_API_TOKEN: TOKEN,
        KITSHN_HOST: HOST,
        KITSHN_OWNER_EMAILS: "owner@example.com",
        KITSHN_BUNDLE: latest ? "" : join(dir, "bundle.tar.gz"),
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
    for (const secret of [KEY, TOKEN, "x-kitshn-check-key", ...PAGES]) expect(all).not.toContain(secret);
    expect(all).not.toMatch(/jq: error|not found|unbound|syntax/);
    // Code, variables and secrets become one version. A write of one secret would make another one.
    const writes = cloud.calls.filter((call) => call.method !== "GET" && call.path.startsWith(SCRIPT));
    expect(writes.filter((call) => call.path.endsWith("/secrets"))).toEqual([]);
    // A request that hangs must not hold the run, least of all between the upload and the check.
    const limits = readFileSync(clock + ".limits", "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" "));
    for (const [limit, url] of limits) {
      expect(Number(limit), url).toBeGreaterThan(0);
      expect(Number(limit), url).toBeLessThanOrEqual(300);
    }
    const curls = readFileSync(clock + ".args", "utf8");
    return { status, out, err, limits, curls, waited: cloud.now() - 1000000 };
  } finally {
    end = cloud.now();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const cloudflare = (changes: Partial<Cloudflare> = {}) => Object.assign(new Cloudflare(), changes);
const checkKey = (cloud: Cloudflare) =>
  cloud.bindings().find(({ name }) => name === "KITSHN_CHECK_KEY")?.text;
const lastLine = (text: string) => text.trimEnd().split("\n").at(-1);
const BACK = "kitshn: went back to release-old: its code, variables and secrets.";
const UNKNOWN = "kitshn: it is not known which version of the Worker runs. This run changes nothing more.";
const STAYS = "kitshn: the new version stays. To choose another one, open https://dash.cloudflare.com/";

describe.concurrent("an update", { timeout: 60_000 }, () => {
  it("that works costs one line and no wait", async () => {
    const cloud = cloudflare();
    const { status, out, err, waited } = await update(cloud);
    expect(status, err).toBe(0);
    expect(waited).toBe(0);
    expect(out).toContain(
      "checked: the map works, machines that reported to it: 2, public pages that answer as before: 3\n",
    );
    expect(out).not.toMatch(/waiting|note: {4}this update/);
    expect(cloud.backs()).toEqual([]);
    expect(cloud.deployed).toEqual([uuid(1)]);
    // An object that stays active would keep the old code for longer than the check waits.
    expect(cloud.uploads()[0]!.body).toContain('"code_update_strategy":{"mode":"immediate"}');
    expect(cloud.uploads()[0]!.body).toContain('{"type":"version_metadata","name":"CF_VERSION_METADATA"}');
    // Each page once before and once after.
    for (const page of PAGES) expect(cloud.calls.filter((call) => call.path === page + "/")).toHaveLength(2);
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
          version === OLD ? 200 : ({ [PAGES[0]!]: 500, [PAGES[1]!]: 404 }[host] ?? 200),
      },
      "2 of 3 public pages no longer answer",
    ],
    [
      "that says its pages are gone",
      { page: (_host, version) => (version === OLD ? 200 : 410) },
      "3 of 3 public pages no longer answer",
    ],
    [
      "that drops the connection of a page",
      { page: (host, version) => (version !== OLD && host === PAGES[2] ? 0 : 302) },
      "1 of 3 public pages no longer answer",
    ],
    [
      "that no machine can reach",
      { fresh: () => ({ connected: 0, reached: 0 }) },
      "none of the 2 connected machines came back",
    ],
    ["that answers nothing", { fresh: () => null }, "it does not answer the check"],
    [
      "that answers only half of the check",
      { fresh: () => ({ reached: undefined as never }) },
      "it does not answer the check",
    ],
    ["that never appears", { lag: 1000 }, "another version answers"],
    ["whose old kernel stays", { fresh: () => ({ kernel: OLD }) }, "the map still runs in another version"],
    [
      "whose kernel is of a third version",
      { fresh: () => ({ kernel: OTHER }) },
      "the map still runs in another version",
    ],
  ])("%s goes back", async (_, changes, reason) => {
    const cloud = cloudflare(changes);
    const { status, err, waited, out } = await update(cloud);
    expect(err).toContain(`kitshn: the check of release-new failed: ${reason}.\n`);
    expect(lastLine(err)).toBe(`${BACK} It passes the same check.`);
    expect(out).not.toContain("Installed kitshn");
    expect(status).toBe(3);
    expect(cloud.deployed).toEqual([OLD]);
    expect(waited).toBeGreaterThanOrEqual(60);
    expect(waited).toBeLessThan(70);
    expect(cloud.backs().map((call) => [call.path, JSON.parse(call.body) as unknown])).toEqual([
      [
        `${SCRIPT}/deployments?force=true`,
        {
          strategy: "percentage",
          versions: [{ version_id: OLD, percentage: 100 }],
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
      page: (_host, version, after) => (version !== OLD && after < 45 ? 503 : 200),
    });
    const { status, err, waited } = await update(cloud);
    expect(status, err).toBe(0);
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(60);
    expect(cloud.backs()).toEqual([]);
  });

  it("does not pass because the old version still answers, however long the list of deployments lags", async () => {
    const cloud = cloudflare({ lag: 16, fresh: () => ({ map: false }), listed: () => [OLD] });
    const { status, err } = await update(cloud);
    expect(err).toContain("the check of release-new failed: the map does not load its data.");
    expect(status).toBe(3);
    // A good one passes under the same list.
    expect((await update(cloudflare({ lag: 16, listed: () => [OLD] }))).status).toBe(0);
  });

  it("goes back for a page that breaks only after the first look at the map failed", async () => {
    const cloud = cloudflare({
      fresh: (after) => (after < 10 ? { map: false, kernel: null, pages: [] } : {}),
      page: (_host, version) => (version === OLD ? 200 : 500),
    });
    expect((await update(cloud)).err).toContain("3 of 3 public pages no longer answer");
  });

  it("that restarts the only machine for its own update stays", async () => {
    const cloud = cloudflare({
      old: () => ({ connected: 1, reached: 1 }),
      fresh: () => ({ connected: 0, reached: 1 }),
    });
    const { status, out, err } = await update(cloud);
    expect(status, err).toBe(0);
    expect(out).toContain("machines that reported to it: 1,");
  });

  it("does not count a page that was broken before, that somebody closed, or that a bot check hides", async () => {
    const cloud = cloudflare({
      old: () => ({ pages: [...PAGES, "broken.example.com"] }),
      fresh: () => ({ pages: [PAGES[0]!, PAGES[1]!, "broken.example.com", "new.example.com"] }),
      page: (host, version) => {
        if (host === "broken.example.com" || host === "new.example.com") return 500;
        return version === OLD ? 200 : host === PAGES[0] ? 403 : host === PAGES[1] ? 429 : 404;
      },
    });
    const { status, err, waited } = await update(cloud);
    expect(status, err).toBe(0);
    expect(waited).toBe(0);
  });

  it("ends half a minute after its minute, also when 140 pages hang, and so does the check after the way back", async () => {
    const pages = Array.from({ length: 140 }, (_, index) => `page${index}.example.com`);
    const cloud = cloudflare({
      // The visits start late, so without a limit they would go on for more than a minute.
      fresh: (after) => (after < 54 ? null : { pages }),
      page: (_host, _version, after) => (after < 0 ? 200 : HANGS),
    });
    cloud.old = () => (cloud.backAt !== null && cloud.now() < cloud.backAt + 54 ? null : { pages });
    const { status, err } = await update(cloud);
    expect(err).toContain("140 of 140 public pages no longer answer");
    expect(lastLine(err)).toContain(
      "does not pass the check either: 140 of 140 public pages no longer answer.",
    );
    expect(status).toBe(3);
    expect(cloud.backAt! - cloud.uploadedAt!).toBeGreaterThanOrEqual(60);
    expect(cloud.backAt! - cloud.uploadedAt!).toBeLessThanOrEqual(90);
    expect(cloud.now() - cloud.backAt!).toBeLessThanOrEqual(90);
  });

  it("starts after a minute, also when 140 pages hang before it", async () => {
    const pages = Array.from({ length: 140 }, (_, n) => `page-${n}.example.com`);
    const cloud = cloudflare({ fresh: () => ({ pages }), page: () => HANGS });
    let asked: number | undefined;
    cloud.old = () => {
      asked ??= cloud.now();
      return { pages };
    };
    const { status, out } = await update(cloud);
    expect(out).toContain("public pages that answer as before: 0");
    expect(status).toBe(0);
    expect(cloud.uploadedAt! - asked!).toBeLessThanOrEqual(61);
  });

  it.each([
    ["fails", 'case "$*" in *"--slurpfile past"*) exit 2 ;; esac'],
    ["says nothing", 'case "$*" in *"--slurpfile past"*) exit 0 ;; esac'],
    ["stops half way", 'case "$*" in *"--slurpfile past"*) echo "done|"; exit 0 ;; esac'],
  ])("does not pass when the comparison %s", async (_, fault) => {
    const cloud = cloudflare();
    const { status, err } = await update(cloud, { jq: (real) => `${fault}\nexec ${real} "$@"` });
    expect(err).toContain("the check of release-new failed: the check could not finish.");
    expect(status).toBe(3);
    expect(cloud.deployed).toEqual([OLD]);
  });

  it("does not pass when the visit of a page leaves no line", async () => {
    const cloud = cloudflare({
      page: (host, _version, after) => (host === PAGES[0] && after >= 0 ? SILENT : 200),
    });
    const { status, err } = await update(cloud);
    expect(err).toContain("the check of release-new failed: the check could not finish.");
    expect(status).toBe(3);
  });

  it("stays when the problem was there before, and says that it is still there", async () => {
    const limit = () => ({ map: false, kernel: null, alarm: false, connected: 0, reached: 0, pages: [] });
    const cloud = cloudflare({ old: limit, fresh: limit });
    const { status, err } = await update(cloud);
    expect(err).toContain(
      "installed release-new, but as before this update, the map does not load its data.",
    );
    expect(cloud.backs()).toEqual([]);
    expect(cloud.live()).toBe(uuid(1));
    // The release must not give this version to others.
    expect(status).toBe(4);
    // The version that holds the fix.
    expect((await update(cloudflare({ old: limit }))).status).toBe(0);
  });

  it.each<[string, string, (cloud: Cloudflare) => void, Run]>([
    [
      "from a version that does not answer",
      "the version that runs does not answer the check",
      (cloud) => (cloud.old = () => null),
      {},
    ],
    [
      "to data that the old version cannot read",
      "the version that runs cannot read the data of the new one",
      () => {},
      { needs: "22" },
    ],
    ["with a first master key", "the master key changes", (cloud) => cloud.drop("KITSHN_STORES_KEY"), {}],
    [
      "with another master key",
      "the master key changes",
      () => {},
      { env: { KITSHN_SET_STORES_KEY: "1", KITSHN_STORES_KEY: "s".repeat(32) } },
    ],
    [
      "while two versions share the traffic",
      "Cloudflare does not name one version that runs",
      (cloud) => (cloud.deployed = [OLD, OTHER]),
      {},
    ],
  ])("%s says that it cannot go back", async (_, reason, prepare, run) => {
    const good = cloudflare();
    prepare(good);
    const { status, out, err } = await update(good, run);
    expect(status, err).toBe(0);
    const line = `note:    this update cannot go back by itself, because ${reason}.\n`;
    expect(out.indexOf(line)).toBeGreaterThan(0);
    expect(out.indexOf(line)).toBeLessThan(out.indexOf("uploaded the Worker"));

    const bad = cloudflare({ fresh: () => ({ files: false }) });
    prepare(bad);
    const failed = await update(bad, run);
    expect(failed.err).toContain("the check of release-new failed: the map does not find its own files.");
    expect(lastLine(failed.err)).toContain(
      "kitshn: the new version stays, because this update cannot go back. Install a version with a fix.",
    );
    expect(failed.status).toBe(4);
    expect(bad.backs()).toEqual([]);
  });

  it("asks again after an empty list of deployments, which jq 1.6 takes for a good one", async () => {
    let asked = 0;
    const cloud = cloudflare({
      fresh: () => ({ files: false }),
      intercept: (method, path) =>
        method === "GET" && path === SCRIPT + "/deployments" && asked++ === 0 ? "" : undefined,
    });
    const { status, err } = await update(cloud, {
      // `jq -e` of 1.6 ends with 0 when it reads nothing.
      jq: (real) =>
        `[ "$1" = -re ] || exec ${real} "$@"\ninput=$(cat)\n[ -n "$input" ] || exit 0\nprintf '%s' "$input" | ${real} "$@"`,
    });
    expect(lastLine(err)).toBe(`${BACK} It passes the same check.`);
    expect(status).toBe(3);
  });

  it("does not check a first installation, whose new address may need minutes", async () => {
    const cloud = cloudflare({ routes: freshRoutes, versions: new Map(), deployed: [] });
    const { status, out, err } = await update(cloud);
    expect(status, err).toBe(0);
    expect(out).toContain("this update cannot go back by itself, because this is the first installation.");
    // Only where its owner registers the first passkey, once.
    const asked = cloud.calls.filter((call) => call.path.startsWith(HOST));
    expect(asked).toMatchObject([{ method: "POST", path: HOST + "/deploy/passkeys" }]);
    expect(checkKey(cloud)).toMatch(/^.{43}=$/);
    // Its secrets are there from the first moment on.
    expect(Object.keys(cloud.secrets()).sort()).toEqual(["CLOUDFLARE_API_TOKEN", "KITSHN_STORES_KEY"]);
  });

  it("does not check an older release that does not know the check", async () => {
    const { status, out, err } = await update(cloudflare({ fresh: () => null }), { needs: null });
    expect(status, err).toBe(0);
    expect(out).toContain("because the version to install does not know the check.");
  });

  it("keeps the key of the check", async () => {
    const cloud = cloudflare();
    await update(cloud);
    expect(cloud.deployed).toEqual([uuid(1)]);
    expect(checkKey(cloud)).toBe(KEY);
  });

  it.each([
    [false, "curl -fsSL LAST/kitshn-install.sh | KITSHN_BUNDLE=LAST/kitshn-edge.tar.gz sh\n"],
    [
      true,
      "$env:KITSHN_BUNDLE='LAST/kitshn-edge.tar.gz'; & ([scriptblock]::Create([Net.WebClient]::new().DownloadString('LAST/kitshn-install.ps1').Replace('/edge/', '/edge-7cd5d3534c44/').Replace('https://kitshn.com/install.sh', 'LAST/kitshn-install.sh'))); $env:KITSHN_BUNDLE=$null\n",
    ],
  ])(
    "of a kitshn without that key names the two steps and changes nothing (Windows: %s)",
    async (windows, command) => {
      const cloud = cloudflare();
      cloud.drop("KITSHN_CHECK_KEY");
      const { status, err } = await update(cloud, { windows });
      expect(status).toBe(1);
      expect(err).toContain("this kitshn is from before 22 December 2026");
      const last = "https://github.com/Yarden-zamir/kitshn/releases/download/edge-7cd5d3534c44";
      expect(err).toContain(
        `  ${command.replaceAll("LAST", last)}2. Open the map once, then run this setup again.`,
      );
      expect(cloud.calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/query"))).toEqual(
        [],
      );
      expect(cloud.deployed).toEqual([OLD]);
    },
  );
});

describe.concurrent("a kitshn that has not changed over to the approvals of 3.0", { timeout: 60_000 }, () => {
  const refuses = { map: false, kernel: null, alarm: false, connected: 0, reached: 0, pages: [] };
  const [, name, build] = /OVER_NAME=(\S+) OVER_BUILD=(\S+)/.exec(readFileSync(installer, "utf8"))!;
  const way = `https://github.com/Yarden-zamir/kitshn/releases/download/${build}`;
  const steps = (
    command = `curl -fsSL ${way}/kitshn-install.sh | KITSHN_BUNDLE=${way}/kitshn-edge.tar.gz sh`,
  ) =>
    `Take three steps:
1. Install kitshn ${name}, with the same settings:
  ${command}
2. Open the map as an owner, and wait until it says "kitshn has changed over to the new approvals". That takes about five minutes.
   If it takes longer, resume kitshn if it is paused, then open Health and do what "New approvals" says there.
3. Run this setup again.`;
  const over = (changes: Partial<Cloudflare> = {}) =>
    cloudflare({ fresh: () => ({ ...refuses, refused: "not-changed-over" }), ...changes });

  it("goes on with the version before, at once, and names the way through 3.1", async () => {
    const cloud = over();
    const { status, err, waited } = await update(cloud);
    expect(status, err).toBe(3);
    expect(cloud.live()).toBe(OLD);
    expect(err).toContain("release-new does not start here");
    expect(err).toContain("It changed none of your data.");
    expect(err).toContain(`${BACK} It passes the same check.`);
    expect(err.trimEnd().endsWith(steps())).toBe(true);
    // Everybody waits for this, so no minute passes for nothing.
    expect(waited).toBeLessThan(15);
  });
  it("names the command for Windows there", async () => {
    const { err } = await update(over(), { windows: true });
    expect(err).toContain(`$env:KITSHN_BUNDLE='${way}/kitshn-edge.tar.gz'; & (`);
  });
  it("goes back also where another failure could not", async () => {
    const cloud = over({ old: (after) => (after < 0 ? null : {}) });
    const { status, out, err } = await update(cloud);
    expect(out).toContain("this update cannot go back by itself");
    expect([status, cloud.live()], err).toEqual([3, OLD]);
  });
  const fails = (method: string, path: string) =>
    method === "POST" && path === SCRIPT + "/subdomain"
      ? { httpStatus: 500, success: false, errors: [{ code: 1, message: "away" }] }
      : undefined;
  it.each([true, false])("goes back also where a later step fails: a check before it: %s", async (known) => {
    const cloud = over({ intercept: fails, old: (after) => (after < 0 && !known ? null : {}) });
    const { err } = await update(cloud);
    expect(cloud.live(), err).toBe(OLD);
  });
  it("where a later step fails and nothing else can go back, a version that starts stays", async () => {
    const cloud = cloudflare({ intercept: fails, old: (after) => (after < 0 ? null : {}) });
    const { status, err } = await update(cloud);
    expect([status, cloud.live(), cloud.backs()], err).toEqual([1, uuid(1), []]);
  });
  it("changes nothing where such a version runs already, and names the way", async () => {
    const cloud = over({ lag: -1 });
    cloud.versions.set(uuid(1), cloud.bindings(OLD));
    cloud.deployed = [uuid(1)];
    const { status, err } = await update(cloud);
    expect(status, err).toBe(1);
    expect(cloud.uploads()).toEqual([]);
    expect(err).toContain("does not start here");
    expect(err.trimEnd().endsWith(steps())).toBe(true);
  });
  it("says that nobody knows what runs where Cloudflare names no version to go back to", async () => {
    const cloud = over({ deployed: [OLD, OTHER] });
    const { status, err } = await update(cloud);
    expect(status, err).toBe(4);
    expect(cloud.backs()).toEqual([]);
    expect(err).toContain(UNKNOWN);
    expect(err).toContain("Take three steps:");
  });
  it("stops before the first change where the version that runs says so", async () => {
    const cloud = over({ old: () => ({ changedOver: false }) });
    const { status, err } = await update(cloud);
    expect(status, err).toBe(1);
    expect(err).toContain(
      "has not changed over to the approvals of 3.0 yet, and the new version needs that. Nothing changed.",
    );
    expect(err).toContain('wait until it says "kitshn has changed over to the new approvals"');
    expect(cloud.calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/query"))).toEqual(
      [],
    );
  });
  it.each([true, null, undefined])("goes on where that version says %s", async (changedOver) => {
    const { status, err } = await update(cloudflare({ old: () => ({ changedOver }) }));
    expect(status, err).toBe(0);
  });
});

describe.concurrent("the supported version over a build that runs", { timeout: 60_000 }, () => {
  const build = "0123456789ab";
  /** Our own kitshn runs each build at once. */
  const running = (at: number, answers?: Parameters<typeof cloudflare>[0]) => {
    const cloud = cloudflare(answers);
    cloud.drop("KITSHN_VERSION");
    cloud
      .bindings(OLD)
      .push(
        { type: "plain_text", name: "KITSHN_VERSION", text: build },
        { type: "plain_text", name: "KITSHN_COMMIT_TIME", text: String(at) },
      );
    return cloud;
  };
  const time = (cloud: Cloudflare) =>
    cloud.bindings().find(({ name }) => name === "KITSHN_COMMIT_TIME")?.text;

  it.each([
    [false, 100],
    [true, 100],
    // A release from before the time was there.
    [false, null],
  ])(
    "stops before its first change when that build is newer (Windows: %s, its time: %s)",
    async (windows, at) => {
      const cloud = running(200);
      const { status, err } = await update(cloud, { latest: true, commitTime: at, windows });
      expect(status, err).toBe(1);
      expect(err).toContain(
        `this kitshn runs ${build}, a newer build than the supported version release-new. Nothing changed.`,
      );
      const release = `https://github.com/Yarden-zamir/kitshn/releases/download/edge-${build}`;
      expect(err).toContain(
        windows
          ? `$env:KITSHN_BUNDLE='${release}/kitshn-edge.tar.gz'; & (`
          : `  curl -fsSL ${release}/kitshn-install.sh | KITSHN_BUNDLE=${release}/kitshn-edge.tar.gz sh\n`,
      );
      if (windows)
        expect(err).toContain(`.Replace('https://kitshn.com/install.sh', '${release}/kitshn-install.sh')`);
      expect(cloud.calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/query"))).toEqual(
        [],
      );
      expect(cloud.deployed).toEqual([OLD]);
    },
  );

  it.each([200, 300])("goes on when it is the same or the newer one: %s", async (commitTime) => {
    const cloud = running(200);
    const { status, err } = await update(cloud, { latest: true, commitTime });
    expect(status, err).toBe(0);
    expect(time(cloud)).toBe(String(commitTime));
  });

  it("installs an older build that somebody names, and goes back when that one cannot read the data", async () => {
    const good = running(200);
    expect((await update(good, { commitTime: 100 })).status).toBe(0);
    expect(time(good)).toBe("100");
    const cloud = running(200, { fresh: () => ({ map: false }) });
    const { status, err } = await update(cloud, { commitTime: 100 });
    expect(status).toBe(3);
    expect(err).toContain("the check of release-new failed: the map does not load its data.");
    expect(err).toContain(`went back to ${build}`);
    expect(cloud.deployed).toEqual([OLD]);
  });
});

describe.concurrent("the one write of an update", { timeout: 60_000 }, () => {
  // Which version the settings describe after a way back is not documented.
  it.each(["running", "last"] as const)(
    "holds the changed secrets, and the next one after a way back brings them again (settings of the %s version)",
    async (settingsOf) => {
      const cloud = cloudflare({ fresh: () => ({ files: false }), settingsOf });
      const before = cloud.secrets();
      const { status, out } = await update(cloud, {
        env: { KITSHN_SET_TOKEN: "1", KITSHN_V3_RECONCILE: "0" },
      });
      expect(status).toBe(3);
      expect(cloud.uploads()).toHaveLength(1);
      const changed = {
        CLOUDFLARE_API_TOKEN: TOKEN,
        KITSHN_V3_RECONCILE: "0",
        ACCESS_PASSKEY_AUD: expect.stringMatching(/^aud-/) as string,
      };
      expect(cloud.secrets(uuid(1))).toEqual({ ...before, ...changed });
      // The log names a secret only once it is there.
      expect(out.indexOf("as the Worker secret CLOUDFLARE_API_TOKEN")).toBeGreaterThan(
        out.indexOf("uploaded the Worker"),
      );
      expect(cloud.secrets()).toEqual(before);
      const named =
        /The next update brings these secrets of this run again, unless you set them then:\n +(.*)\n/;
      expect(named.exec(out)?.[1]?.split(", ").sort()).toEqual(Object.keys(changed).sort());

      cloud.fresh = () => ({});
      cloud.uploadedAt = null;
      const next = await update(cloud);
      expect(next.status, next.err).toBe(0);
      expect(cloud.secrets()).toEqual({ ...before, ...changed });
      expect(next.out).toContain("ok:      Worker secret CLOUDFLARE_API_TOKEN");
    },
  );

  it.each(["the settings miss", "the latest version misses"])(
    "does not happen when only %s the master key, so no second one",
    async (who) => {
      const cloud = cloudflare();
      const some = cloud.bindings(OLD).filter(({ name }) => name !== "KITSHN_STORES_KEY");
      const route = who === "the settings miss" ? "/settings" : `/versions/${OLD}`;
      cloud.intercept = (method, path) =>
        method === "GET" && path === SCRIPT + route
          ? ok({ id: OLD, bindings: some, resources: { bindings: some } })
          : undefined;
      const { status, err } = await update(cloud);
      expect(status).toBe(1);
      expect(err).toContain(
        "Only the settings or only the latest version of the Worker names the secret KITSHN_STORES_KEY",
      );
      expect(cloud.calls.filter((call) => /^(PUT|PATCH|DELETE)$/.test(call.method))).toEqual([]);
    },
  );

  const secret = (name?: string) => ({ type: "secret_text", ...(name === undefined ? {} : { name }) });
  it.each<[string, unknown, unknown]>([
    ["the list names no version", { items: [{ id: "" }] }, undefined],
    [
      "the details are those of another version",
      undefined,
      { id: OTHER, resources: { bindings: [secret("KITSHN_STORES_KEY")] } },
    ],
    [
      "a secret has no name",
      undefined,
      { id: OLD, resources: { bindings: [secret("KITSHN_STORES_KEY"), secret()] } },
    ],
    ["there is no list of secrets", undefined, { id: OLD, resources: { bindings: { a: secret() } } }],
  ])("does not happen when %s, for it could replace a secret", async (_, versions, details) => {
    const cloud = cloudflare();
    cloud.intercept = (method, path) => {
      if (method !== "GET") return;
      if (path === `${SCRIPT}/versions` && versions !== undefined) return ok(versions);
      if (path.startsWith(`${SCRIPT}/versions/`)) return details === undefined ? undefined : ok(details);
      return;
    };
    const { status, err } = await update(cloud, { env: { KITSHN_BACKUP_KEY_NOW: "1" } });
    expect(status).toBe(1);
    expect(err).toMatch(/cannot read (which version|the secrets)/);
    expect(cloud.calls.filter((call) => /^(PUT|PATCH|DELETE)$/.test(call.method))).toEqual([]);
  });

  const upload = (method: string, path: string) => method === "PUT" && path.split("?")[0] === SCRIPT;
  /** The upload gets this answer. With `made` it took effect all the same. */
  const answers = (answer: unknown, made: boolean, changes: Partial<Cloudflare> = {}) =>
    cloudflare({
      intercept: (method, path, cloud) => {
        if (!upload(method, path)) return;
        if (made) {
          cloud.versions.set(uuid(1), cloud.bindings(OLD));
          cloud.deployed = [uuid(1)];
        }
        cloud.uploadedAt = cloud.now();
        return answer;
      },
      ...changes,
    });
  const gateway = { httpStatus: 502, success: false, errors: [{ code: 10013, message: "unknown error" }] };

  it("without an answer changed nothing when the old version still serves after a minute", async () => {
    for (const answer of [LOST, gateway]) {
      const cloud = answers(answer, false);
      const { status, err, waited } = await update(cloud);
      expect(lastLine(err)).toBe(
        "kitshn: release-old still runs, so the upload changed nothing. Run setup again.",
      );
      expect(status).toBe(1);
      expect(waited).toBeGreaterThanOrEqual(60);
      expect(cloud.backs()).toEqual([]);
    }
  });

  const stale = { listed: () => [OLD] };
  it.each<[string, Cloudflare]>([
    ["the new version serves", answers(LOST, true)],
    ["the new version serves after a server error", answers(gateway, true)],
    ["the new version answers under a list that lags", answers(LOST, true, stale)],
    ["the new version answers only after 25 seconds", answers(LOST, true, { ...stale, lag: 25 })],
    ["the same happens after a server error", answers(gateway, true, { ...stale, lag: 25 })],
    ["nothing answers", answers(LOST, true, { ...stale, fresh: () => null })],
    ["the old version stops to answer", answers(LOST, true, { ...stale, lag: 40, fresh: () => null })],
    [
      "the list names the new version late",
      ((late) => Object.assign(late, { listed: () => (late.after() < 8 ? [OLD] : late.deployed) }))(
        answers(LOST, true, { lag: 100 }),
      ),
    ],
    [
      "there is no list",
      ((cloud) => {
        const answer = cloud.intercept;
        return Object.assign(cloud, {
          intercept: (method: string, path: string) =>
            path === SCRIPT + "/deployments" && cloud.uploadedAt !== null
              ? LOST
              : answer(method, path, cloud),
        });
      })(answers(LOST, false)),
    ],
  ])("without an answer is not known when %s", async (_, cloud) => {
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toContain(UNKNOWN);
    // The release must not try again over a version that nobody checked.
    expect(status).toBe(4);
    const after = cloud.calls.slice(cloud.calls.findIndex((call) => upload(call.method, call.path)) + 1);
    expect(after.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("shows a new backup key only after it is there", async () => {
    const run = { terminal: true, env: { KITSHN_BACKUP_KEY_NOW: "1", KITSHN_V3_BACKUP: "1" } };
    const shown = /shows it only now:\r?\n +(\S{43}=)\r?\n/;
    const anyKey = /^\s*\S{43}=\s*$/gm;
    const cloud = cloudflare();
    const good = await update(cloud, run);
    expect(good.status, good.out).toBe(0);
    expect(shown.exec(good.out)?.[1]).toBe(cloud.secrets()["KITSHN_BACKUP_KEY"]);
    expect(good.out.search(shown)).toBeGreaterThan(good.out.indexOf("uploaded the Worker"));
    expect(good.out.match(anyKey)).toHaveLength(1);

    const bad = cloudflare({ fresh: () => ({ files: false }) });
    const back = await update(bad, run);
    const key = shown.exec(back.out)?.[1];
    expect(key).toBeDefined();
    expect(back.out).toContain("Keep the backup key above, because the next update brings it again.");
    // The same command again keeps that key and shows no other one.
    bad.fresh = () => ({});
    bad.uploadedAt = null;
    const again = await update(bad, run);
    expect(again.status, again.out).toBe(0);
    expect(again.out).not.toMatch(anyKey);
    expect(bad.secrets()["KITSHN_BACKUP_KEY"]).toBe(key);

    const lost = await update(answers(LOST, true), run);
    expect(lost.out).not.toMatch(anyKey);
    expect(lost.out).toContain("if the new version runs, nobody saw its backup key.");
  });

  it("that Cloudflare refuses ends at once", async () => {
    const refusal = {
      httpStatus: 400,
      success: false,
      errors: [{ code: 10021, message: "no such binding" }],
    };
    const { status, err, waited } = await update(answers(refusal, false));
    expect(lastLine(err)).toBe("kitshn: the Worker upload failed (400): 10021: no such binding");
    expect([status, waited]).toEqual([1, 0]);
  });

  it.each<[string, Partial<Cloudflare>]>([
    ["the list names the new version", {}],
    ["the list names the old version", stale],
    ["the list names the old version and nothing answers", { ...stale, fresh: () => null }],
  ])("whose answer has no id never goes back, also when %s", async (_, changes) => {
    const cloud = answers(ok({ id: "kitshn" }), true, changes);
    const { status, err } = await update(cloud);
    expect(err).toContain("the check of release-new failed: the answer to its upload names no version.");
    expect(lastLine(err)).toContain(UNKNOWN);
    expect(status).toBe(4);
    expect(cloud.backs()).toEqual([]);
  });

  it("has a limit for each request, and a longer one for what moves a file", async () => {
    const cloud = cloudflare();
    const session = { jwt: "upload-jwt", buckets: [[ASSET]] };
    cloud.routes[`POST ${SCRIPT}/assets-upload-session`] = ok(session);
    const { status, limits } = await update(cloud);
    expect(status).toBe(0);
    const of = (part: string) => limits.filter(([, url]) => url!.includes(part)).map(([limit]) => limit);
    expect(of("/workers/assets/upload?")).toEqual(["300"]);
    expect(of("?excludeScript=true")).toEqual(["300"]);
    expect(of("/access/organizations").at(0)).toBe("60");

    const bundle = await update(cloudflare(), {
      env: { KITSHN_BUNDLE: "https://bundle.example.com/kitshn" },
    });
    expect(bundle.limits.at(-1)).toEqual(["300", "https://bundle.example.com/kitshn"]);
  });

  /** A `gh` that knows a login, or a signature, or neither. */
  const gh = (login: boolean, signed: boolean) => `#!/bin/sh
case "$*" in
"auth token --hostname github.com") ${login} ;;
"attestation verify --help") ;;
"attestation verify "*" -R Yarden-zamir/kitshn --cert-identity https://github.com/Yarden-zamir/kitshn/.github/workflows/edge.yml@refs/heads/main") ${signed} ;;
*) exit 9 ;;
esac
`;
  it.each([
    ["confirmed", [true, true], false, "ok:      GitHub confirms that the release workflow"],
    ["not confirmed", [true, false], false, null],
    [
      "not confirmed, of a release that somebody names",
      [true, false],
      true,
      "not confirmed: GitHub knows no",
    ],
    ["without a login", [false, false], false, "not checked: who made this bundle."],
  ] as const)("asks GitHub who made the bundle: %s", async (_, [login, signed], named, says) => {
    const cloud = cloudflare();
    const { status, out, err } = await update(cloud, {
      env: { KITSHN_BUNDLE: named ? "https://bundle.example.com/kitshn" : "" },
      gh: gh(login, signed),
    });
    if (says !== null) return expect(out).toContain(says);
    expect(status).toBe(1);
    expect(err).toContain("so nothing changed");
    expect(cloud.calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/query"))).toEqual(
      [],
    );
  });
});

describe.concurrent("the way back", { timeout: 60_000 }, () => {
  const broken = { fresh: () => ({ files: false }) };
  const isBack = (method: string, path: string) =>
    method === "POST" && path.startsWith(SCRIPT + "/deployments");

  it("says when the old version does not pass either", async () => {
    const cloud = cloudflare({
      ...broken,
      old: (after) => (after < 0 ? {} : { map: false, kernel: null, pages: [] }),
    });
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toMatch(
      /went back to release-old.* It does not pass the check either: the map does not load its data\. Look at the logs/,
    );
    expect(status).toBe(3);
  });

  it("gives the old version a minute of its own", async () => {
    const cloud = cloudflare(broken);
    cloud.old = () => (cloud.backAt !== null && cloud.now() < cloud.backAt + 40 ? { map: false } : {});
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toBe(`${BACK} It passes the same check.`);
    expect(status).toBe(3);
  });

  it("names a problem that was there before and still is", async () => {
    const cloud = cloudflare({ old: () => ({ files: false }), fresh: () => ({ files: false, map: false }) });
    const { status, err } = await update(cloud);
    expect(err).toContain("the check of release-new failed: the map does not load its data.");
    expect(lastLine(err)).toBe(
      `${BACK} It passes the same check. As before this update, the map does not find its own files.`,
    );
    expect(status).toBe(3);
  });

  it.each(["good", "broken"])("never replaces a %s version that somebody else deployed", async (kind) => {
    const cloud = cloudflare({
      ...(kind === "broken" && broken),
      intercept: (method, path, c) => {
        if (method === "GET" && path.includes("/workers/domains") && c.uploadedAt !== null)
          c.deployed = [OTHER];
      },
    });
    const { status, err } = await update(cloud);
    expect(err).toContain("the check of release-new failed: another version answers.");
    expect(err).toContain("this run cannot tell that its own version runs, so it replaces nothing.");
    expect(lastLine(err)).toContain(UNKNOWN);
    expect(status).toBe(4);
    expect(cloud.backs()).toEqual([]);
    expect(cloud.deployed).toEqual([OTHER]);
  });

  const taken = (method: string, path: string, c: Cloudflare) => {
    if (method === "POST" && path === SCRIPT + "/subdomain") c.deployed = [OTHER];
  };
  const listed = (...ids: string[]) => {
    const cloud = cloudflare();
    return Object.assign(cloud, { listed: () => (cloud.after() < 0 ? [OLD] : ids) });
  };
  it.each<[string, Cloudflare]>([
    ["answers while the list names the old one", Object.assign(listed(OLD), { intercept: taken })],
    ["answers while the list names the new one", Object.assign(listed(uuid(1)), { intercept: taken })],
    ["is in the list while the new one answers well", listed(OTHER)],
    ["shares the requests with the new one", listed(uuid(1), OTHER)],
    ["is in the list while the new one fails", Object.assign(listed(OTHER), broken)],
    [
      "replaces the old one after the way back",
      cloudflare({
        ...broken,
        intercept: (method, path, c) => {
          if (!isBack(method, path)) return;
          c.deployed = [OTHER];
          return ok({ id: "deployment" });
        },
      }),
    ],
  ])("is not known when another version %s", async (_, cloud) => {
    const { status, out, err } = await update(cloud);
    expect(lastLine(err)).toContain(UNKNOWN);
    expect(out).not.toContain("Installed kitshn");
    expect(status).toBe(4);
    expect(cloud.deployed).not.toEqual([OLD]);
  });

  it("replaces nothing when Cloudflare does not say what runs", async () => {
    const cloud = cloudflare({ ...broken });
    cloud.intercept = (method, path) =>
      method === "GET" && path === SCRIPT + "/deployments" && cloud.uploadedAt !== null ? LOST : undefined;
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toContain(UNKNOWN);
    expect(status).toBe(4);
    expect(cloud.backs()).toEqual([]);
  });

  it("believes the answer to its write, although the list still names the new version", async () => {
    const cloud = cloudflare(broken);
    cloud.listed = () => (cloud.uploadedAt === null ? [OLD] : [uuid(1)]);
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toBe(`${BACK} It passes the same check.`);
    expect(status).toBe(3);
  });

  it("believes the answer to its write, although nothing answers the check", async () => {
    const cloud = cloudflare({ fresh: () => null, old: (after) => (after < 0 ? {} : null) });
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toContain(
      `${BACK} It does not pass the check either: it does not answer the check.`,
    );
    expect(status).toBe(3);
  });

  it.each<[string, Partial<Cloudflare>]>([
    ["the new version", broken],
    ["nothing", { fresh: () => null }],
    ["the old version", { lag: 1000 }],
  ])("says that the new version stays when Cloudflare refuses, although %s answers", async (_, changes) => {
    const cloud = cloudflare({
      ...changes,
      intercept: (method, path) =>
        isBack(method, path)
          ? { httpStatus: 400, success: false, errors: [{ code: 10220, message: "secret changed" }] }
          : undefined,
    });
    const { status, err } = await update(cloud);
    expect(err).toContain("Cloudflare refused the way back: 10220: secret changed");
    expect(lastLine(err)).toContain(STAYS);
    expect(status).toBe(4);
    expect(cloud.deployed).toEqual([uuid(1)]);
  });

  /** The answer to the way back is lost. With `made` it took effect all the same. */
  const loses = (made: boolean, changes: Partial<Cloudflare>) =>
    cloudflare({
      ...changes,
      intercept: (method, path, c) => {
        if (!isBack(method, path)) return;
        c.backAt = c.now();
        if (made) c.deployed = [OLD];
        return LOST;
      },
    });

  it("believes a lost answer when the old version answers and the list names it", async () => {
    const cloud = loses(true, broken);
    cloud.listed = () =>
      cloud.backAt !== null && cloud.now() < cloud.backAt + 20 ? [uuid(1)] : cloud.deployed;
    const { status, err } = await update(cloud);
    expect(lastLine(err)).toBe(`${BACK} It passes the same check.`);
    expect(status).toBe(3);
  });

  it.each<[string, string, Cloudflare]>([
    ["stays when the new version answers", STAYS, loses(false, broken)],
    ["is not known when nothing answers", UNKNOWN, loses(false, { fresh: () => null })],
    [
      "is not known when another version takes over before the list names the old one",
      UNKNOWN,
      ((cloud) => {
        const late = (seconds: number) => cloud.backAt !== null && cloud.now() >= cloud.backAt + seconds;
        const live = () => (late(5) ? OTHER : cloud.deployed[0]!);
        return Object.assign(cloud, {
          live,
          listed: () => (late(20) ? [OLD] : cloud.after() < 0 ? [OLD] : [uuid(1)]),
        });
      })(loses(true, broken)),
    ],
    [
      "is not known when the old version answered once and then nothing does",
      UNKNOWN,
      ((cloud) =>
        Object.assign(cloud, {
          live: () => (cloud.backAt !== null && cloud.now() === cloud.backAt ? OLD : cloud.deployed[0]!),
          listed: () => [OLD],
        }))(loses(false, { fresh: () => null, old: (after) => (after < 0 ? {} : { files: false }) })),
    ],
    [
      "is not known when only the edge still has the old version",
      UNKNOWN,
      ((cloud) => Object.assign(cloud, { listed: () => (cloud.after() < 0 ? [OLD] : [uuid(1)]) }))(
        loses(false, { lag: 1000 }),
      ),
    ],
  ])("after a lost answer %s", async (_, line, cloud) => {
    const { status, err } = await update(cloud);
    expect(err).toContain("Cloudflare did not confirm the way back.");
    expect(lastLine(err)).toContain(line);
    expect(status).toBe(4);
  });

  it("works on Windows too, where no secret may be in the arguments of a program", async () => {
    const cloud = cloudflare({ ...broken });
    const { status, err, curls } = await update(cloud, { windows: true });
    expect(lastLine(err)).toBe(`${BACK} It passes the same check.`);
    expect(status).toBe(3);
    expect(cloud.backs()).toHaveLength(1);
    expect(curls).toContain("/deployments?force=true");
    for (const secret of [TOKEN, KEY]) expect(curls).not.toContain(secret);
  });

  it("lists what is not part of a version", async () => {
    const cloud = cloudflare(broken);
    const hosts = [HOST, "pages.example.com"].map((hostname) => ({ hostname, service: "kitshn" }));
    cloud.routes["GET /accounts/acc/workers/domains"] = ok(hosts);
    const { out } = await update(cloud, { env: { KITSHN_SET_TOKEN: "1" } });
    const list = out.slice(out.indexOf("These changes of this run are not part of a version, so they stay:"));
    expect(list).toContain("\n  files.example.com now serves the Worker\n");
    expect(list).not.toMatch(/uploaded the Worker|Worker secret/);
  });

  describe.each([
    ["POST", SCRIPT + "/subdomain"],
    ["GET", "/accounts/acc/workers/domains"],
  ])("after a run that stops at %s %s", (method, path) => {
    const stops = (m: string, p: string) =>
      m === method && p.split("?")[0] === path
        ? { success: false, errors: [{ code: 1, message: "down" }] }
        : undefined;

    it("brings the old version, and a second run repairs it", async () => {
      const cloud = cloudflare({ intercept: stops });
      const { status, err } = await update(cloud);
      expect(err).toContain("kitshn: this run stopped before its end.");
      expect(cloud.deployed).toEqual([OLD]);
      // Not the status of a failed check: the release may try once more.
      expect(status).toBe(1);
      cloud.intercept = () => undefined;
      cloud.uploadedAt = null;
      expect((await update(cloud)).status).toBe(0);
      expect(cloud.live()).toBe(uuid(2));
    });

    it("does not replace what somebody else deployed", async () => {
      const cloud = cloudflare({
        intercept: (m, p, c) => {
          const answer = stops(m, p);
          if (answer) c.deployed = [OTHER];
          return answer;
        },
      });
      const { status, err } = await update(cloud);
      expect(lastLine(err)).toContain(UNKNOWN);
      expect(status).toBe(4);
      expect(cloud.backs()).toEqual([]);
    });
  });
});
