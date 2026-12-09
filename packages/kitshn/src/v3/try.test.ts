import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signals: string[];
  /** Ends the program as if it exited by itself. */
  readonly exit: () => void;
}

/**
 * A fake machine. A one-shot step exits 0 at once. A long-running program (`logs --follow`, `wrangler dev`) runs until
 * a signal; a stubborn one ignores SIGTERM. `onOut` sees each result line, so a test can press Ctrl-C at a moment.
 */
function fakeDeps(options: { stubborn?: boolean; status?: number } = {}) {
  const started: Started[] = [];
  let handler: (() => void) | null = null;
  const deps: TryDeps = {
    start(argv, { env }) {
      const signals: string[] = [];
      const { promise, resolve } = Promise.withResolvers<number | null>();
      started.push({ argv, env, signals, exit: () => resolve(1) });
      const long = argv.includes("--follow") || argv.includes("dev");
      if (!long) resolve(0);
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
          server.listen(Number(argv[argv.indexOf("--port") + 1]), "127.0.0.1");
          servers.push(server);
        }
        return fake.deps.start(argv, start);
      },
      fetch: (url, init) => fetch(url, init),
      freePort,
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
    expect(await tryApp(app, options({ check: false, port }), local, deps)).toBe(true);
    for (const server of servers) server.close();
    const [me, page] = await seen[0]!;
    expect(me).toMatchObject({ principalId: "local-dev", level: "control" });
    expect(page).toBe("static");
    expect(out.some((line) => line.includes("answers /_kitshn/ here"))).toBe(true);
    expect(fake.started[0]!.argv).not.toContain(String(port));
  });
});

describe("kitshn try: the CLI", () => {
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
});
