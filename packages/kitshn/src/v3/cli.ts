// The v3 CLI: `check`, `deploy`, `logs`, `share`, `try` and `op`. Every command but `check` and `try` is a call of
// `/op/<plugin>.<op>`, the same endpoint as the UI and `/mcp`; there is no CLI route such as `/agent/logs`.
import { existsSync, openAsBlob, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CliError, errorText, fail } from "../cli-error.ts";
import { contentType } from "../media.ts";
import { isHiddenName } from "../names.ts";
import { RecipeError, readApps } from "../parse.ts";
import { deployOrder, missingNeeds, type AppResult } from "../recipe.ts";
import {
  askLink,
  credentials,
  opClient,
  type CallOptions,
  type Fetch,
  type OpAnswer,
  type OpClient,
} from "./client.ts";
import {
  FIELD_TARGETS,
  PLUGIN_KIND,
  cardOf,
  pluginFieldOf,
  pluginKindOf,
  validateRecipe,
  type App,
  type Apps,
} from "./recipe.ts";
import { nodeTryDeps, tryApp, type TryDeps } from "./try.ts";

/** Exit codes: a refused or failed step is 1, bad arguments 2, and an op that waits for an Ask 3. */
export const EXIT = { ok: 0, failed: 1, usage: 2, asked: 3 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** Results: JSON, URLs and log lines. */
  readonly out: (line: string) => void;
  /** Progress, Ask links and errors. */
  readonly err: (line: string) => void;
  /** The bytes of a stream op. */
  readonly write: (bytes: Uint8Array) => void;
  readonly fetch?: Fetch;
  /** The credentials of each call; by default `credentials` of `env`. A `fetch` that adds its own gives none here. */
  readonly credentials?: () => Promise<Readonly<Record<string, string>>>;
  /** The processes, signals and route check of `try`. */
  readonly tryDeps?: TryDeps;
}

class UsageError extends CliError {}
const usage = (text: string): never => {
  throw new UsageError(text);
};

/** An op that waits for an Ask. The approver answers on `/ask/<askId>`; the same command then runs once (K-1714). */
class AskedError extends CliError {}

export const USAGE = `kitshn check [--dir <app>]                     check kitshn.config.ts
kitshn deploy [--dir <app>] [--app <key>]      deploy each app with its plugin's deploy op
kitshn logs <card> [--plugin <kind>] [--live] [--tail <n>] [--dir <app>]
                                               the logs of a card: <plugin>.logs, or <plugin>.logs_live
kitshn share <file|localhost:<port>> --card <id> --hostname <name>
                                               publish a file, or share a local port, and print its address
kitshn try [--dir <app>] [--app <key>] [--port <n>] [--env KEY=VALUE]... [--check]
                                               run one compose, cf-app or site app on 127.0.0.1, with store
                                               values from .env.local and --env; --check stops after the route check
kitshn op <name> [<json input>] [--passkey] [--body <file>]
                                               call any kernel or plugin op
Every command but check and try needs --server or KITSHN_SERVER, and KITSHN_TOKEN=<client id>:<secret> or a GitHub
Actions OIDC token. An op that waits for approval prints its /ask link and exits 3: run it again once approved.`;

function loadApps(dir: string): Apps {
  const file = join(dir, "kitshn.config.ts");
  if (!existsSync(file)) return fail(`${file} does not exist.`);
  let apps: unknown;
  try {
    apps = readApps(readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof RecipeError) return fail(error.message);
    throw error;
  }
  const issues = validateRecipe(apps);
  if (issues.length > 0)
    return fail(
      `kitshn.config.ts has ${issues.length} issue(s):\n${issues.map((issue) => `  ${issue.path || "(recipe)"}: ${issue.message}`).join("\n")}`,
    );
  return apps as Apps;
}

/** The answer's data, or a `CliError` that names the Ask link or the error. */
function dataOf(client: OpClient, name: string, answer: OpAnswer): unknown {
  if (answer.ok) {
    if ("stream" in answer) return fail(`${name} answered with a stream, not a result.`);
    return answer.data;
  }
  if ("askId" in answer)
    throw new AskedError(
      `${name} waits for approval. Approve it here: ${askLink(client.server, answer.askId)}`,
    );
  const hint = answer.error.code === "passkey" ? " Run it again with --passkey from a passkey session." : "";
  return fail(`${name}: ${answer.error.message} (${answer.error.code}).${hint}`);
}

async function callData(client: OpClient, name: string, input: unknown, options?: CallOptions) {
  return dataOf(client, name, await client.call(name, input, options));
}

async function pipe(stream: ReadableStream<Uint8Array>, write: (bytes: Uint8Array) => void) {
  for await (const chunk of stream) write(chunk);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ── deploy ───────────────────────────────────────────────────────────────────

/** The values of the stores of an app. In a pull request run, `previews.stores` swaps or drops a store. */
async function storeValues(client: OpClient, app: App, preview: boolean): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  const from = new Map<string, string>();
  for (const [store, ref] of Object.entries(app.stores ?? {})) {
    const swap = app.previews?.stores ?? {};
    const cardId = preview && Object.hasOwn(swap, store) ? swap[store]! : store;
    if (cardId === null) continue;
    const data = await callData(client, "stores.inject", { cardId, keys: ref.keys ?? null });
    if (!isRecord(data) || !isRecord(data["values"])) return fail("stores.inject answered with no values.");
    for (const [key, value] of Object.entries(data["values"])) {
      // Two stores with one key would leave the app with whichever came last.
      if (from.has(key)) return fail(`The stores ${from.get(key)} and ${cardId} both give ${key}.`);
      from.set(key, cardId);
      values[key] = String(value);
    }
  }
  return values;
}

/** The files of a site folder, without dot files (K-805), as paths relative to the folder with `/`. */
function siteFiles(folder: string): string[] {
  if (!existsSync(folder)) return fail(`The site folder ${folder} does not exist. Did the build run?`);
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split("\\").join("/"))
    .filter((path) => !path.split("/").some(isHiddenName))
    .sort();
}

const readRepoFile = (dir: string, path: string) => {
  const file = join(dir, path);
  if (!existsSync(file)) return fail(`${path} does not exist.`);
  return readFileSync(file, "utf8");
};

/** Deploys one app with its plugin's deploy op. Returns the lines to print. */
async function deployApp(client: OpClient, dir: string, key: string, app: App, preview: boolean) {
  const cardId = cardOf(key, app);
  const field = pluginFieldOf(app);
  const backup = app.backup ?? null;
  switch (field) {
    case "compose": {
      const compose = app.compose!;
      const env = await storeValues(client, app, preview);
      await callData(client, FIELD_TARGETS.compose.deploy, {
        cardId,
        compose: readRepoFile(dir, compose.file),
        env,
        hostname: compose.hostname,
        port: compose.port ?? null,
        dump: backup?.dump && backup.service ? { service: backup.service, command: backup.dump } : null,
      });
      return [`https://${compose.hostname}`];
    }
    case "cf-app": {
      const cfApp = app["cf-app"]!;
      const data = await callData(client, FIELD_TARGETS["cf-app"].deploy, {
        cardId,
        module: readRepoFile(dir, cfApp.main),
        compatibilityDate: cfApp.compatibilityDate,
      });
      return [`Worker ${isRecord(data) ? String(data["script"]) : "?"}`];
    }
    case "site": {
      const folder = join(dir, app.site!.output);
      const paths = siteFiles(folder);
      if (paths.length === 0) return fail(`The site folder ${app.site!.output} has no files.`);
      for (const path of paths)
        await callData(
          client,
          FIELD_TARGETS.site.deploy,
          { cardId, path, contentType: contentType(path) },
          { body: await openAsBlob(join(folder, path)) },
        );
      return [`${paths.length} file(s)`];
    }
    case "file": {
      const path = app.file!.path;
      await callData(
        client,
        FIELD_TARGETS.file.deploy,
        { cardId, path: null, contentType: contentType(path) },
        { body: await openAsBlob(join(dir, path)) },
      );
      return [path];
    }
    case "ports": {
      const ports = app.ports!;
      const data = await callData(client, FIELD_TARGETS.ports.deploy, {
        cardId,
        hostname: ports.hostname,
        port: ports.port,
        protocol: ports.protocol,
        srv: ports.srv ?? null,
        backup:
          backup === null
            ? null
            : {
                folder: backup.paths[0],
                dump: backup.dump ?? null,
                quiesce: backup.quiesce ?? null,
                resume: backup.resume ?? null,
                stop: backup.stop ?? null,
                start: backup.start ?? null,
              },
      });
      return [`${ports.protocol} ${ports.hostname}:${ports.port}`, JSON.stringify(data)];
    }
    case "plugin": {
      const plugin = app.plugin!;
      const env = await storeValues(client, app, preview);
      const data = await callData(client, `${plugin.kind}.deploy`, {
        cardId,
        config: plugin.config,
        env,
        backup,
      });
      return [JSON.stringify(data)];
    }
  }
}

/**
 * K-820: each app after the apps that it needs. An app that fails or waits for an Ask does not stop the others, but
 * the apps that need it do not deploy.
 */
async function deploy(client: OpClient, io: CliIo, dir: string, only: string | null): Promise<ExitCode> {
  const apps = loadApps(dir);
  if (only !== null && !Object.hasOwn(apps, only)) return usage(`No app has the key ${only}.`);
  const ordered = deployOrder(apps);
  if ("error" in ordered) return fail(ordered.error);
  const preview = io.env["GITHUB_EVENT_NAME"] === "pull_request";
  const results = new Map<string, AppResult>();
  /** An app waits for an Ask: it is not a failure, so the run exits 3 unless another app failed. */
  let failed = false;
  for (const key of ordered.order) {
    if (only !== null && key !== only) continue;
    const app = apps[key]!;
    const label = Object.keys(apps).length === 1 ? "" : `[${key}] `;
    const missing = only === null ? missingNeeds(app, results) : [];
    if (missing.length > 0) {
      io.err(
        `kitshn: ${label}not deployed, because it needs ${missing.join(", ")}, which did not deploy (K-820).`,
      );
      results.set(key, "skipped");
      continue;
    }
    try {
      const lines = await deployApp(client, dir, key, app, preview);
      io.out(`kitshn: ${label}deployed ${cardOf(key, app)}: ${lines.join(" ")}`);
      results.set(key, "done");
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      failed ||= !(error instanceof AskedError);
      io.err(`kitshn: ${label}${error.message}`);
      results.set(key, "failed");
    }
  }
  if (failed) return EXIT.failed;
  return [...results.values()].every((result) => result === "done") ? EXIT.ok : EXIT.asked;
}

// ── logs ─────────────────────────────────────────────────────────────────────

/**
 * The input of `<plugin>.logs` beyond `cardId`. The Worker and the daemon own the op schemas, so the CLI knows only
 * the built-ins; a custom plugin gets `{ cardId }`. Revisit when the OpRegistry lists plugin op inputs.
 */
function logsInput(kind: string, cardId: string, tail: number, now: number): unknown {
  if (kind === "compose") return { cardId, tail };
  if (kind === "cf-app") return { cardId, text: "", from: now - 60 * 60_000, to: now };
  return { cardId };
}

function printLogs(io: CliIo, data: unknown) {
  if (isRecord(data) && typeof data["text"] === "string") {
    const text = data["text"];
    return io.out(text.endsWith("\n") ? text.slice(0, -1) : text);
  }
  if (isRecord(data) && Array.isArray(data["lines"])) {
    for (const line of data["lines"] as unknown[])
      if (isRecord(line))
        io.out(
          `${new Date(Number(line["at"])).toISOString()} ${String(line["source"])} ${String(line["text"])}`,
        );
    return;
  }
  io.out(JSON.stringify(data, null, 2));
}

/** A live tail that the plugin hands out as a WebSocket address, such as a Cloudflare tail (`cf-app`). */
async function followSocket(url: string, io: CliIo, signal: AbortSignal | undefined) {
  const socket = new WebSocket(url, "trace-v1");
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") io.out(event.data);
      else io.write(new Uint8Array(event.data as ArrayBuffer));
    });
    socket.addEventListener("close", () => resolve());
    socket.addEventListener("error", () => reject(new CliError(`The live tail at ${url} failed.`)));
    signal?.addEventListener("abort", () => socket.close());
  });
}

async function logs(client: OpClient, io: CliIo, cardId: string, kind: string, live: boolean, tail: number) {
  if (!live) {
    printLogs(io, await callData(client, `${kind}.logs`, logsInput(kind, cardId, tail, Date.now())));
    return EXIT.ok;
  }
  const name = `${kind}.logs_live`;
  const answer = await client.call(name, { cardId });
  if (answer.ok && "stream" in answer) {
    await pipe(answer.stream, io.write);
    return EXIT.ok;
  }
  const data = dataOf(client, name, answer);
  if (isRecord(data) && typeof data["url"] === "string" && data["url"].startsWith("wss://")) {
    await followSocket(data["url"], io, undefined);
    return EXIT.ok;
  }
  return fail(`${name} answered with neither a stream nor a wss address.`);
}

/** The plugin kind of a card: `--plugin`, else the app of the recipe in `dir` that deploys to the card. */
function kindOfCard(dir: string, cardId: string, flag: string | undefined): string {
  // The kind goes into the op path, so `card.delete#` must never reach /op/card.delete.
  if (flag !== undefined)
    return PLUGIN_KIND.test(flag)
      ? flag
      : usage(`--plugin takes a plugin kind, such as compose, not ${flag}.`);
  if (!existsSync(join(dir, "kitshn.config.ts")))
    return usage(`Name the plugin of ${cardId} with --plugin, such as --plugin compose.`);
  const entry = Object.entries(loadApps(dir)).find(([key, app]) => cardOf(key, app) === cardId);
  if (entry === undefined)
    return usage(`No app of kitshn.config.ts deploys to ${cardId}. Name it with --plugin.`);
  return pluginKindOf(entry[1]);
}

// ── share ────────────────────────────────────────────────────────────────────

const LOCALHOST = "localhost:";

async function share(client: OpClient, io: CliIo, target: string, cardId: string, hostname: string) {
  if (target.startsWith(LOCALHOST)) {
    const port = Number(target.slice(LOCALHOST.length));
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return usage(`${target} names no port from 1 to 65535.`);
    const data = await callData(client, "localhost.share", { cardId, hostname, port });
    io.out(`https://${hostname}`);
    if (isRecord(data) && data["online"] === false)
      io.err(
        `kitshn: nothing listens on port ${port} yet; the address shows the offline page until it does.`,
      );
    return EXIT.ok;
  }
  const file = resolve(io.cwd, target);
  if (!existsSync(file)) return usage(`${target} does not exist.`);
  const data = await callData(
    client,
    "files.publish",
    { cardId, path: null, contentType: contentType(target) },
    { body: await openAsBlob(file) },
  );
  // The R2 exposure serves the objects under `files/<card>/` at the card's hostname.
  const prefix = `files/${cardId}/`;
  const key = isRecord(data) ? data["key"] : undefined;
  if (typeof key !== "string" || !key.startsWith(prefix))
    return fail(`files.publish answered with no object key under ${prefix}.`);
  io.out(`https://${hostname}/${key.slice(prefix.length)}`);
  return EXIT.ok;
}

// ── op ───────────────────────────────────────────────────────────────────────

async function op(client: OpClient, io: CliIo, name: string, json: string | undefined, options: CallOptions) {
  let input: unknown = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json);
    } catch {
      return usage(`The input of ${name} is not JSON: ${json}`);
    }
  }
  const answer = await client.call(name, input, options);
  if (answer.ok && "stream" in answer) {
    await pipe(answer.stream, io.write);
    return EXIT.ok;
  }
  io.out(JSON.stringify(dataOf(client, name, answer), null, 2));
  return EXIT.ok;
}

// ── main ─────────────────────────────────────────────────────────────────────

const OPTIONS = {
  dir: { type: "string" },
  server: { type: "string" },
  app: { type: "string" },
  plugin: { type: "string" },
  live: { type: "boolean" },
  tail: { type: "string" },
  card: { type: "string" },
  hostname: { type: "string" },
  passkey: { type: "boolean" },
  body: { type: "string" },
  port: { type: "string" },
  env: { type: "string", multiple: true },
  check: { type: "boolean" },
} as const;

/** Runs one CLI command. Never throws a `CliError`: it prints it and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      return usage(errorText(error));
    }
    const { values, positionals } = parsed;
    const [command, ...rest] = positionals;
    const dir = resolve(io.cwd, values.dir ?? ".");
    if (command === "check") {
      const apps = loadApps(dir);
      for (const [key, app] of Object.entries(apps))
        io.out(`${key}: ${pluginKindOf(app)} → ${cardOf(key, app)}`);
      return EXIT.ok;
    }
    if (command === "try") {
      const port = values.port === undefined ? null : Number(values.port);
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))
        return usage("--port takes a number from 1 to 65535.");
      const ok = await tryApp(
        loadApps(dir),
        { dir, app: values.app ?? null, port, env: values.env ?? [], check: values.check ?? false },
        io,
        io.tryDeps ?? nodeTryDeps(),
      );
      return ok ? EXIT.ok : EXIT.failed;
    }
    if (command === undefined || !["deploy", "logs", "share", "op"].includes(command)) {
      io.err(USAGE);
      return command === undefined ? EXIT.ok : EXIT.usage;
    }
    const server = values.server ?? io.env["KITSHN_SERVER"] ?? "";
    if (!URL.canParse(server)) return usage("Name the kitshn server with --server or KITSHN_SERVER.");
    const fetcher = io.fetch ?? fetch;
    const client = opClient(server, io.credentials ?? credentials(server, io.env, fetcher), fetcher);
    const required = (name: "card" | "hostname") => values[name] ?? usage(`${command} needs --${name}.`);
    switch (command) {
      case "deploy":
        return await deploy(client, io, dir, values.app ?? null);
      case "logs": {
        const cardId = rest[0] ?? usage("logs needs a card id.");
        const tail = Number(values.tail ?? "200");
        if (!Number.isInteger(tail) || tail < 1 || tail > 5000)
          return usage("--tail takes a number from 1 to 5000.");
        return await logs(
          client,
          io,
          cardId,
          kindOfCard(dir, cardId, values.plugin),
          values.live ?? false,
          tail,
        );
      }
      case "share":
        return await share(
          client,
          io,
          rest[0] ?? usage("share needs a file or localhost:<port>."),
          required("card"),
          required("hostname"),
        );
      default: {
        const name = rest[0] ?? usage("op needs an op name, such as card.move.");
        const body = values.body === undefined ? undefined : await openAsBlob(resolve(io.cwd, values.body));
        return await op(client, io, name, rest[1], {
          passkey: values.passkey ?? false,
          ...(body === undefined ? {} : { body }),
        });
      }
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    io.err(`kitshn: ${error.message}`);
    return error instanceof UsageError ? EXIT.usage : error instanceof AskedError ? EXIT.asked : EXIT.failed;
  }
}
