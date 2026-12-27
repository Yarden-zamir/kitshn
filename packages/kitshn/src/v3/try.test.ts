import { UsageError } from "../cli-error.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { App, Apps } from "./recipe.ts";
import { createServer, type Server } from "node:http";
import { freePort } from "../try.ts";
import { localEnv, tryApp, type Proc, type TryDeps, type TryOptions } from "./try.ts";

let dir: string;
let out: string[];
let err: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-v3-try-"));
  out = [];
  err = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function files(entries: Record<string, string>) {
  for (const [path, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

interface Started {
  readonly argv: readonly string[];
  readonly shell: boolean;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signals: string[];
  /** Ends the program as if it exited by itself. */
  readonly exit: () => void;
}

/**
 * A fake machine. A one-shot step exits 0 at once, or 1 when `fails` says so. esbuild writes a bundle that exports
 * `exports`. A long-running program (`logs --follow`, `wrangler dev`) runs until a signal; a stubborn one ignores SIGTERM.
 * `onOut` sees each result line, so a test can press Ctrl-C at a moment.
 */
function fakeDeps(
  options: {
    stubborn?: boolean;
    status?: number;
    fails?: (argv: readonly string[]) => boolean;
    exports?: readonly string[];
  } = {},
) {
  const started: Started[] = [];
  let handler: (() => void) | null = null;
  const deps: TryDeps = {
    start(argv, { env, cwd, shell = false }) {
      const signals: string[] = [];
      const { promise, resolve } = Promise.withResolvers<number | null>();
      started.push({ argv, shell, cwd, env, signals, exit: () => resolve(1) });
      const flag = (name: string) =>
        argv.find((word) => word.startsWith(`--${name}=`))?.slice(name.length + 3);
      const outfile = flag("outfile");
      if (outfile !== undefined) {
        writeFileSync(outfile, "export default {}");
        const exports = ["default", ...(options.exports ?? [])];
        writeFileSync(flag("metafile")!, JSON.stringify({ outputs: { [outfile]: { exports } } }));
      }
      const long = argv.includes("--follow") || argv.includes("dev");
      if (!long) resolve(options.fails?.(argv) ? 1 : 0);
      const proc: Proc = {
        exited: promise,
        signal(name) {
          signals.push(name);
          if (name === "SIGTERM" && options.stubborn) handler?.();
          else resolve(null);
        },
      };
      return proc;
    },
    fetch: async () =>
      new Response("hi", { status: options.status ?? 200, headers: { "content-type": "text/html" } }),
    onSignal(next) {
      handler = next;
      return () => {
        handler = null;
      };
    },
    freePort: async () => 4321,
  };
  return { deps, started, ctrlC: () => handler?.(), listening: () => handler !== null };
}

const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
const options = (rest: Partial<TryOptions> = {}): TryOptions => ({
  dir,
  app: null,
  port: null,
  env: [],
  check: true,
  build: true,
  ...rest,
});

const web: Apps = {
  web: {
    compose: { file: "compose.yaml", hostname: "web.example.com" },
    env: { DB: { kind: "secret" } },
  },
};

describe("kitshn try: which app runs how", () => {
  it("runs a Compose app with a door to its socket and takes it all down after the check", async () => {
    files({ "compose.yaml": "services: {}\n", ".env.local": "DB=local\nOTHER=x\n" });
    const fake = fakeDeps();
    expect(await tryApp(web, options(), io, fake.deps)).toBe(true);
    const up = fake.started.find((proc) => proc.argv.includes("up"))!;
    expect(up.env["DB"]).toBe("local");
    expect(up.env["OTHER"]).toBeUndefined();
    expect(up.env["KITSHN_SOCKET_DIR"]).toMatch(/kitshn-try-.*\/s$/);
    const door = fake.started.find((proc) => proc.argv[1] === "run")!;
    expect(door.argv).toContain("127.0.0.1:4321:8080");
    expect(door.argv).toContain("UNIX-CONNECT:/sockets/default.sock");
    // The steps in order; the cleanup runs in reverse: stop the log follower, remove the door, then `down`.
    expect(
      fake.started.map((proc) =>
        proc.argv.find((word) => ["info", "up", "run", "logs", "rm", "down"].includes(word)),
      ),
    ).toEqual(["info", "up", "run", "logs", "rm", "down"]);
    expect(fake.started.find((proc) => proc.argv.includes("--follow"))!.signals).toEqual(["SIGTERM"]);
    expect(existsSync(up.env["KITSHN_SOCKET_DIR"]!)).toBe(false);
    expect(fake.listening()).toBe(false);
    expect(out).toEqual(["kitshn: route check: 200 text/html"]);
  });

  it("rejects --no-build before starting Compose or reading environment files", async () => {
    const fake = fakeDeps();
    await expect(tryApp(web, options({ build: false }), io, fake.deps)).rejects.toThrow(UsageError);
    expect(fake.started).toEqual([]);
  });

  it("checks the recipe port of a Compose app and starts no door", async () => {
    files({ "compose.yaml": "services: {}\n" });
    const fake = fakeDeps();
    const apps: Apps = { api: { compose: { file: "compose.yaml", hostname: "a.example.com", port: 8080 } } };
    expect(await tryApp(apps, options(), io, fake.deps)).toBe(true);
    expect(fake.started.some((proc) => proc.argv[1] === "run")).toBe(false);
    await expect(tryApp(apps, options({ port: 9000 }), io, fake.deps)).rejects.toThrow("leave out --port");
  });

  it("serves a site folder and runs a cf-app module in wrangler dev", async () => {
    files({ "dist/index.html": "<h1>hi</h1>", "worker.js": "export default {}" });
    const configs: unknown[] = [];
    for (const app of [
      { site: { output: "dist" } },
      { "cf-app": { main: "worker.js", compatibilityDate: "2026-11-01" } },
    ] satisfies App[]) {
      const fake = fakeDeps();
      const start = fake.deps.start;
      const deps: TryDeps = {
        ...fake.deps,
        start(argv, opts) {
          const config = argv[argv.indexOf("--config") + 1]!;
          configs.push(JSON.parse(readFileSync(config, "utf8")));
          return start(argv, opts);
        },
      };
      expect(await tryApp({ app }, options(), io, deps)).toBe(true);
      expect(fake.started[0]!.argv).toEqual(expect.arrayContaining(["dev", "--port", "4321", "--local"]));
    }
    expect(configs).toEqual([
      expect.objectContaining({ assets: { directory: join(dir, "dist") } }),
      expect.objectContaining({
        main: join(dir, "worker.js"),
        no_bundle: true,
        compatibility_date: "2026-11-01",
      }),
    ]);
  });

  /** Runs `app` with the wrangler config and `.dev.vars` that try writes, which go with the temporary folder. */
  async function wranglerOf(app: App, rest: Partial<TryOptions> = {}, fake = fakeDeps()) {
    let config: Record<string, unknown> = {};
    let vars: string | null = null;
    const deps: TryDeps = {
      ...fake.deps,
      start(argv, opts) {
        if (argv.includes("dev")) {
          const file = argv[argv.indexOf("--config") + 1]!;
          config = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
          const devVars = join(dirname(file), ".dev.vars");
          vars = existsSync(devVars) ? readFileSync(devVars, "utf8") : null;
        }
        return fake.deps.start(argv, opts);
      },
    };
    const ok = await tryApp({ app }, options(rest), io, deps);
    return { ok, config, vars, started: fake.started };
  }

  it("fails a missing custom navigation shell before starting Wrangler", async () => {
    files({ "dist/index.html": "home" });
    const fake = fakeDeps();
    await expect(
      wranglerOf({ site: { output: "dist", spa: { fallback: "shell.html" } } }, {}, fake),
    ).rejects.toThrow("Missing navigation fallback shell.html");
    expect(fake.started).toHaveLength(0);
  });

  it("runs the build of a site before it serves the folder, unless --no-build", async () => {
    files({ "dist/index.html": "x" });
    const app: App = { site: { output: "dist", build: "npm run build" } };
    const built = await wranglerOf(app);
    expect(built.ok).toBe(true);
    expect(built.started.map((proc) => proc.argv.slice(0, 3))).toEqual([
      ["npm run build"],
      ["npx", "--yes", "--registry=https://registry.npmjs.org"],
    ]);
    // The shell of the system reads the line of the recipe, and no other command.
    expect(built.started.map((proc) => proc.shell)).toEqual([true, false]);
    expect(built.started[0]!.cwd).toBe(dir);
    expect(err).toContain("kitshn: building with: npm run build");
    const skipped = await wranglerOf(app, { build: false });
    expect(skipped.started.some((proc) => proc.shell)).toBe(false);
  });

  it("stops at a build that fails and starts no wrangler", async () => {
    const fake = fakeDeps({ fails: (argv) => argv[0] === "exit 1" });
    const app: App = { site: { output: "dist", build: "exit 1" } };
    await expect(wranglerOf(app, {}, fake)).rejects.toThrow("the build failed with exit code 1.");
    expect(fake.started).toHaveLength(1);
  });

  it("bundles a TypeScript Worker with the esbuild of deploy and gives it its bindings and env", async () => {
    files({
      "src/worker.ts": "export default {}",
      "public/index.html": "x",
      ".env.local": "TOKEN=it's secret\nMODE=dev\n",
    });
    const app: App = {
      "cf-app": {
        main: "src/worker.ts",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        build: "make",
        assets: { folder: "public", runWorkerFirst: ["/api/*"] },
        kv: ["CACHE"],
        durableObjects: { ROOMS: "Room", LOBBY: "Room" },
      },
      env: { TOKEN: { kind: "secret" }, MODE: { kind: "value", type: "oneOf", values: ["dev", "prod"] } },
    };
    const run = await wranglerOf(app, {}, fakeDeps({ exports: ["Room"] }));
    expect(run.ok).toBe(true);
    expect(run.started.map((proc) => proc.shell || proc.argv[3])).toEqual([
      true,
      "esbuild@0.28.2",
      "wrangler@4.158.0",
    ]);
    const esbuild = run.started[1]!;
    expect(esbuild.argv).toContain(join(dir, "src/worker.ts"));
    expect(run.config).toEqual({
      name: "kitshn-try",
      main: join(esbuild.cwd, "worker.js"),
      no_bundle: true,
      compatibility_date: "2026-11-01",
      compatibility_flags: ["nodejs_compat"],
      assets: {
        directory: join(dir, "public"),
        binding: "ASSETS",
        html_handling: "auto-trailing-slash",
        run_worker_first: ["/api/*"],
      },
      kv_namespaces: [{ binding: "CACHE", id: "CACHE" }],
      durable_objects: {
        bindings: [
          { name: "ROOMS", class_name: "Room" },
          { name: "LOBBY", class_name: "Room" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Room"] }],
    });
    // Every env value goes in .dev.vars, which wrangler does not print; a value with ' takes backticks.
    expect(run.vars).toBe("TOKEN=`it's secret`\nMODE='dev'\n");
  });

  it("fails before wrangler when the bundle lacks a Durable Object class", async () => {
    files({ "worker.ts": "export default {}" });
    const app: App = {
      "cf-app": { main: "worker.ts", compatibilityDate: "2026-11-01", durableObjects: { ROOMS: "Room" } },
    };
    const fake = fakeDeps();
    await expect(wranglerOf(app, {}, fake)).rejects.toThrow("worker.ts exports no class Room");
    expect(fake.started.some((proc) => proc.argv.includes("dev"))).toBe(false);
  });

  it("refuses apps that it cannot run, and fails on a 5xx", async () => {
    const fake = fakeDeps();
    const mc: Apps = { mc: { ports: { hostname: "mc.example.com", port: 25565, protocol: "tcp" } } };
    await expect(tryApp(mc, options(), io, fake.deps)).rejects.toThrow("mc is a ports app");
    files({ "dist/index.html": "x" });
    const broken = fakeDeps({ status: 502 });
    expect(await tryApp({ app: { site: { output: "dist" } } }, options(), io, broken.deps)).toBe(false);
  });
});

describe("kitshn try: local env values", () => {
  const typed: App = {
    compose: { file: "c.yaml", hostname: "w.example.com" },
    env: {
      DB: { kind: "secret", minLength: 4 },
      LOG: { kind: "value", type: "oneOf", values: ["debug", "info"], default: "info" },
      MAX: { kind: "value", type: "int", min: 1, max: 9 },
      STRIPE: { kind: "secret", optional: true },
      BUILT: { kind: "literal", value: "now" },
    },
  };
  const bags: App = { compose: { file: "c.yaml", hostname: "w.example.com" }, stores: ["flags"] };

  it("takes .env.local, then each --env, applies defaults and keeps only the env keys", () => {
    expect(localEnv("web", typed, "DB=file1\nMAX=3\nX=1", ["DB=flag"])).toEqual({
      DB: "flag",
      LOG: "info",
      MAX: "3",
      BUILT: "now",
    });
    expect(localEnv("web", bags, "DB=file\nX=1", [])).toEqual({ DB: "file", X: "1" });
  });

  it("names every missing or wrong key before anything starts", () => {
    expect(() => localEnv("web", typed, "DB=ab\nLOG=trace", [])).toThrow(
      "the env of web is not ready: DB needs at least 4 characters, has 2; LOG is not one of debug, info; MAX is missing",
    );
    expect(() => localEnv("web", bags, null, ["DB"])).toThrow("KEY=VALUE");
    expect(() => localEnv("docs", { site: { output: "d" } }, null, ["A=1"])).toThrow("no env");
  });
});

describe("kitshn try: Ctrl-C", () => {
  it("stops the app and cleans up on Ctrl-C", async () => {
    files({ "compose.yaml": "services: {}\n", ".env.local": "DB=x\n" });
    const fake = fakeDeps();
    const local = {
      ...io,
      out: (line: string) => (out.push(line), line.includes("runs at") && fake.ctrlC()),
    };
    expect(await tryApp(web, options({ check: false }), local, fake.deps)).toBe(true);
    expect(fake.started.at(-1)!.argv).toContain("down");
    expect(err).toContain("kitshn: stopping. Ctrl-C again kills the app at once.");
  });

  it("kills at once on a second Ctrl-C and still takes the app down", async () => {
    files({ "dist/index.html": "x" });
    const fake = fakeDeps({ stubborn: true });
    const local = {
      ...io,
      out: (line: string) => (out.push(line), line.includes("runs at") && fake.ctrlC()),
    };
    expect(
      await tryApp({ app: { site: { output: "dist" } } }, options({ check: false }), local, fake.deps),
    ).toBe(true);
    expect(fake.started[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(fake.listening()).toBe(false);
  });

  it("fails when the app stops on its own", async () => {
    files({ "dist/index.html": "x" });
    const fake = fakeDeps();
    const local = {
      ...io,
      out: (line: string) => (out.push(line), line.includes("runs at") && fake.started[0]!.exit()),
    };
    expect(
      await tryApp({ app: { site: { output: "dist" } } }, options({ check: false }), local, fake.deps),
    ).toBe(false);
    expect(err).toContain("kitshn: app stopped.");
  });
});

describe("kitshn try: an Active Site", () => {
  const target = { kind: "app", app: "api", path: "/calculate" } as const;
  const hookApps: Apps = {
    board: { site: { output: "dist", active: { hooks: { sum: { target } } } }, needs: { apps: ["api"] } },
    api: {
      "cf-app": { main: "worker.js", compatibilityDate: "2026-10-20", hostname: "api.example.com" },
      env: {},
      stores: [],
    },
  };
  it("does not run a backend for queued or Turnstile-only hooks", async () => {
    files({ "dist/index.html": "ok" });
    const fake = fakeDeps();
    const hooks = {
      queued: { target, delivery: "queue" as const },
      verified: { target, turnstile: { secretStore: { storeId: "store", key: "TOKEN" } } },
    };
    const apps = {
      ...hookApps,
      board: { site: { output: "dist", active: { hooks } }, needs: { apps: ["api"] } },
    };
    expect(
      await tryApp(apps, options({ app: "board", port: await freePort() }), io, { ...fake.deps, freePort }),
    ).toBe(true);
    expect(fake.started).toHaveLength(1);
  });
  it.each(["exit", "stop"])("never reports ready after a backend %s during startup", async (mode) => {
    files({ "dist/index.html": "ok", "worker.js": "export default {}" });
    const fake = fakeDeps();
    const port = await freePort();
    const deps = {
      ...fake.deps,
      freePort: vi.fn(freePort).mockResolvedValueOnce(port),
      fetch: async () => {
        if (mode === "exit") fake.started[0]!.exit();
        else fake.ctrlC();
        return new Response("ok");
      },
    };
    expect(await tryApp(hookApps, options({ app: "board", port, env: ["SITE_ONLY=1"] }), io, deps)).toBe(
      false,
    );
    expect(fake.started).toHaveLength(1);
    if (mode === "exit") expect(err.join(" ")).toContain("api stopped");
    else expect(err.join(" ")).not.toContain("did not start");
  });
  it("starts one sibling, routes only its sync hooks and stops both processes", async () => {
    files({ "dist/index.html": "ok", "worker.js": "export default {}" });
    const fake = fakeDeps();
    const servers: Server[] = [];
    const requests: string[] = [];
    const target = { kind: "app", app: "api", path: "/calculate" } as const;
    const apps: Apps = {
      board: {
        site: {
          output: "dist",
          active: {
            hooks: {
              calculate: { target },
              queued: { target, delivery: "queue" },
              literal: { target: { kind: "card", cardId: "api", path: "/calculate" } },
            },
          },
        },
        needs: { apps: ["api"] },
      },
      api: { "cf-app": { main: "worker.js", compatibilityDate: "2026-10-20", hostname: "api.example.com" } },
    };
    const port = await freePort();
    const deps: TryDeps = {
      ...fake.deps,
      freePort,
      fetch: (url, init) => fetch(url, init),
      start(argv, start) {
        if (argv.includes("dev")) {
          const server = createServer((req, res) => {
            if (req.method !== "POST") return res.end("ready");
            requests.push(req.url!);
            let text = "";
            req.on("data", (chunk) => {
              text += chunk;
            });
            req.on("end", () => res.end(text));
          });
          server.listen(Number(argv[argv.indexOf("--port") + 1]), "127.0.0.1");
          servers.push(server);
        }
        return fake.deps.start(argv, start);
      },
    };
    const origin = "http://127.0.0.1:" + port;
    const post = (name: string) =>
      fetch(origin + "/_kitshn/hook/" + name, {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-kitshn-requested": "1" },
        body: '{"n":2}',
      });
    let answers: Promise<Response[]> | undefined;
    try {
      const local = {
        ...io,
        out(line: string) {
          if (line.includes("runs at"))
            answers = Promise.all(["calculate", "literal", "queued"].map(post)).finally(() => fake.ctrlC());
        },
      };
      expect(await tryApp(apps, options({ app: "board", check: false, port }), local, deps)).toBe(true);
      const results = await answers!;
      expect(results.map((r) => r.status)).toEqual([200, 501, 501]);
      const answer = (await results[0]!.json()) as { body: string };
      expect(JSON.parse(answer.body)).toMatchObject({
        hook: "calculate",
        cardId: "board",
        payload: { n: 2 },
      });
      expect(requests).toEqual(["/calculate"]);
      expect(servers).toHaveLength(2);
      expect(fake.started.filter((p) => p.argv.includes("dev")).map((p) => p.signals)).toEqual([
        ["SIGTERM"],
        ["SIGTERM"],
      ]);
    } finally {
      for (const server of servers) server.close();
    }
  });

  it("answers /_kitshn/ itself and passes every other path to wrangler on a port of its own", async () => {
    files({ "dist/index.html": "x" });
    const port = await freePort();
    const fake = fakeDeps();
    const servers: Server[] = [];
    const deps: TryDeps = {
      ...fake.deps,
      // wrangler: a static server on the port that try gives it.
      start(argv, start) {
        if (argv.includes("dev")) {
          const server = createServer((_, res) => res.end("static"));
          const upstream = Number(argv[argv.indexOf("--port") + 1]);
          expect(upstream).not.toBe(port);
          server.listen(upstream, "127.0.0.1");
          servers.push(server);
        }
        return fake.deps.start(argv, start);
      },
      fetch: (url, init) => fetch(url, init),
      // It can name the front port, which `try` then leaves out.
      freePort: vi.fn(freePort).mockResolvedValueOnce(port),
    };
    const seen: Promise<[unknown, string]>[] = [];
    const local = {
      ...io,
      out: (line: string) => {
        out.push(line);
        if (!line.includes("runs at")) return;
        const address = `http://127.0.0.1:${port}`;
        seen.push(
          Promise.all([
            fetch(`${address}/_kitshn/me`).then((answer) => answer.json()),
            fetch(`${address}/`).then((answer) => answer.text()),
          ]).finally(() => fake.ctrlC()),
        );
      },
    };
    const app = { app: { site: { output: "dist", active: { kv: true } } } };
    vi.stubEnv("KITSHN_TRY_AS", "view");
    try {
      expect(await tryApp(app, options({ check: false, port }), local, deps)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      for (const server of servers) server.close();
    }
    const [me, page] = await seen[0]!;
    expect(me).toMatchObject({ principalId: "local-view", level: "view" });
    expect(page).toBe("static");
    expect(out.some((line) => line.includes("answers /_kitshn/ here"))).toBe(true);
    expect(fake.started[0]!.argv).not.toContain(String(port));
  });
});

describe("freePort", () => {
  it("gives a port that no system gives out, another one each time, and none that is busy", async () => {
    const first = await freePort();
    const after = first === 19_999 ? 10_000 : first + 1;
    // Another program on every address, as macOS allows it beside one on 127.0.0.1.
    const busy = createServer();
    await new Promise<void>((done) => busy.once("error", () => done()).listen(after, done));
    try {
      const ports = [first, await freePort(), await freePort()];
      expect(ports).not.toContain(after);
      expect(new Set(ports).size).toBe(3);
      for (const port of ports) expect(port >= 10_000 && port <= 19_999, `${port}`).toBe(true);
    } finally {
      busy.close();
    }
  });
});

describe("kitshn try: the CLI", () => {
  it("reports --no-build on Compose as a usage error without starting a process", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApp, compose } from "kitshn";\nexport default defineApp(compose({ file: "compose.yaml", hostname: "web" }));\n',
    });
    const fake = fakeDeps();
    const code = await runCli(["try", "--no-build"], {
      env: {},
      cwd: dir,
      ...io,
      write: () => {},
      tryDeps: fake.deps,
    });
    expect(code, err.join(" ")).toBe(EXIT.usage);
    expect(err.join(" ")).toContain("--no-build");
    expect(fake.started).toEqual([]);
  });
  it("runs try from the recipe and maps the result to the exit code", async () => {
    files({
      "kitshn.recipe.ts": `import { defineApp, site } from "kitshn";\nexport default defineApp(site({ output: "dist" }));\n`,
      "dist/index.html": "x",
    });
    const fake = fakeDeps();
    const code = await runCli(["try", "--check", "--port", "5000"], {
      env: {},
      cwd: dir,
      ...io,
      write: () => {},
      tryDeps: fake.deps,
    });
    expect(code).toBe(EXIT.ok);
    expect(fake.started[0]!.argv).toContain("5000");
    expect(
      await runCli(["try", "--port", "0"], { env: {}, cwd: dir, ...io, write: () => {}, tryDeps: fake.deps }),
    ).toBe(EXIT.usage);
  });

  it("refuses .dev.vars values that dotenv would corrupt before starting any build, and double-quotes when ' and ` appear", async () => {
    files({ "worker.js": "export default { fetch: () => new Response('ok') };\n" });
    const fake = fakeDeps();
    const app = {
      app: {
        "cf-app": {
          main: "worker.js",
          compatibilityDate: "2026-10-01",
          build: "echo should-not-run",
        },
        secrets: true as const,
      },
    };
    await expect(tryApp(app, options({ env: ["DIR=C:\\data\\"] }), io, fake.deps)).rejects.toThrow(
      "ends in \\",
    );
    await expect(tryApp(app, options({ env: ["CR=a\rb"] }), io, fake.deps)).rejects.toThrow(
      "carriage return",
    );
    expect(fake.started).toEqual([]);

    expect(
      await tryApp(
        { app: { ...app.app, "cf-app": { main: "worker.js", compatibilityDate: "2026-10-01" } } },
        options({ env: ["MIX=it's `ok`"] }),
        io,
        fake.deps,
      ),
    ).toBe(true);
  });
});

describe("try --upstream", () => {
  const apps = { board: { site: { output: "missing", build: "exit 1", active: { live: true } } } };
  it.each([
    "https://example.com",
    "http://localhost:4567/path",
    "http://127.0.0.1:1234",
    "http://user@localhost:4567",
  ])("rejects %s before building", async (upstream) => {
    const fake = fakeDeps();
    await expect(tryApp(apps, options({ upstream, port: 1234 }), io, fake.deps)).rejects.toThrow(UsageError);
    expect(fake.started).toHaveLength(0);
  });
  it("serves the local API, proxies HTTP and upgrades and stops without spawning a frontend", async () => {
    const { createHash } = await import("node:crypto");
    const server = createServer((req, res) => res.end("vite " + req.url));
    server.on("upgrade", (req, socket) => {
      const accept = createHash("sha1")
        .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
          accept +
          "\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n",
      );
      const data = Buffer.from(req.url!);
      socket.write(Buffer.concat([Buffer.from([129, data.length]), data]));
      socket.on("error", () => socket.destroy());
      socket.on("end", () => socket.destroy());
      socket.resume();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const upstream = "http://127.0.0.1:" + (server.address() as import("node:net").AddressInfo).port;
    const fake = fakeDeps();
    const port = await freePort();
    const base = "http://127.0.0.1:" + port;
    try {
      const result = await tryApp(apps, options({ upstream, port }), io, {
        ...fake.deps,
        fetch: async () => {
          const asset = await fetch(base + "/@vite/client?v=1");
          const me = await fetch(base + "/_kitshn/me");
          out.push(await asset.text(), JSON.stringify(await me.json()));
          const ws = new WebSocket(base.replace("http:", "ws:") + "/?token=local", "vite-hmr");
          out.push(
            await new Promise<string>((resolve, reject) => {
              ws.onmessage = (e) => resolve(ws.protocol + " " + e.data);
              ws.onerror = reject;
            }),
          );
          return new Response("ok");
        },
      });
      expect(result).toBe(true);
      expect(out).toContain("vite /@vite/client?v=1");
      expect(out).toContainEqual(expect.stringContaining('"principalId":"local-use"'));
      expect(out).toContain("vite-hmr /?token=local");
      expect(fake.started).toHaveLength(0);
      await expect(fetch(base)).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

it("names the unreachable --upstream origin when the dev server is down", async () => {
  const apps = { board: { site: { output: "missing", active: { live: true } } } };
  const upstream = "http://127.0.0.1:5173";
  const now = vi.spyOn(Date, "now");
  try {
    const result = await tryApp(apps, options({ upstream, port: await freePort() }), io, {
      ...fakeDeps().deps,
      fetch: async () => {
        now.mockReturnValue(Date.now() + 300_000);
        throw new Error("connection refused");
      },
    });
    expect(result).toBe(false);
    expect(err.join("\n")).toContain(upstream + " is not reachable");
  } finally {
    now.mockRestore();
  }
});
