// The v3 CLI: `check`, `types`, `deploy`, `logs`, `share`, `try`, `op`, `tool`, `mcp`, `vault`, `clip`, `paste`, `git-cred`, `send`, `ssh-agent`, `login` and the remote commands of
// remote.ts. Every command but `check`, `types` and `try` calls `/op/<plugin>.<op>` (or `/deploy/op/<plugin>.<op>` for GitHub Actions OIDC), the
// same endpoint as the UI and `/mcp`.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  openAsBlob,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { COMMIT_SHA, type ComposeOpOutput } from "@kitshn/core/client";
import { Option, Schema } from "effect";
import { type Artifact, artifactFolder, artifactsByApp } from "../artifacts.ts";
import { type AssetSession, uploadAssets } from "../assets.ts";
import { bundleWorker, insideRepo, runBuild } from "../build.ts";
import { CliError, errorText, fail } from "../cli-error.ts";
import { contentType } from "../media.ts";
import { isHiddenName } from "../names.ts";
import { deployOrder, missingNeeds, type AppResult } from "../recipe.ts";
import { credentials, opClient, type CallOptions, type OpClient } from "./client.ts";
import { AskedError, EXIT, UsageError, callData, dataOf, isRecord, usage, type CliIo } from "./common.ts";
import { localEnvValue } from "./env.ts";
import { RECIPE_FILE } from "./evaluate.ts";
import { cloudflaredLogin, systemStore } from "./login.ts";
import {
  check,
  contextZones,
  deployContext,
  envSummary,
  loadRecipe,
  offlineZones,
  snapshotOf,
  types,
  warnUntrusted,
  type LoadedRecipe,
} from "./recipe-cli.ts";
import * as remote from "./remote.ts";
import { stats, windowOf } from "./stats.ts";
import {
  ENSURED_FIELDS,
  FIELD_TARGETS,
  PLUGIN_KIND,
  cardOf,
  isEnsuredField,
  type EnsuredField,
  hostnamesOf,
  pluginFieldOf,
  pluginKindOf,
  validateRecipe,
  type App,
} from "./recipe.ts";
import { StoredRecipe } from "./context.ts";
import { portOf, shareEphemeral } from "./share.ts";
import { nodeTryDeps, tryApp } from "./try.ts";
import { gitCred } from "./git-cred.ts";
import { mcpStdio } from "./mcp-stdio.ts";
import { syncRun } from "./sync-run.ts";
import { toolArguments, toolCall, toolList, type McpTarget } from "./tool.ts";
import { send } from "./send.ts";
import { clip, paste, systemClipboard } from "./clip.ts";
import { isLocalSshAgent, sshAgentCommand } from "./ssh-agent.ts";
import { vault } from "./vault.ts";

export { EXIT, isLocalSshAgent, type CliIo };

export const USAGE = `kitshn check [--dir <app>] [--server <url>]     run and check kitshn.recipe.ts; with --server, also
                                               its plugin configs, env values and the stored recipe
kitshn types [--dir <app>] [--server <url>]     write kitshn-env.d.ts for the editor; with --server, with
                                               the Rooms, Members, store keys and plugins of that kitshn
kitshn deploy [--dir <app>] [--app <key>]      deploy each app with its plugin's deploy op
kitshn restart <card> [--service <name>]       restart the running containers of a Compose app
kitshn rollback <card> [--release <tag>] [--dir <app>]
                                               start a release that the machine keeps (default: the one
                                               before the active release), with no rebuild
kitshn redeploy <card> [--rebuild]             deploy an app again with its current store values: on its
                                               machine, through its GitHub workflow, or print the command
kitshn logs <card> [--plugin <kind>] [--live] [--tail <n>] [--dir <app>]
                                               the logs of a card: <plugin>.logs, or <plugin>.logs_live
kitshn share <file|localhost:<port>> --card <id> --hostname <name>
                                               publish a file, or share a local port, and print its address
kitshn share <port> [--ttl <dur>] [--machine <name>] [--room <room>] [--hostname <name>] [--public]
                                               share a local port until Ctrl-C or --ttl (default 1h) on a
                                               temporary card, then delete it; --public lets anyone open it
kitshn try [--dir <app>] [--app <key>] [--port <n>] [--env KEY=VALUE]... [--check] [--server <url>]
                                               run one compose, cf-app or site app on 127.0.0.1, with env
                                               values from .env.local and --env; --check stops after the route check
kitshn op <name> [<json input> | --input <file|->] [--passkey] [--body <file>] [--intent <text>]
                                               call any kernel or plugin op; --input reads the JSON input
                                               from a file, or from stdin with -; --intent tells the
                                               approver why, if the call waits for approval
kitshn tool list [--json]                      the MCP tools of kitshn (/mcp tools/list), one per line
kitshn tool call <tool> [<json> | --input <file|->] [--arg key=value]... [--intent <text>] [--json]
                                               call one MCP tool; each --arg sets one argument (a JSON
                                               literal, else text) over the JSON input
kitshn mcp                                     a stdio MCP server for an MCP client: it sends each JSON-RPC
                                               line of stdin to /mcp and prints each answer on stdout
kitshn run <machine> [-n] [--cwd <dir>] [--env K=V]... [--secrets <store>]... [--detach] [--notify]
           [--json [--timeout <s>]] -- <command...>
                                               run a command with stdin, stdout, stderr and its exit code;
                                               --json waits on kitshn and prints the result, with no stdin
kitshn run <machine> --sync [--dir <path>] [--out <path>]... [--cwd <subdir>] -- <command...>
                                               send the folder (the files that git shows, else all but
                                               .git and node_modules) to a scratch folder on the machine,
                                               run the command there, copy each --out path back, and
                                               delete the scratch folder
kitshn do <card> <action> [<param>=<value>]... [--secrets <store>]... [--stdin] [--detach] [--notify]
          [--json [--timeout <s>]]             run an Action of a card
kitshn ssh [<user>@]<machine> [--user <name>] [-- <command...>]
                                               OpenSSH with a short-lived certificate, through kitshn
kitshn forward <machine> <port>[:<local>]      forward a TCP port of a machine to localhost
kitshn connect <port card> [--port <local>]    connect to a port card on localhost
kitshn cp <from> <to>                          copy a file or folder into the folder <to>; one side is
                                               <machine>:<path>
kitshn send <path> <machine> [--name <file>] [--offline [--ttl <dur>]]
                                               send one file into ~/Downloads/kitshn-inbox of a machine that
                                               is online (op beam.send), with a desktop notification there;
                                               --offline queues it in kitshn (op files.drop_offline, at most
                                               100 MiB) until the machine connects, for --ttl (default 7d,
                                               1h to 14d)
kitshn ssh-agent --target <machine> [--socket <path>] [--ask-timeout <s>] [--env] [-- <command...>]
                                               an SSH agent whose keys stay on <machine>: each signature is
                                               op ssh-agent.sign there, after its Ask; with -- <command>, the
                                               command gets SSH_AUTH_SOCK; --env prints it for a shell
kitshn ssh-agent init [--data <dir>] [--comment <label>] [--force]
                                               make the Ed25519 key that this machine's daemon signs with
kitshn ssh-agent list [--target <machine>] [--json]
                                               the keys of <machine>, or the key of this machine
kitshn stats <card> [--window 1h|6h|24h] [--kind place|compose] [--json]
                                               the CPU, memory and disk of a machine, or the CPU, memory,
                                               health and preview cap of a Compose app; default 6h
kitshn jobs <card> [<jobId>] [--json]          the Jobs of a card or machine, or one Job
kitshn jobs logs|attach|stop <card> <jobId> [--follow] [--stdin]
                                               read the output of a Job, attach to it, or stop it
kitshn asks [--json]                           your pending Asks and the Asks that you answer
kitshn asks wait <askId|link> [--timeout <s>]  wait for an Ask: exit 0 approved, 1 denied, 3 still waiting
kitshn vault list [<store>]                    the stores that you see, or the key names of one store
kitshn vault run <store>[,<store>...] -- <command...>
                                               run a command with the keys of the stores in its env (a later
                                               store wins a key); writes nothing to disk
kitshn vault get <store> <KEY>                 print one value as it is, with no newline
kitshn vault set <store> <KEY> [--raw]         set a key from stdin only (one trailing newline is cut
                                               unless --raw); vault delete <store> <KEY> deletes one
kitshn clip [--ttl <dur>] [--once] [--to <machine> | --card <id>] [--json]
                                               put stdin, or the clipboard of this computer, in kitshn's
                                               memory for up to --ttl (default 2m, 5s to 15m) so every
                                               device of yours reads it; --to a machine's clipboard;
                                               --once: gone after the first paste; clip --clear deletes it
kitshn paste [--from <machine> | --card <id>] [--clear] [--copy|-c] [--json]
                                               print that clipboard's exact text with no newline; --clear
                                               deletes it after; --copy also puts it on this computer's
                                               clipboard; exits 1 when it is empty or expired
kitshn git-cred [--write] get                  a git credential helper: a short-lived token of the repo card of
                                               a GitHub repo (read, or write with --write). Set it up with
                                               git config --global credential.https://github.com.helper '!kitshn git-cred'
                                               and git config --global credential.https://github.com.useHttpPath true
kitshn login [--passkey]                       log in as a person in the browser (needs cloudflared)
Every command but check, types and try needs --server or KITSHN_SERVER, and KITSHN_TOKEN=<client id>:<secret>, a GitHub
Actions OIDC token or kitshn login. Each --intent tells the approver why. An op that waits for approval prints its
/ask link and exits 3: run it again once approved. run, ssh and cp exit with the remote code, and 255 for a failure
of kitshn itself.`;

// ── deploy ───────────────────────────────────────────────────────────────────

/** Maximum source archive size (under Cloudflare's 100 MB request body limit). */
const MAX_ARCHIVE = 95 * 1024 * 1024;
/** Transient status poll misses tolerated before failing a Compose deploy. */
const STATUS_MISSES = 10;
/** Legacy infrastructure and CLI-reserved KITSHN_* names that must never reach app environments. */
const INFRASTRUCTURE = new Set([
  "SSH_KEY",
  "VPS_HOST",
  "SSH_KNOWN_HOSTS",
  "TOKEN",
  "SERVER",
  "ATTEST",
  "ATTEST_FILE",
  "PARAMS_JSON",
  "ARTIFACT_PATH",
  "ARTIFACTS",
  "ARTIFACT_DIR",
  "PLUGINS_SOCKET",
]);

interface DeployParams {
  /** `KITSHN_<NAME>` as `<NAME>`; a secret overrides a variable with the same name. */
  readonly values: Record<string, string>;
  /** The raw secrets, which the compiled recipe must not hold. */
  readonly secrets: Record<string, string>;
}

/**
 * Reads `KITSHN_<NAME>` GitHub secrets and variables from `$KITSHN_PARAMS_JSON` (written by the workflow) and removes
 * the file before the recipe or any build command runs.
 */
function readDeployParams(env: Readonly<Record<string, string | undefined>>): DeployParams {
  const file = env["KITSHN_PARAMS_JSON"];
  delete process.env["KITSHN_PARAMS_JSON"];
  if (!file) return { values: {}, secrets: {} };
  if (!existsSync(file)) fail(`the params file ${file} is missing; the workflow and the CLI do not match.`);
  const text = readFileSync(file, "utf8");
  rmSync(file, { force: true });
  const parsed = JSON.parse(text) as {
    secrets?: Record<string, unknown>;
    vars?: Record<string, unknown>;
  };
  const values: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.secrets ?? {}))
    if (typeof value === "string") secrets[key] = value;
  for (const source of [parsed.vars ?? {}, parsed.secrets ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      if (!key.startsWith("KITSHN_") || typeof value !== "string") continue;
      const name = key.slice("KITSHN_".length);
      if (name === "" || !/^[A-Z0-9_]+$/.test(name) || INFRASTRUCTURE.has(name)) continue;
      values[name] = value;
    }
  }
  return { values, secrets };
}

interface GithubRunContext {
  readonly eventName: string | null;
  readonly ref: string | null;
  readonly defaultBranch: string;
  readonly pr: number | null;
  readonly action: string | null;
}

function readGithubContext(env: Readonly<Record<string, string | undefined>>): GithubRunContext {
  const eventName = env["GITHUB_EVENT_NAME"] ?? null;
  const ref = env["GITHUB_REF"] ?? null;
  const eventPath = env["GITHUB_EVENT_PATH"];
  let defaultBranch = "main";
  let pr: number | null = null;
  let action: string | null = null;
  if (eventPath && existsSync(eventPath)) {
    const payload = JSON.parse(readFileSync(eventPath, "utf8")) as {
      action?: string;
      pull_request?: { number?: number };
      repository?: { default_branch?: string };
    };
    if (typeof payload.repository?.default_branch === "string" && payload.repository.default_branch !== "")
      defaultBranch = payload.repository.default_branch;
    if (typeof payload.action === "string") action = payload.action;
    if (typeof payload.pull_request?.number === "number" && payload.pull_request.number > 0)
      pr = payload.pull_request.number;
  }
  return { eventName, ref, defaultBranch, pr, action };
}

/** Deterministic preview card id matching the Worker's `previewCardId`. */
function previewCardIdOf(prodCardId: string, pr: number): string {
  const base = prodCardId.endsWith("-prod") ? prodCardId.slice(0, -"-prod".length) : prodCardId;
  return `${base}-pr-${pr}`;
}

interface AppEnv {
  /** Every variable of the app: params, store bags, then the typed env. */
  readonly values: Record<string, string>;
  /** The keys of `values` that are secrets, which a Worker gets as secret bindings. */
  readonly secretKeys: ReadonlySet<string>;
}

/**
 * The env of an app on its card (K-808): `stores.env` resolves the typed keys on the server through the stores that
 * the map binds to the card, and a key that no store gives falls back to its `KITSHN_<KEY>` param, checked with the
 * same rules. The `stores` bags and the params come first, so a typed key wins.
 */
async function appEnv(
  client: OpClient,
  app: App,
  cardId: string,
  preview: boolean,
  params: Readonly<Record<string, string>>,
): Promise<AppEnv> {
  const bags = await storeValues(client, app, preview);
  const env = app.env ?? {};
  if (Object.keys(env).length === 0) return { values: { ...params, ...bags }, secretKeys: new Set() };
  const data = (await callData(client, "stores.env", {
    cardId,
    env,
    previewStores: app.previews?.stores ?? {},
  })) as {
    values?: Record<string, string>;
    missing?: string[];
    problems?: { key: string; message: string }[];
  };
  const values: Record<string, string> = { ...params, ...bags, ...data.values };
  const problems = (data.problems ?? []).map((each) => `${each.key} ${each.message}`);
  for (const key of data.missing ?? []) {
    const spec = env[key];
    if (spec === undefined) continue;
    const local = localEnvValue(spec, params[key], preview);
    if ("problem" in local) problems.push(`${key} ${local.problem}`);
    else if (local.value !== null) values[key] = local.value;
  }
  if (preview) {
    // A preview never falls back to a production `KITSHN_<KEY>` param when the recipe blocks or requires an override.
    const fromStores = data.values ?? {};
    for (const [key, spec] of Object.entries(env)) {
      if (spec.kind === "literal") continue;
      if (spec.preview === "block") delete values[key];
      else if (spec.kind === "secret" && spec.preview === "override" && !Object.hasOwn(fromStores, key))
        delete values[key];
    }
  }
  if (problems.length > 0)
    return fail(
      `the env of ${cardId} is not ready: ${problems.join("; ")}. Set the keys in a store bound to the card, or as KITSHN_<KEY> secrets.`,
    );
  const secretKeys = new Set(
    Object.entries(env).flatMap(([key, spec]) => (spec.kind === "secret" ? [key] : [])),
  );
  return { values, secretKeys };
}

/** Every key of the `stores` bags of an app. In a pull request run, `previews.stores` swaps or drops a store. */
async function storeValues(client: OpClient, app: App, preview: boolean): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  const from = new Map<string, string>();
  for (const store of app.stores ?? []) {
    const swap = app.previews?.stores ?? {};
    const cardId = preview && Object.hasOwn(swap, store) ? swap[store]! : store;
    if (cardId === null) continue;
    const data = await callData(client, "stores.inject", { cardId, keys: null });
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

const composeNeedsBuild = (compose: NonNullable<App["compose"]>, text: string) =>
  compose.build === true || (compose.build !== false && /^\s*build\s*:/m.test(text));

/** The commit that a deploy ships, for its release record: `GITHUB_SHA`, else `git rev-parse HEAD`, else none. */
function commitOf(dir: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  let sha = env["GITHUB_SHA"];
  if (sha === undefined)
    try {
      sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return undefined;
    }
  return COMMIT_SHA.test(sha) ? sha : undefined;
}

/** What a Compose deploy sends besides its app (#384): how it switches, its health check and its commit. */
const releaseFields = (compose: NonNullable<App["compose"]>, commit: string | undefined) => ({
  ...(compose.strategy === undefined ? {} : { strategy: compose.strategy }),
  ...(compose.healthcheck === undefined ? {} : { healthcheck: compose.healthcheck }),
  ...(commit === undefined ? {} : { commit }),
});

/** Prepares an assets folder from a build artifact (when passed by the workflow) before upload. */
function prepareArtifact(
  dir: string,
  key: string,
  label: string,
  folderPath: string,
  hasBuild: boolean,
  artifact: Artifact | null,
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
) {
  if (artifact === null) return;
  const output = resolve(dir, folderPath);
  const artifactPath = artifact.path;
  if (artifactPath && (artifactPath.startsWith("/") || artifactPath.split("/").includes("..")))
    fail(`the artifact path ${artifactPath} must be a folder inside the repo.`);
  if (artifactPath && resolve(dir, artifactPath) !== output)
    fail(
      `the artifact went to ${artifactPath}, but the assets folder of the recipe is ${folderPath}. Make them the same folder.`,
    );
  if (artifact.from) {
    const named = Object.keys(JSON.parse(env["KITSHN_ARTIFACTS"] ?? "{}") as object).length;
    const folder =
      artifactFolder({ ...artifact, from: artifact.from }, named, existsSync) ??
      fail(`the artifact of ${key} was not downloaded; check its name.`);
    if (folder !== artifact.from)
      io.err(`kitshn: ${label}taking the single downloaded artifact into ${folderPath}.`);
    cpSync(folder, output, { recursive: true });
  }
  if (artifactPath && hasBuild)
    io.err(
      "kitshn: warning: the recipe builds too, over the artifact; an app with its own build job names no build.",
    );
}

/** The cap of a preview deploy, as the recipe writes it; empty for production. */
type PreviewLimitsField = { readonly previewLimits?: NonNullable<NonNullable<App["previews"]>["limits"]> };

async function deployComposeBundle(
  client: OpClient,
  dir: string,
  cardId: string,
  key: string,
  environment: string,
  compose: NonNullable<App["compose"]>,
  hostnames: readonly string[],
  env: Record<string, string>,
  dump: { readonly service: string; readonly command: readonly string[] } | null,
  actions: NonNullable<App["actions"]>,
  previewLimits: PreviewLimitsField,
  io: CliIo,
  commit: string | undefined,
): Promise<string[]> {
  const archive = execFileSync(
    "tar",
    ["-czf", "-", "--exclude=node_modules", "--exclude=.env.local", "-C", dir, "."],
    {
      maxBuffer: MAX_ARCHIVE + 1,
    },
  );
  if (archive.length > MAX_ARCHIVE) fail("the source archive is larger than 95 MB.");
  io.err(`kitshn: sending source bundle (${Math.round(archive.length / 1024)} KB) for ${cardId}...`);
  const uploaded = dataOf(client, "bundle", await client.uploadBundle(cardId, new Blob([archive]))) as {
    bundleId?: string;
  };
  if (typeof uploaded.bundleId !== "string" || uploaded.bundleId === "")
    fail("bundle upload returned no bundleId.");
  const started = (await callData(client, "deploy.compose_start", {
    cardId,
    bundleId: uploaded.bundleId,
    file: compose.file,
    hostnames: [...hostnames],
    port: compose.port ?? null,
    environment,
    recipeKey: key,
    env,
    dump,
    actions,
    ...previewLimits,
    ...releaseFields(compose, commit),
  })) as { jobId: string; machine: string };
  io.err(`kitshn: building and starting ${cardId} on ${started.machine} (job ${started.jobId})...`);
  let offset = 0;
  let misses = 0;
  const until = Date.now() + 38 * 60_000;
  for (;;) {
    if (Date.now() > until) fail("the compose deploy did not finish within 38 minutes.");
    await new Promise((done) => setTimeout(done, 3000));
    let status: { state: string; output: string; offset?: number } | null = null;
    try {
      status = (await callData(client, "deploy.job_status", {
        cardId,
        jobId: started.jobId,
        since: offset,
      })) as { state: string; output: string; offset?: number };
      misses = 0;
    } catch (error) {
      misses++;
      if (misses >= STATUS_MISSES) throw error;
      io.err(`kitshn: status poll failed (${errorText(error)}); retrying.`);
      continue;
    }
    if (status.output.length > 0) {
      io.write(new TextEncoder().encode(status.output));
    }
    if (typeof status.offset === "number" && status.offset > offset) {
      offset = status.offset;
    } else if (status.output.length > 0) {
      offset += status.output.length;
    }
    if (status.state === "succeeded") break;
    if (status.state === "failed") fail(`compose deploy failed (job ${started.jobId}).`);
  }
  return hostnames.map((h) => `https://${h}`);
}

/**
 * The production card of a `compose` or `cf-app` app without `card`. `deploy.ensure_card` finds the card of this repo
 * and key, or asks the Owner to create it (an Ask whose `/ask` page offers the machines that match `runsOn`).
 */
async function ensureCard(
  client: OpClient,
  key: string,
  field: EnsuredField,
  app: App,
  io: CliIo,
): Promise<string> {
  const inActions = io.env["GITHUB_ACTIONS"] === "true";
  const hostname = field === "compose" ? app.compose!.hostname : app["cf-app"]!.hostname;
  const answer = await client.call("deploy.ensure_card", {
    key,
    kind: ENSURED_FIELDS[field],
    hostnames: hostname === undefined ? [] : [...hostnamesOf(hostname)],
    cardId: null,
    ...(field === "compose" ? { runsOn: [...(app.compose!.runsOn ?? ["docker"])] } : {}),
    suggest: app.suggest ?? null,
    envSummary: envSummary(app),
  });
  // Outside GitHub Actions the token names no repo, so the Worker cannot find the card of this repo and key.
  if (!inActions && !answer.ok && "error" in answer && answer.error.code === "invalid")
    return fail(
      `deploy.ensure_card: ${answer.error.message} (invalid). kitshn finds the card of an app without card only in a GitHub Actions run; set card in ${RECIPE_FILE} for a deploy from elsewhere.`,
    );
  const data = dataOf(client, "deploy.ensure_card", answer);
  if (!isRecord(data) || typeof data["cardId"] !== "string" || data["cardId"] === "")
    return fail("deploy.ensure_card returned no cardId.");
  printSkipped(io, key, data["skipped"]);
  return data["cardId"];
}

/** The parts of a `suggest` that kitshn did not make, so the owner can make them on the map. */
function printSkipped(io: CliIo, key: string, skipped: unknown) {
  for (const line of Array.isArray(skipped) ? skipped : [])
    io.err(`kitshn: ${key}: suggest: not made: ${String(line)}.`);
}

/** Deploys one app with its plugin's deploy op. Returns its production card and the lines to print, or null when skipped. */
async function deployApp(
  client: OpClient,
  dir: string,
  key: string,
  label: string,
  app: App,
  gh: GithubRunContext,
  deployParams: Readonly<Record<string, string>>,
  artifact: Artifact | null,
  io: CliIo,
): Promise<{ readonly cardId: string; readonly prodCardId: string; readonly lines: string[] } | null> {
  const field = pluginFieldOf(app);
  const backup = app.backup ?? null;
  const preview = gh.eventName === "pull_request";

  // Branch filter for push events in GitHub Actions.
  if (gh.eventName === "push" && gh.ref !== null) {
    const branch = app.branch ?? gh.defaultBranch;
    if (gh.ref !== `refs/heads/${branch}`) {
      io.out(`kitshn: ${label}skipped (${gh.ref} does not match branch ${branch}).`);
      return null;
    }
  }

  const pr = preview ? gh.pr : null;
  const previewPattern = app.previews?.hostname;
  if (preview) {
    if (pr === null)
      return fail(
        "pull_request run has no pull request number in GITHUB_EVENT_PATH; refusing to deploy to production.",
      );
    if (previewPattern === undefined) {
      io.out(`kitshn: ${label}skipped (the recipe sets no previews for it).`);
      return null;
    }
  }

  const ownCardId = cardOf(key, app);
  const prodCardId =
    ownCardId ??
    (isEnsuredField(field)
      ? await ensureCard(client, key, field, app, io)
      : fail(`unreachable: ${key} has no card.`));
  let targetCardId = prodCardId;
  const done = (lines: string[]) => ({ cardId: targetCardId, prodCardId, lines });
  let environment = "prod";
  let previewHostname: string | null = null;

  if (pr !== null && previewPattern !== undefined) {
    previewHostname = previewPattern.replaceAll("{pr}", String(pr));
    environment = `pr-${pr}`;
    if (gh.action === "closed") {
      const previewId = previewCardIdOf(prodCardId, pr);
      if (field === "compose") {
        const rm = await client.call("compose.remove", { cardId: previewId, volumes: true });
        if (!rm.ok && !("error" in rm && rm.error.code === "not-found")) dataOf(client, "compose.remove", rm);
      } else if (field === "cf-app") {
        const td = await client.call("cf-app.teardown", { cardId: previewId });
        if (!td.ok && !("error" in td && td.error.code === "not-found"))
          dataOf(client, "cf-app.teardown", td);
      }
      await callData(client, "deploy.preview_remove", { cardId: prodCardId, pr });
      return done([`removed preview pr-${pr} (${previewId})`]);
    }
    const ensured = (await callData(client, "deploy.preview_ensure", {
      cardId: prodCardId,
      pr,
      hostname: previewHostname,
      suggest: app.previews?.suggest ?? null,
    })) as { cardId: string; skipped?: unknown };
    printSkipped(io, key, ensured.skipped);
    targetCardId = ensured.cardId;
  }

  switch (field) {
    case "compose": {
      const compose = app.compose!;
      const env = (await appEnv(client, app, targetCardId, preview, deployParams)).values;
      const hostnames = previewHostname !== null ? [previewHostname] : hostnamesOf(compose.hostname);
      const dump = backup?.dump && backup.service ? { service: backup.service, command: backup.dump } : null;
      // Always sent, so an Action that the recipe drops leaves the card body too.
      const actions = app.actions ?? {};
      const text = readRepoFile(dir, compose.file);
      // K-906: only a preview sends its cap; the Worker forwards it only for a preview card too.
      const limits = app.previews?.limits;
      const previewLimits: PreviewLimitsField =
        previewHostname !== null && limits !== undefined ? { previewLimits: limits } : {};
      const commit = commitOf(dir, io.env);
      if (composeNeedsBuild(compose, text)) {
        return done(
          await deployComposeBundle(
            client,
            dir,
            targetCardId,
            key,
            environment,
            compose,
            hostnames,
            env,
            dump,
            actions,
            previewLimits,
            io,
            commit,
          ),
        );
      }
      const deployed = await callData(client, FIELD_TARGETS.compose.deploy, {
        cardId: targetCardId,
        compose: text,
        env,
        recipeKey: key,
        environment,
        hostname: hostnames[0]!,
        ...(hostnames.length > 1 ? { hostnames: [...hostnames] } : {}),
        port: compose.port ?? null,
        dump,
        actions,
        ...previewLimits,
        ...releaseFields(compose, commit),
      });
      // K-906: the daemon says when the previews do not share one cap (`compose-divided`).
      if (isRecord(deployed) && typeof deployed["warning"] === "string")
        io.err(`kitshn: warning: ${deployed["warning"]}`);
      return done(hostnames.map((h) => `https://${h}`));
    }
    case "cf-app": {
      const cfApp = app["cf-app"]!;
      const isStaticOnly = cfApp.main === undefined;
      if (cfApp.assets !== undefined) {
        prepareArtifact(dir, key, label, cfApp.assets.folder, Boolean(cfApp.build), artifact, io.env, io);
      }
      let moduleCode: string | undefined;
      const shouldBundle =
        cfApp.main !== undefined &&
        (cfApp.main.endsWith(".ts") ||
          cfApp.main.endsWith(".tsx") ||
          cfApp.main.endsWith(".mts") ||
          cfApp.build !== undefined ||
          cfApp.assets !== undefined ||
          cfApp.durableObjects !== undefined ||
          cfApp.kv !== undefined);
      if (cfApp.main !== undefined) {
        if (shouldBundle) {
          const work = mkdtempSync(join(tmpdir(), "kitshn-worker-"));
          try {
            moduleCode = bundleWorker(
              dir,
              {
                main: cfApp.main,
                compatibilityDate: cfApp.compatibilityDate!,
                ...(cfApp.build === undefined ? {} : { build: cfApp.build }),
                ...(cfApp.durableObjects === undefined ? {} : { durableObjects: cfApp.durableObjects }),
              },
              work,
            ).module;
          } finally {
            rmSync(work, { recursive: true, force: true });
          }
        } else {
          moduleCode = readRepoFile(dir, cfApp.main);
        }
      } else if (cfApp.build !== undefined) {
        runBuild(dir, cfApp.build);
      }

      if ((cfApp.kv?.length ?? 0) > 0) {
        const storage = (await callData(client, "cf-app.storage", {
          cardId: targetCardId,
          kv: cfApp.kv,
        })) as { created?: string[] };
        for (const name of storage.created ?? []) io.err(`kitshn: ${label}created KV namespace ${name}.`);
      }

      const uploadedAssets =
        cfApp.assets === undefined
          ? null
          : await uploadAssets(
              insideRepo(dir, cfApp.assets.folder, "the assets folder"),
              async (manifest) =>
                (await callData(client, "cf-app.assets_session", {
                  cardId: targetCardId,
                  manifest,
                })) as AssetSession,
            );

      // A literal or a value of the env goes to the Worker as a plain var, a secret as a secret binding.
      const resolved = isStaticOnly ? null : await appEnv(client, app, targetCardId, preview, deployParams);
      const vars: Record<string, string> = {};
      const secrets: Record<string, string> = {};
      for (const [name, text] of Object.entries(resolved?.values ?? {})) {
        const spec = app.env?.[name];
        if (spec !== undefined && !resolved!.secretKeys.has(name)) vars[name] = text;
        else secrets[name] = text;
      }
      const hostnames =
        previewHostname !== null
          ? [previewHostname]
          : cfApp.hostname === undefined
            ? undefined
            : [...hostnamesOf(cfApp.hostname)];

      const payload: Record<string, unknown> = {
        cardId: targetCardId,
        ...(moduleCode === undefined ? {} : { module: moduleCode }),
        ...(cfApp.compatibilityDate === undefined ? {} : { compatibilityDate: cfApp.compatibilityDate }),
        ...(cfApp.compatibilityFlags === undefined ? {} : { compatibilityFlags: cfApp.compatibilityFlags }),
        ...(uploadedAssets === null
          ? {}
          : {
              assets: {
                jwt: uploadedAssets.jwt,
                ...(cfApp.assets?.runWorkerFirst === undefined
                  ? {}
                  : { runWorkerFirst: cfApp.assets.runWorkerFirst }),
                ...(uploadedAssets.headers === null ? {} : { headers: uploadedAssets.headers }),
                ...(uploadedAssets.redirects === null ? {} : { redirects: uploadedAssets.redirects }),
              },
            }),
        ...(cfApp.kv === undefined ? {} : { kv: cfApp.kv }),
        ...(cfApp.durableObjects === undefined ? {} : { durableObjects: cfApp.durableObjects }),
        ...(cfApp.crons === undefined ? {} : { crons: cfApp.crons }),
        ...(Object.keys(vars).length === 0 ? {} : { vars }),
        ...(Object.keys(secrets).length === 0 ? {} : { secrets }),
        ...(hostnames === undefined ? {} : { hostnames }),
      };

      const data = await callData(client, FIELD_TARGETS["cf-app"].deploy, payload);
      const script = isRecord(data) ? String(data["script"]) : "?";
      const urls = (hostnames ?? []).map((h) => `https://${h}`);
      return done([`Worker ${script}`, ...urls]);
    }
    case "site": {
      const folder = join(dir, app.site!.output);
      const paths = siteFiles(folder);
      if (paths.length === 0) return fail(`The site folder ${app.site!.output} has no files.`);
      for (const path of paths)
        await callData(
          client,
          FIELD_TARGETS.site.deploy,
          { cardId: targetCardId, path, contentType: contentType(path) },
          { body: await openAsBlob(join(folder, path)) },
        );
      // After the files, so the pages that use the runtime are there when it turns on. A recipe without Active Site
      // fields leaves the config of the card alone. An Ask exits 3 like any deploy op: the files stay published.
      const active = app.site!.active;
      if (active === undefined) return done([`${paths.length} file(s)`]);
      await callData(client, "site.configure", { cardId: targetCardId, active });
      return done([`${paths.length} file(s)`, "and its Active Site config"]);
    }
    case "file": {
      const path = app.file!.path;
      await callData(
        client,
        FIELD_TARGETS.file.deploy,
        { cardId: targetCardId, path: null, contentType: contentType(path) },
        { body: await openAsBlob(join(dir, path)) },
      );
      return done([path]);
    }
    case "ports": {
      const ports = app.ports!;
      const data = await callData(client, FIELD_TARGETS.ports.deploy, {
        cardId: targetCardId,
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
      return done([`${ports.protocol} ${ports.hostname}:${ports.port}`, JSON.stringify(data)]);
    }
    case "card-actions": {
      // Always sent, so an Action that the recipe drops leaves the card body too.
      const actions = app.actions ?? {};
      await callData(client, FIELD_TARGETS["card-actions"].deploy, { cardId: targetCardId, actions });
      const scheduled = Object.values(actions).filter((action) => action.schedule !== undefined).length;
      return done([`${Object.keys(actions).length} Action(s), ${scheduled} scheduled`]);
    }
    case "plugin": {
      const plugin = app.plugin!;
      const env = (await appEnv(client, app, targetCardId, preview, deployParams)).values;
      const data = await callData(client, `${plugin.kind}.deploy`, {
        cardId: targetCardId,
        config: plugin.config,
        env,
        backup,
      });
      return done([JSON.stringify(data)]);
    }
  }
}

/**
 * K-820: each app after the apps that it needs. An app that fails or waits for an Ask does not stop the others, but
 * the apps that need it do not deploy.
 */
async function deploy(client: OpClient, io: CliIo, dir: string, only: string | null): Promise<number> {
  // Before the recipe runs: the params file leaves the disk, so no repo code reads it.
  const deployParams = readDeployParams(io.env);
  const context = await deployContext(client);
  const loaded = loadRecipe(dir, io, contextZones(context, io), deployParams.secrets);
  const apps = loaded.apps;
  if (only !== null && !Object.hasOwn(apps, only)) return usage(`No app has the key ${only}.`);
  const ordered = deployOrder(apps);
  if ("error" in ordered) return fail(ordered.error);
  const gh = readGithubContext(io.env);
  const closing = gh.eventName === "pull_request" && gh.action === "closed";
  const artifacts = artifactsByApp(Object.keys(apps), io.env);
  if (!(artifacts instanceof Map)) return fail(artifacts.error);
  const order = closing ? [...ordered.order].reverse() : ordered.order;
  const results = new Map<string, AppResult>();
  const cards: Record<string, string> = {};
  /** An app waits for an Ask: it is not a failure, so the run exits 3 unless another app failed. */
  let failed = false;
  for (const key of order) {
    if (only !== null && key !== only) continue;
    const app = apps[key]!;
    const label = Object.keys(apps).length === 1 ? "" : `[${key}] `;
    const missing = only === null && !closing ? missingNeeds(app, results) : [];
    if (missing.length > 0) {
      io.err(
        `kitshn: ${label}not deployed, because it needs ${missing.join(", ")}, which did not deploy (K-820).`,
      );
      results.set(key, "skipped");
      continue;
    }
    try {
      const deployed = await deployApp(
        client,
        dir,
        key,
        label,
        app,
        gh,
        deployParams.values,
        artifacts.get(key) ?? null,
        io,
      );
      if (deployed !== null) {
        cards[key] = deployed.prodCardId;
        io.out(`kitshn: ${label}deployed ${deployed.cardId}: ${deployed.lines.join(" ")}`);
      }
      results.set(key, "done");
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      failed ||= !(error instanceof AskedError);
      io.err(`kitshn: ${label}${error.message}`);
      results.set(key, "failed");
    }
  }
  if (gh.eventName !== "pull_request" && Object.keys(cards).length > 0)
    await saveRecipe(client, io, loaded, cards);
  if (failed) return EXIT.failed;
  return [...results.values()].every((result) => result === "done") ? EXIT.ok : EXIT.asked;
}

/**
 * A production deploy stores its compiled recipe on the Worker (`deploy.recipe_save`), so the map, MCP and agents read
 * it without running repo code. A preview never stores one. A failure only warns: the apps are deployed.
 */
async function saveRecipe(client: OpClient, io: CliIo, loaded: LoadedRecipe, cards: Record<string, string>) {
  const answer = await client.call("deploy.recipe_save", snapshotOf(loaded, cards, io.env));
  if (!answer.ok)
    io.err(
      `kitshn: warning: the compiled recipe was not stored (${"error" in answer ? answer.error.message : "it waits for approval"}).`,
    );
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

async function logs(target: remote.Remote, cardId: string, kind: string, live: boolean, tail: number) {
  if (live) return remote.logsLive(target, kind, cardId, (url) => followSocket(url, target.io, undefined));
  printLogs(
    target.io,
    await callData(target.client, `${kind}.logs`, logsInput(kind, cardId, tail, Date.now())),
  );
  return EXIT.ok;
}

/**
 * The plugin kind of a card: `--plugin`, else the app of the stored recipe that deploys to the card, else the app of
 * the recipe in `dir`. Only the last runs repo code, so it warns first about a repo whose owner kitshn does not trust.
 */
async function kindOfCard(
  client: OpClient,
  io: CliIo,
  dir: string,
  cardId: string,
  flag: string | undefined,
): Promise<string> {
  // The kind goes into the op path, so `card.delete#` must never reach /op/card.delete.
  if (flag !== undefined)
    return PLUGIN_KIND.test(flag)
      ? flag
      : usage(`--plugin takes a plugin kind, such as compose, not ${flag}.`);
  const answer = await client.call("deploy.recipe_read", { cardId });
  const stored = answer.ok ? Schema.decodeUnknownOption(StoredRecipe)(answer.data) : Option.none();
  if (Option.isSome(stored)) {
    const { cards, apps } = stored.value.current;
    const key = Object.keys(cards).find((each) => cards[each] === cardId);
    const app = key === undefined ? undefined : apps[key];
    if (key !== undefined && validateRecipe({ [key]: app }).length === 0) return pluginKindOf(app as App);
  }
  if (!existsSync(join(dir, RECIPE_FILE)))
    return usage(`Name the plugin of ${cardId} with --plugin, such as --plugin compose.`);
  await warnUntrusted(dir, io, await deployContext(client));
  const apps = loadRecipe(dir, io, offlineZones(io.env)).apps;
  const entry = Object.entries(apps).find(([key, app]) => cardOf(key, app) === cardId);
  if (entry === undefined)
    return usage(`No app of ${RECIPE_FILE} deploys to ${cardId}. Name it with --plugin.`);
  return pluginKindOf(entry[1]);
}

// ── restart, rollback, redeploy (#384) ───────────────────────────────────────

async function restart(client: OpClient, io: CliIo, cardId: string, service: string | undefined) {
  const data = (await callData(client, "compose.restart", {
    cardId,
    ...(service === undefined ? {} : { service }),
  })) as ComposeOpOutput<"compose.restart">;
  io.out(
    `kitshn: restarted ${service ?? "every service"} of ${cardId}${data.releaseTag === null ? "" : ` (release ${data.releaseTag})`}.`,
  );
  return EXIT.ok;
}

/**
 * Starts a release that the machine keeps. With the recipe of the app in `dir`, the CLI reads its env as a deploy does
 * (stores, then `KITSHN_<KEY>` params); else kitshn reads it from the stores that the caller may use.
 */
async function rollback(
  client: OpClient,
  io: CliIo,
  dir: string,
  cardId: string,
  release: string | undefined,
) {
  let env: Record<string, string> | undefined;
  if (existsSync(join(dir, RECIPE_FILE))) {
    const deployParams = readDeployParams(io.env);
    const loaded = loadRecipe(dir, io, contextZones(await deployContext(client), io), deployParams.secrets);
    const app = Object.entries(loaded.apps).find(([key, each]) => cardOf(key, each) === cardId)?.[1];
    if (app !== undefined) env = (await appEnv(client, app, cardId, false, deployParams.values)).values;
  }
  const data = (await callData(client, "compose.rollback", {
    cardId,
    ...(release === undefined ? {} : { releaseTag: release }),
    ...(env === undefined ? {} : { env }),
  })) as ComposeOpOutput<"compose.rollback">;
  io.out(
    `kitshn: ${cardId} runs release ${data.releaseTag}${data.commit === null ? "" : ` (commit ${data.commit.slice(0, 7)})`}, after ${data.previousReleaseTag ?? "none"}. Kept: ${data.retainedReleases.join(", ")}.`,
  );
  return EXIT.ok;
}

async function redeploy(client: OpClient, io: CliIo, cardId: string, rebuild: boolean) {
  const data = (await callData(client, "deploy.redeploy", {
    cardId,
    ...(rebuild ? { rebuild: true } : {}),
  })) as ComposeOpOutput<"deploy.redeploy">;
  switch (data.mode) {
    case "machine":
      io.out(
        `kitshn: ${cardId} runs release ${data.releaseTag} again with the current store values (job ${data.jobId}).`,
      );
      return EXIT.ok;
    case "github-dispatch":
      io.out(`kitshn: started kitshn.yml of ${data.repo} on ${data.branch}: ${data.url}`);
      return EXIT.ok;
    case "cli-required":
      io.out(`kitshn: kitshn cannot redeploy ${cardId} by itself. Run in its repo: ${data.command}`);
      return EXIT.failed;
  }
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

/** How much of an input that is not JSON a usage error shows: an `--input` file can be large. */
const SHOWN_INPUT_CHARS = 200;

/** The JSON text of `--input`: a file, or stdin for `-`. */
async function inputText(io: CliIo, from: string): Promise<string> {
  if (from === "") return usage("--input needs a file path, or - for stdin.");
  if (from !== "-") {
    const file = resolve(io.cwd, from);
    if (!existsSync(file) || !statSync(file).isFile())
      return usage(`The --input file ${file} does not exist.`);
    return readFileSync(file, "utf8");
  }
  if (io.stdin === undefined) return usage("--input - needs stdin, and this command has none.");
  return io.stdin();
}

async function op(client: OpClient, io: CliIo, name: string, json: string | undefined, options: CallOptions) {
  let input: unknown = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json);
    } catch {
      const shown = json.length > SHOWN_INPUT_CHARS ? `${json.slice(0, SHOWN_INPUT_CHARS)}…` : json;
      return usage(`The input of ${name} is not JSON: ${shown}`);
    }
  }
  io.out(JSON.stringify(dataOf(client, name, await client.call(name, input, options)), null, 2));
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
  input: { type: "string" },
  intent: { type: "string" },
  port: { type: "string" },
  env: { type: "string", multiple: true },
  check: { type: "boolean" },
  cwd: { type: "string" },
  secrets: { type: "string", multiple: true },
  "no-stdin": { type: "boolean", short: "n" },
  stdin: { type: "boolean" },
  detach: { type: "boolean" },
  notify: { type: "boolean" },
  json: { type: "boolean" },
  timeout: { type: "string" },
  user: { type: "string" },
  follow: { type: "boolean" },
  window: { type: "string" },
  kind: { type: "string" },
  service: { type: "string" },
  release: { type: "string" },
  rebuild: { type: "boolean" },
  ttl: { type: "string" },
  room: { type: "string" },
  machine: { type: "string" },
  public: { type: "boolean" },
  raw: { type: "boolean" },
  write: { type: "boolean" },
  sync: { type: "boolean" },
  out: { type: "string", multiple: true },
  arg: { type: "string", multiple: true },
  name: { type: "string" },
  to: { type: "string" },
  from: { type: "string" },
  once: { type: "boolean" },
  clear: { type: "boolean" },
  offline: { type: "boolean" },
  copy: { type: "boolean", short: "c" },
  help: { type: "boolean", short: "h" },
} as const;

/** The commands that call kitshn, so they need a server and credentials. `check`, `types` and `try` call one only with --server. */
export const SERVER_COMMANDS: ReadonlySet<string> = new Set([
  "deploy",
  "restart",
  "rollback",
  "redeploy",
  "logs",
  "share",
  "op",
  "tool",
  "mcp",
  "run",
  "do",
  "ssh",
  "forward",
  "connect",
  "cp",
  "send",
  "ssh-agent",
  "jobs",
  "stats",
  "asks",
  "vault",
  "clip",
  "paste",
  "git-cred",
  "login",
]);
/** Every command of `runCli`. */
export const COMMANDS: ReadonlySet<string> = new Set(["check", "types", "try", ...SERVER_COMMANDS]);
/** The commands that exit with the code of a remote command, so a failure of kitshn itself exits 255. */
const REMOTE_EXIT: ReadonlySet<string> = new Set(["run", "ssh", "cp"]);

/** `--env KEY=VALUE` flags as a record. */
function envOf(pairs: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const equals = pair.indexOf("=");
    if (equals < 1) return usage(`--env takes KEY=VALUE, not ${pair}.`);
    env[pair.slice(0, equals)] = pair.slice(equals + 1);
  }
  return env;
}

/** `--timeout <seconds>` in milliseconds, or null. */
function timeoutOf(value: string | undefined): number | null {
  if (value === undefined) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.round(seconds * 1000)
    : usage("--timeout takes seconds.");
}

/** The client of the kitshn at `--server` or `KITSHN_SERVER`, with the credentials of `io`. */
function serverOf(serverFlag: string | undefined, io: CliIo, call: CallOptions) {
  const server = serverFlag ?? io.env["KITSHN_SERVER"] ?? "";
  if (!URL.canParse(server)) return usage("Name the kitshn server with --server or KITSHN_SERVER.");
  const fetcher = io.fetch ?? fetch;
  const store = io.login ?? systemStore(io.env);
  const auth = io.credentials ?? credentials(server, io.env, fetcher, store);
  const target: remote.Remote = {
    client: opClient(server, auth, fetcher, call),
    io,
    fetch: fetcher,
    login: store,
  };
  return { server, fetcher, store, auth, target };
}

/** The command word of `argv`, read loosely: the first positional. */
const commandOf = (argv: readonly string[]) =>
  parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: false }).positionals[0];

/** Runs one CLI command. Never throws a `CliError`: it prints it and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  // The words after `--` are the remote command of `run` and `ssh`; kitshn reads none of their flags.
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const tail = split < 0 ? [] : argv.slice(split + 1);
  let command: string | undefined;
  try {
    // `ssh-agent` has flags of its own: its `--env` is a switch.
    if (commandOf(own) === "ssh-agent") {
      command = "ssh-agent";
      return await sshAgentCommand(own, tail, io, (server, call) => serverOf(server, io, call).target);
    }
    let parsed;
    try {
      parsed = parseArgs({ args: [...own], options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      return usage(errorText(error));
    }
    const { values, positionals } = parsed;
    const rest = positionals.slice(1);
    command = positionals[0];
    if (values.help === true) {
      // Do not let `-h` inside a remote command (e.g. `kitshn run box df -h` without `--`) silently print help and exit 0.
      if (command !== undefined && REMOTE_EXIT.has(command) && !own.includes("--help"))
        return usage("Pass -- before remote command flags (for example: kitshn run <machine> -- df -h).");
      io.out(USAGE);
      return EXIT.ok;
    }
    const dir = resolve(io.cwd, values.dir ?? ".");
    // `check`, `types` and `try` stay local unless --server names a kitshn; KITSHN_SERVER alone does not.
    const localClient = () => {
      if (values.server === undefined) return null;
      if (!URL.canParse(values.server)) return usage("--server takes the address of a kitshn.");
      const fetcher = io.fetch ?? fetch;
      return opClient(
        values.server,
        io.credentials ?? credentials(values.server, io.env, fetcher, io.login ?? systemStore(io.env)),
        fetcher,
      );
    };
    if (command === "check") return (await check(dir, io, localClient())) ? EXIT.ok : EXIT.failed;
    if (command === "types") {
      await types(dir, io, localClient());
      return EXIT.ok;
    }
    if (command === "try") {
      const port = values.port === undefined ? null : Number(values.port);
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))
        return usage("--port takes a number from 1 to 65535.");
      const client = localClient();
      if (client !== null) await warnUntrusted(dir, io, await deployContext(client));
      const ok = await tryApp(
        loadRecipe(dir, io, ["localhost"]).apps,
        { dir, app: values.app ?? null, port, env: values.env ?? [], check: values.check ?? false },
        io,
        io.tryDeps ?? nodeTryDeps(),
      );
      return ok ? EXIT.ok : EXIT.failed;
    }
    if (command === undefined || !SERVER_COMMANDS.has(command)) {
      io.err(USAGE);
      return command === undefined ? EXIT.ok : EXIT.usage;
    }
    // Every op of the command goes with its --passkey and --intent.
    const call: CallOptions = {
      passkey: values.passkey ?? false,
      ...(values.intent === undefined ? {} : { intent: values.intent }),
    };
    const { server, fetcher, store, auth, target } = serverOf(values.server, io, call);
    const client = target.client;
    if (command === "login")
      return await remote.login(
        server,
        io,
        fetcher,
        store,
        io.accessLogin ?? cloudflaredLogin,
        values.passkey ?? false,
      );
    const mcp: McpTarget = { server, credentials: auth, fetch: fetcher };
    const required = (name: "card" | "hostname") => values[name] ?? usage(`${command} needs --${name}.`);
    const flags: remote.RunFlags = {
      cwd: values.cwd ?? null,
      env: envOf(values.env ?? []),
      secrets: (values.secrets ?? []).flatMap((value) => value.split(",")).filter((value) => value !== ""),
      stdin: command === "do" ? (values.stdin ?? false) : !(values["no-stdin"] ?? false),
      detach: values.detach ?? false,
      notify: values.notify ?? false,
      json: values.json ?? false,
      timeoutMs: timeoutOf(values.timeout),
    };
    // The flags of clip and paste mean nothing elsewhere: `-c` in `kitshn run box sh -c ...` must not vanish silently.
    const clipFlag = (["to", "from", "once", "clear", "copy"] as const).find(
      (flag) => values[flag] !== undefined,
    );
    if (clipFlag !== undefined && command !== "clip" && command !== "paste")
      return usage(`--${clipFlag} goes with clip or paste, not ${command}.`);
    if (values.offline !== undefined && command !== "send")
      return usage(`--offline goes with send, not ${command}.`);
    if (values.out !== undefined && !(command === "run" && values.sync === true))
      return usage("--out goes with run --sync: it names a path to copy back from the scratch folder.");
    switch (command) {
      case "deploy":
        return await deploy(client, io, dir, values.app ?? null);
      case "restart":
        return await restart(client, io, rest[0] ?? usage("restart needs a card id."), values.service);
      case "rollback":
        return await rollback(client, io, dir, rest[0] ?? usage("rollback needs a card id."), values.release);
      case "redeploy":
        return await redeploy(
          client,
          io,
          rest[0] ?? usage("redeploy needs a card id."),
          values.rebuild ?? false,
        );
      case "logs": {
        const cardId = rest[0] ?? usage("logs needs a card id.");
        const tail = Number(values.tail ?? "200");
        if (!Number.isInteger(tail) || tail < 1 || tail > 5000)
          return usage("--tail takes a number from 1 to 5000.");
        const kind = await kindOfCard(client, io, dir, cardId, values.plugin);
        return await logs(target, cardId, kind, values.live ?? false, tail);
      }
      case "share": {
        const what = rest[0] ?? usage("share needs a file, a port or localhost:<port>.");
        const port = values.card === undefined ? portOf(what) : null;
        if (port === null) {
          if (
            values.ttl !== undefined ||
            values.public === true ||
            values.room !== undefined ||
            values.machine !== undefined
          )
            return usage("--ttl, --public, --room and --machine only work without --card.");
          return await share(client, io, what, required("card"), required("hostname"));
        }
        return await shareEphemeral(target, {
          port,
          ttl: values.ttl,
          room: values.room,
          machine: values.machine,
          hostname: values.hostname,
          public: values.public ?? false,
        });
      }
      case "vault":
        return await vault(target, rest, tail, values.raw ?? false);
      case "clip":
      case "paste": {
        if (rest.length > 0)
          return usage(`${command} takes no argument: pipe the text, or name a machine with --to.`);
        const misplaced = command === "clip" ? values.from : values.to;
        if (misplaced !== undefined)
          return usage(command === "clip" ? "clip takes --to, not --from." : "paste takes --from, not --to.");
        const local = io.localClipboard ?? systemClipboard(process.platform, io.env);
        const common = {
          card: values.card,
          clear: values.clear ?? false,
          json: values.json ?? false,
        };
        if (command === "paste")
          return await paste(target, { ...common, machine: values.from, copy: values.copy ?? false }, local);
        return await clip(
          target,
          { ...common, machine: values.to, ttl: values.ttl, once: values.once ?? false },
          local,
        );
      }
      case "git-cred":
        return await gitCred(target, rest[0], values.write ?? false);
      case "tool": {
        if (rest[0] === "list") return await toolList(mcp, io, values.json ?? false);
        if (rest[0] !== "call") return usage("tool takes list or call, such as kitshn tool call state.read.");
        const name = rest[1] ?? usage("tool call needs a tool name, such as state.read.");
        if (values.input !== undefined && rest[2] !== undefined)
          return usage("tool call takes its input as an argument or with --input, not both.");
        const json = values.input === undefined ? rest[2] : await inputText(io, values.input);
        return await toolCall(mcp, io, name, toolArguments(json, values.arg ?? []), {
          json: values.json ?? false,
          intent: values.intent,
        });
      }
      case "mcp":
        return await mcpStdio(mcp, io);
      case "run":
        if (values.sync === true)
          return await syncRun(
            target,
            rest[0] ?? usage("run needs a machine."),
            [...rest.slice(1), ...tail],
            flags,
            { dir, out: values.out ?? [] },
          );
        return await remote.run(
          target,
          rest[0] ?? usage("run needs a machine."),
          [...rest.slice(1), ...tail],
          flags,
        );
      case "do":
        return await remote.doAction(
          target,
          rest[0] ?? usage("do needs a card."),
          rest[1] ?? usage("do needs an Action name."),
          rest.slice(2),
          flags,
        );
      case "ssh":
        return await remote.ssh(target, rest[0] ?? usage("ssh needs a machine."), values.user ?? null, [
          ...rest.slice(1),
          ...tail,
        ]);
      case "forward":
        return await remote.forward(
          target,
          rest[0] ?? usage("forward needs a machine."),
          rest[1] ?? usage("forward needs a port, such as 8080 or 8080:9090."),
        );
      case "connect": {
        const local = values.port === undefined ? null : Number(values.port);
        if (local !== null && (!Number.isInteger(local) || local < 1 || local > 65535))
          return usage("--port takes a number from 1 to 65535.");
        return await remote.connect(target, rest[0] ?? usage("connect needs a port card."), local);
      }
      case "cp":
        return await remote.cp(
          target,
          rest[0] ?? usage("cp needs <from> and <to>."),
          rest[1] ?? usage("cp needs <from> and <to>."),
        );
      case "send":
        if (rest.length > 2) return usage("send takes one file and one machine.");
        return await send(
          target,
          rest[0] ?? usage("send needs a file and a machine."),
          rest[1] ?? usage("send needs a file and a machine."),
          { name: values.name, offline: values.offline ?? false, ttl: values.ttl },
        );
      case "jobs": {
        const sub = remote.isJobCommand(rest[0]) ? rest[0] : null;
        return await remote.jobs(target, sub, sub === null ? rest : rest.slice(1), {
          json: values.json ?? false,
          follow: values.follow ?? false,
          stdin: values.stdin ?? false,
        });
      }
      case "stats": {
        const name = rest[0] ?? usage("stats needs a machine or a Compose card.");
        const window = windowOf(values.window);
        const kind = values.kind;
        const target =
          kind === undefined
            ? await remote.statsTarget(client, name)
            : kind === "place" || kind === "compose"
              ? ({ cardId: name, kind } as const)
              : usage(`--kind takes place or compose, not ${kind}.`);
        return await stats(client, io, target, window, values.json ?? false);
      }
      case "asks": {
        if (rest[0] === undefined) return (await remote.asks(target, values.json ?? false)) ?? EXIT.ok;
        if (rest[0] !== "wait") return usage(`asks takes wait, not ${rest[0]}.`);
        return await remote.waitAsk(
          target,
          rest[1] ?? usage("asks wait needs an Ask id or its /ask link."),
          timeoutOf(values.timeout),
          values.json ?? false,
        );
      }
      default: {
        const name = rest[0] ?? usage("op needs an op name, such as card.move.");
        if (values.input !== undefined && rest[1] !== undefined)
          return usage("op takes its input as an argument or with --input, not both.");
        // `--body` takes a file path only, so the two flags never share stdin.
        if (values.input === "-" && values.body === "-")
          return usage("--input - reads stdin, so --body - cannot: give --body a file path.");
        const json = values.input === undefined ? rest[1] : await inputText(io, values.input);
        const body = values.body === undefined ? undefined : await openAsBlob(resolve(io.cwd, values.body));
        return await op(client, io, name, json, body === undefined ? {} : { body });
      }
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    io.err(`kitshn: ${error.message}`);
    if (error instanceof UsageError) return EXIT.usage;
    if (error instanceof AskedError) return EXIT.asked;
    return command !== undefined && REMOTE_EXIT.has(command) ? EXIT.remote : EXIT.failed;
  }
}
