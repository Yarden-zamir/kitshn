// `kitshn try` of v3 calls no kitshn server or Cloudflare (K-815). It runs the `build` of one cf-app or site app of
// `kitshn.recipe.ts`, bundles a Worker as `kitshn deploy` does, runs the app on 127.0.0.1 with local env values, and
// removes what it made on every exit.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "@kitshn/core/dotenv";
import { ESBUILD, childEnv, esbuildArgv, insideRepo, readBundle, workerNeedsBundle } from "../build.ts";
import { CliError, errorText, fail, usage } from "../cli-error.ts";
import { WORKER_ASSETS } from "../recipe.ts";
import { SOCAT_IMAGE, WRANGLER, freePort, pickApp } from "../try.ts";
import { Schema } from "effect";
import { siteFallback } from "@kitshn/core/paths";
import { siteFiles, siteOutputProblem } from "./site-output.ts";
import { startActiveTry, startStaticTry } from "./active-try.ts";
import { ActiveConfigSchema, hasActiveFeatures, type HookDispatch } from "@kitshn/core/active-site";
import { localEnvValue } from "./env.ts";
import { pluginFieldOf, type App, type Apps } from "./recipe.ts";
import { TRY_VIEW_PATH } from "./view-try.ts";

/** The socket of a Compose app in `$KITSHN_SOCKET_DIR`, as the `compose` machine plugin names it (K-607). */
export const APP_SOCKET = "default.sock";
/** The file of local store values in the app folder. `--env` overrides it. */
export const LOCAL_ENV_FILE = ".env.local";

/** As long as the daemon waits for the socket of a deploy (K-815). */
const ANSWER_WAIT_MS = 180_000;
/** npx downloads wrangler on the first run. If that fails, npx ends and so does the wait. */
const WRANGLER_WAIT_MS = 15 * 60_000;
/** How long a stopped program has after SIGTERM before SIGKILL. A second Ctrl-C skips the wait. */
const STOP_WAIT_MS = 10_000;

type Env = Readonly<Record<string, string | undefined>>;
type Argv = readonly [string, ...string[]];

/** A program in its own process group, so a Ctrl-C of the terminal reaches only kitshn. */
export interface Proc {
  /** The exit code, or null after a signal or a failed start. */
  readonly exited: Promise<number | null>;
  /** Signals the whole group: npx starts wrangler, and wrangler starts workerd. */
  readonly signal: (name: "SIGTERM" | "SIGKILL") => void;
}

/** What `try` needs from the machine. Tests inject fakes. */
export interface TryDeps {
  readonly start: (
    argv: Argv,
    options: { readonly cwd: string; readonly env: Env; readonly quiet?: boolean; readonly shell?: boolean },
  ) => Proc;
  /** The route check. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Calls `handler` on each SIGINT or SIGTERM; returns the function that stops it. */
  readonly onSignal: (handler: () => void) => () => void;
  readonly freePort: () => Promise<number>;
}

export interface TryOptions {
  readonly upstream?: string | undefined;
  readonly dir: string;
  /** `--app`; null takes the only app of the file. */
  readonly app: string | null;
  /** `--port`; null takes a free port. */
  readonly port: number | null;
  /** `--env KEY=VALUE`, each over the values of `.env.local`. */
  readonly env: readonly string[];
  /** `--check`: stop after the route check, for agents and CI. */
  readonly check: boolean;
  /** False with `--no-build`: skip the `build` command of a site or cf-app. */
  readonly build: boolean;
}

export interface TryIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export function nodeTryDeps(): TryDeps {
  return {
    start(argv, { cwd, env, quiet = false, shell = false }) {
      const [program, ...args] = argv;
      // No stdin: a background process group that reads the terminal stops.
      const child = spawn(program, args, {
        cwd,
        env,
        shell,
        detached: true,
        stdio: ["ignore", quiet ? "ignore" : "inherit", quiet ? "ignore" : "inherit"],
      });
      const exited = new Promise<number | null>((done) => {
        child.once("close", (code) => done(code));
        child.once("error", (error) => {
          console.error(`kitshn: ${program}: ${errorText(error)}`);
          done(null);
        });
      });
      return {
        exited,
        signal(name) {
          if (child.pid === undefined) return;
          try {
            process.kill(-child.pid, name);
          } catch {
            // The group has ended.
          }
        },
      };
    },
    fetch: (url, init) => fetch(url, init),
    onSignal(handler) {
      const signals: readonly NodeJS.Signals[] =
        process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
      for (const signal of signals) process.on(signal, handler);
      return () => {
        for (const signal of signals) process.off(signal, handler);
      };
    },
    freePort,
  };
}

/**
 * The env of the app from local sources: `.env.local`, then each `--env`, checked against the `env` of the recipe with
 * the rules of a deploy, and each `value.*` default for a key that neither gives. Every missing or wrong key fails
 * before Docker or wrangler starts. With `stores` bags or `secrets`, every other local value goes to the app too. Known limit: one
 * flat file for all stores, so `previews.stores` has no effect here. Revisit when a store needs its own file.
 */
export function localEnv(
  key: string,
  app: App,
  file: string | null,
  flags: readonly string[],
): Record<string, string> {
  const env = app.env ?? {};
  const bags = (app.stores ?? []).length > 0 || app.secrets !== undefined;
  if (!bags && Object.keys(env).length === 0) {
    if (flags.length > 0) fail(`${key} has no env, so it takes no --env.`);
    return {};
  }
  const values = localValues(file, flags);
  const out: Record<string, string> = bags ? { ...values } : {};
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(env)) {
    const local = localEnvValue(spec, values[name], false);
    if ("problem" in local) problems.push(`${name} ${local.problem}`);
    else if (local.value === null) delete out[name];
    else out[name] = local.value;
  }
  if (problems.length > 0)
    fail(
      `the env of ${key} is not ready: ${problems.join("; ")}. Set the keys in ${LOCAL_ENV_FILE} or with --env.`,
    );
  return out;
}

/** The values of `.env.local`, then each `--env KEY=VALUE` over them. */
export function localValues(file: string | null, flags: readonly string[]): Record<string, string> {
  const { entries, invalid } = parseEnv(file ?? "");
  if (invalid > 0)
    fail(`Check ${LOCAL_ENV_FILE} for invalid KEY=VALUE assignments or unclosed quotes (${invalid} found).`);
  const values = Object.fromEntries(entries);
  for (const flag of flags) {
    const equals = flag.indexOf("=");
    if (equals < 1) fail("--env takes KEY=VALUE.");
    values[flag.slice(0, equals)] = flag.slice(equals + 1);
  }
  return values;
}

/** The wrangler config of a site: its folder as static assets. */
export const siteConfig = (output: string) => ({
  name: "kitshn-try",
  compatibility_date: "2026-11-01",
  assets: { directory: output },
});

type CfApp = NonNullable<App["cf-app"]>;

/**
 * The wrangler config of a cf-app with the bindings of its deploy (K-806): `main` is the module that `try` bundled with
 * the esbuild of `kitshn deploy`, or the plain module as is; the assets folder is `ASSETS`; each KV namespace and Durable
 * Object class gets local storage, the classes on SQLite as on Cloudflare. The env values go in `.dev.vars`.
 * Known limits: the storage lives in the temporary folder of the run, so no data stays between runs; crons do not fire;
 * and no Access stands in front, so the Worker gets no `KITSHN_ACCESS_*` values (K-822). Revisit when an app needs one.
 */
export function workerConfig(cf: CfApp, main: string, assets: string | null) {
  const durableObjects = Object.entries(cf.durableObjects ?? {});
  const runWorkerFirst = cf.assets?.runWorkerFirst;
  return {
    name: "kitshn-try",
    main,
    no_bundle: true,
    compatibility_date: cf.compatibilityDate,
    ...(cf.compatibilityFlags === undefined ? {} : { compatibility_flags: [...cf.compatibilityFlags] }),
    ...(assets === null
      ? {}
      : {
          assets: {
            directory: assets,
            binding: "ASSETS",
            ...WORKER_ASSETS,
            ...(runWorkerFirst === undefined
              ? {}
              : {
                  run_worker_first:
                    typeof runWorkerFirst === "boolean" ? runWorkerFirst : [...runWorkerFirst],
                }),
          },
        }),
    ...(cf.kv === undefined ? {} : { kv_namespaces: cf.kv.map((binding) => ({ binding, id: binding })) }),
    ...(durableObjects.length === 0
      ? {}
      : {
          durable_objects: { bindings: durableObjects.map(([name, class_name]) => ({ name, class_name })) },
          migrations: [
            { tag: "v1", new_sqlite_classes: [...new Set(durableObjects.map(([, name]) => name))].sort() },
          ],
        }),
  };
}

/**
 * The `.dev.vars` file of wrangler with every env value of a cf-app: wrangler prints the `vars` of its config but hides
 * these. wrangler reads the file with dotenv and no `${}` expansion. A trailing `\` escapes the closing quote in dotenv
 * 16.3 and swallows the next key, `\r` is normalized to `\n`, a quote that the value holds would end it, and double
 * quotes turn `\n` into a newline, so reject unsafe values and pick the first quote that keeps the value exact.
 */
export function devVars(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .map(([name, value]) => {
      if (value.endsWith("\\") || value.includes("\r"))
        return fail(
          `the value of ${name} ends in \\ or holds a carriage return, which wrangler's .dev.vars parser would corrupt.`,
        );
      const quote = ["'", "`", '"'].find(
        (each) =>
          !value.includes(each) && (each !== '"' || (!value.includes("\\n") && !value.includes("\\r"))),
      );
      if (quote === undefined)
        return fail(
          `the value of ${name} cannot be quoted safely in wrangler's .dev.vars (conflicting ', \`, ", or \\n).`,
        );
      return `${name}=${quote}${value}${quote}\n`;
    })
    .join("");
}

type Cleanup = () => Promise<void>;

/** The context of one run: the deps, the temporary folder, and the two Ctrl-C stages. */
interface Run {
  readonly deps: TryDeps;
  readonly dir: string;
  readonly root: string;
  readonly cleanups: Cleanup[];
  /** The first Ctrl-C: stop the app, then clean up. */
  readonly stopping: AbortSignal;
  /** The second Ctrl-C: kill at once. The cleanup still runs, so no container stays. */
  readonly hurry: AbortSignal;
}

/** Ends a program: SIGTERM, then SIGKILL after STOP_WAIT_MS or at once on a second Ctrl-C. */
async function stop(proc: Proc, hurry: AbortSignal) {
  proc.signal("SIGTERM");
  const kill = () => proc.signal("SIGKILL");
  const timer = setTimeout(kill, STOP_WAIT_MS);
  if (hurry.aborted) kill();
  else hurry.addEventListener("abort", kill, { once: true });
  await proc.exited;
  clearTimeout(timer);
  hurry.removeEventListener("abort", kill);
}

/** Runs one step to its end. A Ctrl-C stops it; a step that does not exit 0 fails the run. */
async function step(
  run: Run,
  title: string,
  argv: Argv,
  options: {
    readonly quiet?: boolean;
    /** `argv` is one line for the shell of the system. */
    readonly shell?: boolean;
    readonly stoppable?: boolean;
    readonly env?: Env;
    readonly cwd?: string;
  } = {},
) {
  const { stoppable = true, quiet = false, shell = false, env = childEnv(), cwd = run.dir } = options;
  if (stoppable && run.stopping.aborted) throw new CliError(`${title} did not start: try stops.`);
  const proc = run.deps.start(argv, { cwd, env, quiet, shell });
  const end = () => void stop(proc, run.hurry);
  if (stoppable) run.stopping.addEventListener("abort", end, { once: true });
  const code = await proc.exited;
  run.stopping.removeEventListener("abort", end);
  if (code === 0) return;
  if (stoppable && run.stopping.aborted) throw new CliError(`${title} stopped: try stops.`);
  throw new CliError(`${title} failed with exit code ${code ?? "none"}.`);
}

/** Starts a long-running program and adds its stop to the cleanup. */
function background(run: Run, argv: Argv, options: { readonly cwd: string; readonly env: Env }): Proc {
  const proc = run.deps.start(argv, options);
  run.cleanups.push(() => stop(proc, run.hurry));
  return proc;
}

/**
 * A Compose app with the variables of the `compose` plugin: the store values and `KITSHN_SOCKET_DIR`. Without a recipe
 * port, a socat container forwards the port of `try` to the socket. It is a container, because Docker Desktop gives the
 * host no working socket that a container made in a bind mount.
 */
async function startCompose(run: Run, key: string, app: App, port: number, values: Record<string, string>) {
  const compose = app.compose!;
  await step(run, "docker info", ["docker", "info", "--format", "{{.ServerVersion}}"], { quiet: true }).catch(
    () => fail("docker does not answer; kitshn try runs a Compose app with the Docker of this machine."),
  );
  const file = insideRepo(run.dir, compose.file, "the Compose file");
  const sockets = join(run.root, "s");
  mkdirSync(sockets);
  // The container user may not be this user; the folder must take its socket.
  chmodSync(sockets, 0o777);
  const dataDir = join(run.root, "data");
  const logDir = join(run.root, "logs");
  mkdirSync(dataDir);
  mkdirSync(logDir);
  const project = `kitshn-try-${app.card ?? key}-${process.pid}`;
  const base = ["docker", "compose", "-p", project, "--project-directory", run.dir, "-f", file] as const;
  const env = {
    ...childEnv(),
    ...values,
    KITSHN_RECIPE: key,
    KITSHN_ENVIRONMENT: "try",
    KITSHN_DEPLOYMENT: project,
    KITSHN_SOCKET_DIR: sockets,
    KITSHN_DEFAULT_SOCKET: join(sockets, APP_SOCKET),
    KITSHN_DATA_DIR: dataDir,
    KITSHN_LOG_DIR: logDir,
  };
  // Before `up`, so an `up` that fails half-way is taken down too. Not stoppable: it must finish.
  run.cleanups.push(() =>
    step(run, "docker compose down", [...base, "down", "--remove-orphans", "--volumes", "--rmi", "local"], {
      stoppable: false,
      env,
    }),
  );
  await step(run, "docker compose up", [...base, "up", "--detach", "--build", "--remove-orphans"], { env });
  if (compose.port === undefined) {
    const door = `${project}-door`;
    run.cleanups.push(() =>
      step(run, "docker rm", ["docker", "rm", "--force", door], { stoppable: false, quiet: true }),
    );
    await step(run, "docker run", [
      "docker",
      "run",
      "--detach",
      "--name",
      door,
      "--publish",
      `127.0.0.1:${port}:8080`,
      "--volume",
      `${sockets}:/sockets`,
      SOCAT_IMAGE,
      "TCP-LISTEN:8080,fork,reuseaddr",
      `UNIX-CONNECT:/sockets/${APP_SOCKET}`,
    ]);
  }
  // It ends when every service of the app stops; the door is a container of its own, so it does not keep it open.
  return background(run, [...base, "logs", "--follow"], { cwd: run.dir, env });
}

/**
 * The Worker module of a cf-app: bundled into the temporary folder with the esbuild and the checks of `kitshn deploy`,
 * or the plain module as is when a deploy sends it as is.
 */
async function workerModule(run: Run, io: TryIo, cf: CfApp): Promise<string> {
  if (!workerNeedsBundle(cf)) return insideRepo(run.dir, cf.main, "the Worker module");
  const main = insideRepo(run.dir, cf.main, "the entry module");
  const work = join(run.root, "worker");
  mkdirSync(work);
  const { argv, file, metafile } = esbuildArgv(main, work);
  io.err(`kitshn: bundling ${cf.main} with ${ESBUILD}`);
  await step(run, "esbuild", argv, { cwd: work });
  readBundle(cf, file, metafile);
  return file;
}

/** A site or a cf-app in `wrangler dev`, with local storage in the temporary folder and optional `.dev.vars`. */
function startWrangler(run: Run, io: TryIo, config: object, port: number, varsText = "") {
  io.err(
    "kitshn: starting wrangler. The first run downloads it, which can take some minutes. Pages wait for it.",
  );
  const configFile = join(run.root, "wrangler.json");
  writeFileSync(configFile, JSON.stringify(config, null, 2));
  // wrangler reads `.dev.vars` next to its config.
  if (varsText !== "") writeFileSync(join(run.root, ".dev.vars"), varsText, { mode: 0o600 });
  return background(
    run,
    [
      "npx",
      "--yes",
      "--registry=https://registry.npmjs.org",
      WRANGLER,
      "dev",
      "--config",
      configFile,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--local",
      "--persist-to",
      join(run.root, "state"),
      "--show-interactive-dev-session=false",
    ],
    { cwd: run.root, env: { ...childEnv(), WRANGLER_SEND_METRICS: "false" } },
  );
}

/** The first answer of the address, or null after `waitMs` or once `gaveUp` settles. */
async function firstAnswer(deps: TryDeps, address: string, gaveUp: Promise<unknown>, waitMs: number) {
  let over = false;
  void gaveUp.then(() => {
    over = true;
  });
  const until = Date.now() + waitMs;
  while (!over && Date.now() < until) {
    try {
      const response = await deps.fetch(address, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      if (over) return null;
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "no content type",
      };
    } catch {
      // Not up yet: the door of a Compose app closes the connection, and the front of a Site holds it.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([gaveUp, new Promise((done) => (timer = setTimeout(done, 1000)))]);
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * Runs one app on 127.0.0.1 and checks that its address answers. Without `check`, it runs until Ctrl-C or until the app
 * stops. True when the address answered below 500 and the app did not stop on its own.
 */
export async function tryApp(apps: Apps, options: TryOptions, io: TryIo, deps: TryDeps): Promise<boolean> {
  const { key, recipe: app } = pickApp(apps, options.app);
  const field = pluginFieldOf(app);
  if (field !== "compose" && field !== "cf-app" && field !== "site")
    return fail(`kitshn try runs compose, cf-app and site apps; ${key} is a ${field} app.`);
  if (field === "compose" && !options.build)
    return usage("--no-build applies only to Site and Worker builds. Omit it to run Compose with --build.");
  if (
    field === "compose" &&
    app.compose!.port !== undefined &&
    options.port !== null &&
    options.port !== app.compose!.port
  )
    return fail(`${key} listens on its recipe port ${app.compose!.port}; leave out --port.`);
  const envFile = join(options.dir, LOCAL_ENV_FILE);
  const envText = existsSync(envFile) ? readFileSync(envFile, "utf8") : null;
  // An Active Site takes the secrets of its inbound webhooks from the same local values.
  const config = field === "site" && app.site!.active !== undefined ? app.site!.active : null;
  const siblings = new Map<string, string>();
  const hooks = Object.fromEntries(
    Object.entries(config?.hooks ?? {}).map(([name, hook]) => {
      const target = hook.target;
      if (target.kind !== "app") return [name, hook];
      if (hook.delivery !== "queue" && !hook.turnstile) siblings.set(name, target.app);
      const { app: backend, ...rest } = target;
      return [name, { ...hook, target: { ...rest, kind: "card", cardId: backend } }];
    }),
  );
  const decoded =
    config === null
      ? null
      : Schema.decodeUnknownSync(ActiveConfigSchema)(config.hooks ? { ...config, hooks } : config);
  const active = hasActiveFeatures(decoded) ? decoded : null;
  let upstream: URL | undefined;
  if (options.upstream !== undefined) {
    if (!active) return usage("--upstream needs an Active Site.");
    const url = URL.parse(options.upstream);
    if (
      !url ||
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return usage("--upstream takes a local HTTP origin such as http://127.0.0.1:5173.");
    if (Number(url.port || 80) === options.port) return usage("--upstream and --port need separate ports.");
    upstream = url;
  }
  const values =
    active === null ? localEnv(key, app, envText, options.env) : localValues(envText, options.env);
  // Check `.dev.vars` quoting before running any build or esbuild step (K-815).
  const varsText = field === "cf-app" ? devVars(values) : "";
  const backends = new Set(siblings.values());
  const plans = [...backends].map((name) => {
    const backend = apps[name]!;
    const cf = backend["cf-app"];
    if (!cf && !backend.compose)
      fail(`Run ${name} separately. Local Site hooks support Worker and Compose backends.`);
    if (backend.compose && (!options.build || backend.compose.port !== undefined))
      fail(`Local hook target ${name} needs a socket-based Compose app with builds enabled.`);
    const takesEnv =
      Object.keys(backend.env ?? {}).length > 0 ||
      (backend.stores?.length ?? 0) > 0 ||
      backend.secrets !== undefined;
    const env = localEnv(name, backend, envText, takesEnv ? options.env : []);
    return { name, backend, cf, env, vars: cf ? devVars(env) : "" };
  });
  const needed = (app.needs?.apps ?? []).filter((name) => !backends.has(name));
  if (needed.length > 0)
    io.err(`kitshn: try runs ${key} alone; it does not start ${needed.join(", ")}, which ${key} needs.`);

  // Before any start, so a Ctrl-C at any point still removes what try made.
  const stopping = new AbortController();
  const hurry = new AbortController();
  const off = deps.onSignal(() => {
    if (stopping.signal.aborted) return hurry.abort();
    io.err("kitshn: stopping. Ctrl-C again kills the app at once.");
    stopping.abort();
  });
  const stopped = new Promise<void>((done) =>
    stopping.signal.addEventListener("abort", () => done(), { once: true }),
  );
  const root = mkdtempSync(join(tmpdir(), "kitshn-try-"));
  const run: Run = {
    deps,
    dir: options.dir,
    root,
    cleanups: [],
    stopping: stopping.signal,
    hurry: hurry.signal,
  };
  const exits: Promise<string>[] = [];
  let dead: string | undefined;
  const track = (name: string, proc: Proc) => {
    exits.push(
      proc.exited.then(() => {
        dead ??= name;
        return name;
      }),
    );
  };
  const interrupted = () => {
    if (stopping.signal.aborted) return true;
    if (!dead) return false;
    io.err(`kitshn: ${dead} stopped.`);
    return true;
  };
  const reserved = new Set([options.port, upstream && Number(upstream.port || 80)]);
  async function nextPort() {
    for (let attempt = 0; attempt < 4; attempt++) {
      const port = await deps.freePort();
      if (!reserved.has(port)) {
        reserved.add(port);
        return port;
      }
    }
    return fail("Could not find a separate local port for each app.");
  }
  try {
    const localHooks = new Map<string, HookDispatch>();
    for (const { name, backend, cf, env, vars } of plans) {
      if (interrupted()) return false;
      io.err(`kitshn: starting local hook target ${name} for ${key}.`);
      const child = { ...run, root: mkdtempSync(join(root, "backend-")) };
      const port = await nextPort();
      if (interrupted()) return false;
      if (options.build && cf?.build) await step(child, "the backend build", [cf.build], { shell: true });
      const main = cf ? await workerModule(child, io, cf) : null;
      if (interrupted()) return false;
      const proc = cf
        ? startWrangler(
            child,
            io,
            workerConfig(
              cf,
              main!,
              cf.assets ? insideRepo(options.dir, cf.assets.folder, "the assets folder") : null,
            ),
            port,
            vars,
          )
        : await startCompose(child, name, backend, port, env);
      track(name, proc);
      const origin = `http://127.0.0.1:${port}`;
      const ready = await firstAnswer(
        deps,
        origin + "/",
        Promise.race([...exits, stopped]),
        cf ? WRANGLER_WAIT_MS : ANSWER_WAIT_MS,
      );
      if (interrupted()) return false;
      if (!ready) fail(`Local hook target ${name} did not start.`);
      for (const [hook, backendName] of siblings) {
        if (backendName !== name) continue;
        const target = active?.hooks?.[hook]?.target;
        if (target?.kind === "card")
          localHooks.set(hook, { url: origin + target.path, method: target.method ?? "POST", headers: {} });
      }
    }
    const build =
      upstream || !options.build
        ? undefined
        : field === "site"
          ? app.site!.build
          : field === "cf-app"
            ? app["cf-app"]!.build
            : undefined;
    if (build !== undefined) {
      io.err(`kitshn: building with: ${build}`);
      await step(run, "the build", [build], { shell: true });
    }
    const port = (field === "compose" ? app.compose!.port : undefined) ?? options.port ?? (await nextPort());
    if (interrupted()) return false;
    // An Active Site: kitshn answers /_kitshn/* on the port of try and passes the rest to wrangler on a port of its own.
    let fallback: Uint8Array | undefined;
    if (app.site && !upstream) {
      const folder = insideRepo(options.dir, app.site.output, "the site folder");
      const issue = siteOutputProblem(folder, siteFiles(folder), app.site.spa);
      if (issue) fail(issue);
      const path = siteFallback(app.site.spa);
      if (path) fallback = readFileSync(join(folder, path));
    }
    const view = field === "site" ? app.view : undefined;
    const wranglerPort = !upstream && (active !== null || fallback || view) ? await nextPort() : port;
    if (interrupted()) return false;
    if (active === null && (fallback || view) && !upstream)
      run.cleanups.push(
        await startStaticTry(port, new URL("http://127.0.0.1:" + wranglerPort), fallback, view),
      );
    if (view)
      io.out(`kitshn: the view ${view.name} with demo data: http://127.0.0.1:${port}${TRY_VIEW_PATH}`);
    if (active !== null) {
      const front = await startActiveTry({
        ...(fallback ? { fallback } : {}),
        localHooks,
        config: active,
        identity: process.env.KITSHN_TRY_AS ?? "use",
        cardId: app.card ?? key,
        dataDir: join(root, "site"),
        secrets: values,
        log: (line) => io.err(`kitshn: ${key}: ${line}`),
        port,
        upstream: upstream?.origin ?? `http://127.0.0.1:${wranglerPort}`,
        proxyUpgrades: !!upstream,
        ...(view === undefined ? {} : { view }),
      });
      run.cleanups.push(front.close);
      io.out(
        `kitshn: ${key} answers /_kitshn/ here with local data, as ${front.site.visit.caller.leafId} (${front.site.visit.caller.level ?? "no grant"}). Only local sibling sync hooks run here. Queues, op buttons and notifications need place-edge.`,
      );
    }
    if (interrupted()) return false;
    const cf = app["cf-app"];
    const proc = upstream
      ? null
      : field === "compose"
        ? await startCompose(run, key, app, port, values)
        : cf === undefined
          ? startWrangler(
              run,
              io,
              siteConfig(insideRepo(options.dir, app.site!.output, "the site folder")),
              wranglerPort,
            )
          : startWrangler(
              run,
              io,
              workerConfig(
                cf,
                await workerModule(run, io, cf),
                cf.assets === undefined
                  ? null
                  : insideRepo(options.dir, cf.assets.folder, "the assets folder"),
              ),
              wranglerPort,
              varsText,
            );
    const address = `http://127.0.0.1:${port}/`;
    if (proc) track(key, proc);
    const exited = Promise.race(exits);
    const answer = await firstAnswer(
      deps,
      address,
      Promise.race([exited, stopped]),
      upstream || field === "compose" ? ANSWER_WAIT_MS : WRANGLER_WAIT_MS,
    );
    if (interrupted()) return false;
    if (answer === null) {
      if (!stopping.signal.aborted)
        io.err(
          upstream
            ? `kitshn: ${upstream.origin} is not reachable. Start the dev server or check --upstream.`
            : `kitshn: ${address} gave no answer.`,
        );
      return false;
    }
    io.out(`kitshn: route check: ${answer.status} ${answer.contentType}`);
    const ok = answer.status < 500;
    if (options.check) return ok;
    io.out(`kitshn: ${key} runs at ${address}. Ctrl-C stops it and removes what try made.`);
    const byApp = await Promise.race([exited, stopped]);
    if (byApp) io.err(`kitshn: ${byApp} stopped.`);
    return ok && !byApp;
  } finally {
    // The handler stays until the end, so a second Ctrl-C hurries the cleanup instead of killing kitshn.
    for (const cleanup of run.cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        io.err(`kitshn: cleanup: ${errorText(error)}`);
      }
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      // A container can write files as root into the folder.
      io.err(`kitshn: ${root} stays: ${errorText(error)}`);
    }
    off();
  }
}
