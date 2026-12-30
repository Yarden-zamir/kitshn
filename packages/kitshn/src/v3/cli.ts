// The v3 CLI: `check`, `types`, `deploy`, `logs`, `publish`, `share`, `try`, `op`, `tool`, `mcp`, `vault`, `clip`, `paste`, `git-cred`, `send`, `ssh-agent`, `login` and the remote commands of
// remote.ts. Every command but `check`, `types`, `skill show`, `usage` and `try` calls `/op/<plugin>.<op>` (or `/deploy/op/<plugin>.<op>` for GitHub Actions OIDC), the
// same endpoint as the UI and `/mcp`.
import {
  CLOUDFLARE_PLANS,
  OVER_FREE_LIMIT,
  PAID_SHARE,
  monthLine,
  planRefused,
  causeLabel,
  estimateNote,
  overFreeLimit,
  spaceLabel,
  unexplainedRows,
  type UsageSummary,
} from "@kitshn/core/usage";
import { holdsSecret } from "@kitshn/core";
import { identityClient } from "./identity.ts";
import { edgeSiteRulesProblem, siteFiles, siteOutputProblem } from "./site-output.ts";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  openAsBlob,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { withBundle, type Bundle } from "./bundle.ts";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  jobSpecHash,
  PLACE_EDGE_ID,
  type SiteRelease,
  COMMIT_SHA,
  type BuiltinOutput,
  type RunOnTarget,
  DRIVERS,
  steersPrograms,
  visitorLimitsOf,
} from "@kitshn/core/client";
import { hasActiveFeatures, type ActiveConfig } from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import { type Artifact, artifactFolder, artifactsByApp } from "../artifacts.ts";
import { type WorkerFile, sendWorkerFiles, workerFiles } from "../assets.ts";
import { bundleWorker, insideRepo, moduleThatFits, runBuild, workerNeedsBundle } from "../build.ts";
import { CliError, errorText, fail } from "../cli-error.ts";
import { contentType } from "@kitshn/core/media";
import { showSkill, skillText } from "../skill.ts";

import { deployOrder, missingNeeds, type AppResult } from "../recipe.ts";
import {
  READ_LIMIT_MS,
  checkPlan,
  credentials,
  hasOidc,
  serviceToken,
  opClient,
  plainError,
  stripAmbientCredentials,
  type CallOptions,
  type OpClient,
} from "./client.ts";
import {
  AskedError,
  askStaysOpen,
  EXIT,
  UsageError,
  callData,
  dataOf,
  isRecord,
  missing,
  nameWithId,
  pickNamed,
  safeText,
  usage,
  waitsText,
  type CliIo,
} from "./common.ts";
import { givenByBag } from "./env-rules.ts";
import { localEnvValue, type EnvSpec } from "./env.ts";
import { RECIPE_FILE, githubRemoteOf, insideGit } from "./evaluate.ts";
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
import { approvalWait, withApprovals } from "./approval.ts";
import { throughUpdate } from "./through-update.ts";
import { SessionError, sessionKey as newSessionKey } from "./session.ts";
import { uploadSiteFiles } from "./site-upload.ts";
import { stats, windowOf } from "./stats.ts";
import {
  FIELD_TARGETS,
  PLUGIN_FIELDS,
  PLUGIN_KIND,
  cardOf,
  ensuredDriverOf,
  isEnsuredField,
  type PluginField,
  hostnamesOf,
  ingressOf,
  normalizeComposeProxies,
  pluginFieldOf,
  pluginKindOf,
  secretsCardsOf,
  storedPluginKind,
  type App,
} from "./recipe.ts";
import { StoredRecipe } from "./context.ts";
import { applyMachine, portOf, shareEphemeral } from "./share.ts";
import { nodeTryDeps, tryApp } from "./try.ts";
import { gitCred } from "./git-cred.ts";
import { mcpStdio } from "./mcp-stdio.ts";
import { syncRun } from "./sync-run.ts";
import { fallbackProblems } from "./fallback-workflow.ts";
import { broughtBy, syncSubscriptions, type RecipeId } from "./subscription-sync.ts";
import { placesFor, syncViews, viewConfig, wantOf } from "./view-sync.ts";
import { toolArguments, toolCall, toolDescriptors, toolList, type McpTarget } from "./tool.ts";
import { send } from "./send.ts";
import { clip, paste, systemClipboard } from "./clip.ts";
import { isLocalSshAgent, sshAgentCommand } from "./ssh-agent.ts";
import { vault } from "./vault.ts";
import { access } from "./access-cli.ts";
import { listReadiness, ready } from "./ready.ts";
import { discover, registering } from "./discover.ts";
import { logLimitError, validateCommand, SHARE_FILE } from "./grammar.ts";
import { address } from "./address.ts";
import { domains, withDomains } from "./domains.ts";
import { limits } from "./limits.ts";
import { publish } from "./publish.ts";
import { commandHelp, overview, unknownCommand, unknownOp, usageHint } from "./help.ts";
import { commandFirst, COMMAND_SPECS, specsNamed, withDefaults, type Scope } from "./commands.ts";
import {
  COMPLETE_COMMAND,
  answerTab,
  callerOf,
  completionScript,
  isShell,
  keptNames,
  tabOf,
  type Caller,
} from "./completion.ts";
import { liveNames, refreshNames, type Source } from "./completion-names.ts";

export { EXIT, isLocalSshAgent, type CliIo };

/** The plain overview of `kitshn --help` for this CLI (help.ts renders it from the command registry). */
export const USAGE = overview("app");

// ── deploy ───────────────────────────────────────────────────────────────────

/** Legacy infrastructure and CLI-reserved KITSHN_* names that must never reach app environments. */
const INFRASTRUCTURE = new Set([
  "SSH_KEY",
  "VPS_HOST",
  "SSH_KNOWN_HOSTS",
  "TOKEN",
  "SERVER",
  "ATTEST",
  "ATTEST_FILE",
  "WAIT_FOR_APPROVAL",
  "PARAMS_JSON",
  "ARTIFACT_PATH",
  "ARTIFACTS",
  "ARTIFACT_DIR",
  "PLUGINS_SOCKET",
]);

interface DeployParams {
  /** `KITSHN_<NAME>` as `<NAME>`; a secret overrides a variable with the same name. */
  readonly values: Record<string, string>;
  /** The names of `values` that come from GitHub secrets, whose values a machine masks (K-1834). */
  readonly secretNames: ReadonlySet<string>;
  /** The raw secrets, which the compiled recipe must not hold. */
  readonly secrets: Record<string, string>;
}

/**
 * Reads `KITSHN_<NAME>` GitHub secrets and variables from `$KITSHN_PARAMS_JSON` (written by the workflow) and removes
 * the file before the recipe or any build command runs, unless a deploy still needs it (`keep`). The runner masks the
 * secrets as they are; their encoded forms get masks here (`githubMask`).
 */
function readDeployParams(io: CliIo, keep = false): DeployParams {
  const file = io.env["KITSHN_PARAMS_JSON"];
  delete process.env["KITSHN_PARAMS_JSON"];
  if (!file) return { values: {}, secretNames: new Set(), secrets: {} };
  if (!existsSync(file)) fail(`the params file ${file} is missing; the workflow and the CLI do not match.`);
  const text = readFileSync(file, "utf8");
  if (!keep) rmSync(file, { force: true });
  const parsed = JSON.parse(text) as {
    secrets?: Record<string, unknown>;
    vars?: Record<string, unknown>;
  };
  const values: Record<string, string> = {};
  const secretNames = new Set<string>();
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.secrets ?? {}))
    if (typeof value === "string") secrets[key] = value;
  for (const [source, secret] of [
    [parsed.vars ?? {}, false],
    [parsed.secrets ?? {}, true],
  ] as const) {
    for (const [key, value] of Object.entries(source)) {
      if (!key.startsWith("KITSHN_") || typeof value !== "string") continue;
      const name = key.slice("KITSHN_".length);
      if (name === "" || !/^[A-Z0-9_]+$/.test(name) || INFRASTRUCTURE.has(name)) continue;
      values[name] = value;
      if (secret) secretNames.add(name);
    }
  }
  remote.githubMask(io, Object.values(secrets));
  return { values, secretNames, secrets };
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
  /**
   * The keys of `values` that are secrets: a typed `secret` key, a key of an encrypted row of a `stores` bag, or a
   * GitHub secret param. A Worker gets them as secret bindings (a typed key of `value` kind stays a plain var), and a
   * machine masks their values in the output of a deploy (K-1834).
   */
  readonly secretKeys: ReadonlySet<string>;
}

/**
 * The env of an app on its card (K-808): `stores.env` resolves the typed keys on the server through the stores that
 * the map binds to the card, and a key that no store gives falls back to its `KITSHN_<KEY>` param, checked with the
 * same rules, then to its default. The card of the app gives what is left (`given`), and a preview reads only its own.
 * From lowest to highest: the `secrets` cards (vaults, then the app's own card `ownCardId`, the production card also in
 * a preview), the params, the `stores` bags, then the typed keys.
 */
async function appEnv(
  client: OpClient,
  io: CliIo,
  app: App,
  cardId: string,
  preview: boolean,
  deployParams: DeployParams,
  ownCardId: string = cardId,
): Promise<AppEnv> {
  const own = await cardSecrets(client, app, ownCardId, preview);
  const params = deployParams.values;
  const bags = await storeValues(client, app, preview);
  // Whether a key is a secret follows the source that wins it: `secrets` cards, params, bags, then the typed env.
  const secretKeys = new Set(own.secretKeys);
  for (const key of Object.keys(params))
    if (deployParams.secretNames.has(key)) secretKeys.add(key);
    else secretKeys.delete(key);
  for (const key of Object.keys(bags.values))
    if (bags.secretKeys.has(key)) secretKeys.add(key);
    else secretKeys.delete(key);
  const env = app.env ?? {};
  if (Object.keys(env).length === 0)
    return { values: { ...own.values, ...params, ...bags.values }, secretKeys };
  const bagged = { ...own.values, ...bags.values };
  const data = (await callData(client, "stores.env", {
    cardId,
    env,
    previewStores: app.previews?.stores ?? {},
    given: {
      params: Object.keys(env).filter((key) => Object.hasOwn(params, key)),
      bagged: Object.keys(env).filter((key) => givenByBag(env[key]!, key, bagged)),
    },
  })) as {
    values?: Record<string, string>;
    missing?: string[];
    reasons?: Record<string, string>;
    problems?: { key: string; message: string }[];
  };
  const values: Record<string, string> = { ...own.values, ...params, ...bags.values, ...data.values };
  const problems = (data.problems ?? []).map((each) => `${each.key} ${each.message}`);
  const absent: MissingKey[] = [];
  for (const key of data.missing ?? []) {
    const spec = env[key];
    if (spec === undefined) continue;
    const local = localEnvValue(spec, params[key], preview);
    if ("problem" in local) {
      const reason = data.reasons?.[key];
      problems.push(`${key} ${local.problem}${reason === undefined ? "" : ` (${reason})`}`);
      const tried =
        Object.hasOwn(params, key) && !(preview && spec.kind === "secret" && spec.preview === "override");
      const place = missingPlace(app, key, spec, preview);
      // For a key with no `from`, the reason already says what is wrong with the card of a production app.
      if (!tried && place !== null && (place.from !== null || preview || reason === undefined))
        absent.push(place);
    } else if (local.value !== null) {
      values[key] = local.value;
      // The card of the app holds the key too: whoever replaces it there would wait for a change that never comes.
      const reason = data.reasons?.[key];
      if (Object.hasOwn(params, key) && reason !== undefined) io.err(`kitshn: ${cardId}: ${key}: ${reason}.`);
    }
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
      `the env of ${cardId} is not ready: ${problems.join("; ")}.${
        // Only a server that takes keys from the card of the app answers `reasons`.
        data.reasons === undefined
          ? " Set the keys in a store bound to the card, or as KITSHN_<KEY> secrets."
          : missingHelp(client, absent, preview ? ownCardId : null, cardId)
      }`,
    );
  for (const [key, spec] of Object.entries(env))
    if (spec.kind === "secret") secretKeys.add(key);
    else if (!deployParams.secretNames.has(key) || Object.hasOwn(data.values ?? {}, key))
      secretKeys.delete(key);
  for (const key of secretKeys) if (!Object.hasOwn(values, key)) secretKeys.delete(key);
  return { values, secretKeys };
}

/** Where a missing key belongs: the card and the key of `from`, else the card of the app (`from: null`). */
interface MissingKey {
  readonly from: string | null;
  readonly key: string;
  readonly secret: boolean;
}

/** null: `previews.stores` leaves the card of `from` out, so no card gives the key to a preview. */
function missingPlace(app: App, key: string, spec: EnvSpec, preview: boolean): MissingKey | null {
  const secret = spec.kind === "secret";
  if (spec.kind === "literal" || spec.from === undefined) return { from: null, key, secret };
  const swap = app.previews?.stores ?? {};
  const from = preview && Object.hasOwn(swap, spec.from) ? swap[spec.from]! : spec.from;
  return from === null ? null : { from, key: spec.key ?? key, secret };
}

/** The shortest way to give the keys that a deploy misses. `prodCardId`: only for a preview, which has a card of its own. */
function missingHelp(
  client: OpClient,
  missing: readonly MissingKey[],
  prodCardId: string | null,
  cardId: string,
): string {
  const lines: string[] = [];
  for (const from of new Set(missing.map((each) => each.from))) {
    const here = missing.filter((each) => each.from === from);
    const keys = [...new Set(here.map((each) => each.key))];
    const names = keys.join(", ");
    if (from === null && prodCardId !== null) {
      lines.push(
        `To share ${names} with previews, add from: ${JSON.stringify(prodCardId)} to it in the recipe.`,
      );
      continue;
    }
    const target = from ?? cardId;
    // The map opens the form for these keys (`routeOfHash`). The link never holds a value.
    const add = keys.map((key) =>
      here.some((each) => each.key === key && each.secret) ? key : `${key}:plain`,
    );
    const link = new URL(`/#card/${encodeURIComponent(target)}?add=${add.join(",")}`, client.server).href;
    lines.push(
      `Add ${names} to ${from === null ? "the card of the app" : `the card ${from}`}, then deploy again: ${link}`,
      ...here
        .filter((each) => each.secret)
        .map(
          (each) =>
            `For ${each.key} you can also pipe the value into: kitshn vault set ${target} ${each.key}`,
        ),
    );
  }
  return lines.map((line) => `\n${line}`).join("");
}

/**
 * The keys of the `secrets` cards of a compose or cf-app app, and which of them are secrets (encrypted): each vault
 * card, then the app's own card, the later winning a key. In a pull request run, `previews.stores` swaps or drops a
 * vault card, and `secrets.inject` leaves out the keys that do not allow previews and hold no preview value
 * (`skipBlocked`), so a production-only key never reaches a preview and the preview still starts.
 */
async function cardSecrets(
  client: OpClient,
  app: App,
  ownCardId: string,
  preview: boolean,
): Promise<{ readonly values: Record<string, string>; readonly secretKeys: ReadonlySet<string> }> {
  const values: Record<string, string> = {};
  const secretKeys = new Set<string>();
  if (app.secrets === undefined) return { values, secretKeys };
  const swap = app.previews?.stores ?? {};
  const cards = [
    ...secretsCardsOf(app).flatMap((store) => {
      const cardId = preview && Object.hasOwn(swap, store) ? swap[store]! : store;
      return cardId === null ? [] : [cardId];
    }),
    ownCardId,
  ];
  for (const cardId of cards) {
    const data = await callData(client, "secrets.inject", {
      cardId,
      keys: null,
      ...(preview ? { skipBlocked: true } : {}),
    });
    if (!isRecord(data) || !isRecord(data["values"])) return fail("secrets.inject answered with no values.");
    // Fail closed: an answer that names no secret keys masks every value.
    const named = data["secretKeys"];
    const masked = new Set((Array.isArray(named) ? named : Object.keys(data["values"])).map(String));
    for (const [key, value] of Object.entries(data["values"])) {
      values[key] = String(value);
      if (masked.has(key)) secretKeys.add(key);
      else secretKeys.delete(key);
    }
  }
  return { values, secretKeys };
}

/**
 * Every key of the `stores` bags of an app, and which of them are secrets (encrypted). In a pull request run,
 * `previews.stores` swaps or drops a store.
 */
async function storeValues(
  client: OpClient,
  app: App,
  preview: boolean,
): Promise<{ readonly values: Record<string, string>; readonly secretKeys: ReadonlySet<string> }> {
  const values: Record<string, string> = {};
  const secretKeys = new Set<string>();
  const from = new Map<string, string>();
  for (const store of app.stores ?? []) {
    const swap = app.previews?.stores ?? {};
    const cardId = preview && Object.hasOwn(swap, store) ? swap[store]! : store;
    if (cardId === null) continue;
    const data = await callData(client, "secrets.inject", { cardId, keys: null });
    if (!isRecord(data) || !isRecord(data["values"])) return fail("secrets.inject answered with no values.");
    // Fail closed: an answer that names no secret keys masks every value.
    const named = data["secretKeys"];
    for (const secretKey of Array.isArray(named) ? named : Object.keys(data["values"]))
      secretKeys.add(String(secretKey));
    for (const [key, value] of Object.entries(data["values"])) {
      // A service starts on the machine itself, so only its recipe says how.
      if (app.service !== undefined && steersPrograms(key) && !Object.hasOwn(app.env ?? {}, key))
        return fail(
          `The store ${cardId} gives ${key}, which changes how programs start. If the service needs it, name it in its env. Else give the key another name.`,
        );
      // Two stores with one key would leave the app with whichever came last.
      if (from.has(key)) return fail(`The stores ${from.get(key)} and ${cardId} both give ${key}.`);
      from.set(key, cardId);
      values[key] = String(value);
    }
  }
  return { values, secretKeys };
}

const readRepoFile = (dir: string, path: string) => {
  if (!existsSync(join(dir, path))) return fail(`${path} does not exist.`);
  return readFileSync(insideRepo(dir, path, "the file"), "utf8");
};

const composeNeedsBuild = (compose: NonNullable<App["compose"]>, text: string) =>
  compose.build === true || (compose.build !== false && /^\s*build\s*:/m.test(text));

/** The commit that a deploy ships, for its release record: `GITHUB_SHA`, else `git rev-parse HEAD`, else none. */
function commitOf(dir: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  let sha = env["GITHUB_SHA"];
  if (sha === undefined && !insideGit(dir)) return undefined;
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

/**
 * The proxy and host-access fields of a Compose deploy. `proxies` is always sent, so a proxy that the recipe drops is
 * unlinked too. `proxyAliases` comes only from the `{ alias: cardId }` form, for `KITSHN_MESH_PROXY_<ALIAS>`, and
 * `hostAccess` (K-818: the exact risky settings that the deploy asks the machine owner to allow) only when declared.
 */
export const composeAccessFields = (compose: Pick<NonNullable<App["compose"]>, "proxies" | "hostAccess">) => {
  const bindings = normalizeComposeProxies(compose.proxies);
  const aliased = bindings.flatMap((each) =>
    each.alias === null ? [] : [[each.alias, each.cardId] as const],
  );
  return {
    proxies: bindings.map((each) => each.cardId),
    ...(aliased.length === 0 ? {} : { proxyAliases: Object.fromEntries(aliased) }),
    // Always sent, so dropping hostAccess from a recipe clears previous approvals instead of keeping stale ones.
    hostAccess: [...(compose.hostAccess ?? [])],
  };
};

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
  if (existsSync(output)) insideRepo(dir, folderPath, "the assets folder");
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

/**
 * A Compose deploy: `deploy.start` answers the Pass of a Session to the machine of the card, and this streams the bundle
 * over it (one JSON line with the env, then the tar.gz), and prints the output of the machine. The bundle holds the
 * source, or only the Compose file of an app that builds nothing. No copy rests in kitshn.
 */
/** Somebody approved this new app once, and that gives no buttons. */
const isOnce = (answer: unknown) => isRecord(answer) && answer["leftOut"] === "once";
/** Says which Actions of the recipe do not run by themselves any more. A deploy never starts one again. */
function saysStopped(io: Pick<CliIo, "err">, cardId: string, answer: unknown) {
  if (isOnce(answer))
    io.err(`kitshn: the buttons of ${cardId} were left out, because the app was approved once.`);
  const stopped = isRecord(answer) && Array.isArray(answer["stopped"]) ? answer["stopped"] : [];
  for (const name of stopped)
    io.err(
      `kitshn: ${name} does not run by itself, because its approvals ended. To start it again: kitshn op actions.configure '${JSON.stringify({ cardId, again: name })}'`,
    );
}

async function deployComposeBundle(
  target: remote.Remote,
  dir: string,
  cardId: string,
  key: string,
  environment: string,
  compose: NonNullable<App["compose"]>,
  hostnames: readonly string[],
  env: AppEnv,
  dump: { readonly service: string; readonly command: readonly string[] } | null,
  brings: { readonly actions: NonNullable<App["actions"]> } & ReturnType<typeof broughtBy>,
  previewLimits: PreviewLimitsField,
  commit: string | undefined,
): Promise<string[]> {
  const builds = composeNeedsBuild(compose, readRepoFile(dir, compose.file));
  const [folder, paths] = builds
    ? [dir, undefined]
    : [dirname(join(dir, compose.file)), [basename(compose.file)]];
  await withBundle("compose", folder, paths, async (bundle) => {
    const sessionKey = await newSessionKey();
    const input = {
      cardId,
      key: sessionKey.thumbprint,
      hostnames: [...hostnames],
      bundle: {
        file: paths?.[0] ?? compose.file,
        ...(compose.build === false ? { build: false } : {}),
        port: compose.port ?? null,
        environment,
        recipeKey: key,
        dump,
        files: bundle.files,
        envNames: Object.keys(env.values).sort(),
        ...releaseFields(compose, commit),
      },
      ...brings,
      ...composeAccessFields(compose),
      ...previewLimits,
    };
    for (let tries = 0; ; tries++) {
      const started = await callData(target.client, "deploy.start", input);
      const running = isRecord(started) ? started["running"] : undefined;
      if (!isRecord(running)) {
        saysStopped(target.io, cardId, started);
        return openBundleSession(
          target,
          cardId,
          bundle,
          started,
          sessionKey,
          env,
          "deploy.start",
          Object.keys(brings.actions).length > 0 || brings.subscriptions !== undefined,
        );
      }
      if (typeof running["jobId"] === "string") {
        target.io.err(`kitshn: this deploy of ${cardId} runs already. Its output from the start:`);
        return followDeploy(target, cardId, running["jobId"]);
      }
      const since = new Date(Number(running["since"])).toISOString();
      if (tries === 0)
        target.io.err(
          `kitshn: another deploy of ${cardId} runs since ${since}. This one starts after it, and waits for 70 minutes at most.`,
        );
      if (tries * AFTER_ANOTHER_MS >= AFTER_ANOTHER_MOST_MS)
        fail(
          `another deploy of ${cardId} still runs, since ${since}, so this one did not start. Run the same command again when it is over. A deploy that hangs ends by itself after an hour.`,
        );
      await (target.io.sleep ?? remote.wait)(AFTER_ANOTHER_MS);
    }
  });
  return hostnames.map((h) => `https://${h}`);
}

/** Whether the machine card `placeId` shows `ingress: "lan"` in `state.read` (`placeIngress` of core). */
function lanMachine(state: Awaited<ReturnType<typeof remote.readState>>, placeId: string | null): boolean {
  if (placeId === null || placeId === PLACE_EDGE_ID) return false;
  const place = state.cards.find((card) => card.id === placeId)?.configs["place"];
  return isRecord(place) && place["ingress"] === "lan";
}

/** A gateway verifies ingress before accepting routes. Older servers can prove machine-wide LAN only. */
async function requireLan(
  client: OpClient,
  key: string,
  cardId: string,
  reported: string | null,
  app: App,
): Promise<void> {
  if (reported !== null) {
    if (reported === "lan") return;
    return fail(
      `${key} asks for LAN ingress, but deploy.ensure_card reports ${reported} ingress for ${cardId}. kitshn sent no source, secrets or routes.`,
    );
  }
  if (app.gateway && !app.card) return;
  const state = await remote.readState(client);
  const card = state.cards.find((each) => each.id === cardId);
  // Only a server reporting workload ingress understands an opt-in. Pin explicit
  // Cards to the observed driver and machine so a stale selection cannot create a new Card.
  if (card?.ingress === "tunnel" && card.placeId && card.placeId !== PLACE_EDGE_ID && app.card === cardId) {
    const field = pluginFieldOf(app);
    if (!isEnsuredField(field)) return fail("Select a machine workload for LAN ingress.");
    const result = await callData(client, "deploy.ensure_card", {
      cardId,
      key,
      driver: ensuredDriverOf(field),
      hostnames: [],
      ingress: "lan",
      existingPlace: card.placeId,
    });
    if (
      isRecord(result) &&
      result["ingress"] === "lan" &&
      result["cardId"] === cardId &&
      result["placeId"] === card.placeId
    )
      return;
    return fail(
      "The server did not confirm LAN ingress on the selected machine. No source or secrets were sent.",
    );
  }
  if (app.gateway) return;
  if (
    card?.placeId &&
    card.placeId !== PLACE_EDGE_ID &&
    (card.ingress === "lan" || (card.ingress === undefined && lanMachine(state, card.placeId)))
  )
    return;
  return fail(
    `${key} asks for LAN ingress, and kitshn cannot verify that ${cardId} serves only on the LAN: ${card === undefined ? "state.read does not show the card" : card.placeId === null || card.placeId === PLACE_EDGE_ID ? "the card runs on no machine" : `its machine ${card.placeId} does not show ingress lan`}. kitshn sent no source, secrets or routes. Verify LAN ingress on the workload or update kitshn.`,
  );
}

/**
 * `kitshn apply`: puts the `service` and `card-actions` apps of a local recipe (dotfiles, a home server) on a machine,
 * straight through `/op`, with no GitHub run. Each app goes to the card that the recipe names, else to the
 * card of the machine whose name is the app key, which apply makes when there is none.
 */
async function configureGateway(client: OpClient, io: CliIo, app: App, cardId: string, label: string) {
  if (!app.gateway) return;
  await callData(client, "routes.configure", { ...app.gateway, cardId });
  io.out(`kitshn: ${label}gateway configuration accepted. Route availability is unconfirmed.`);
}

async function apply(
  target: remote.Remote,
  dir: string,
  only: string | null,
  machine: string | undefined,
): Promise<number> {
  const { client, io } = target;
  const params = readDeployParams(io);
  const loaded = loadRecipe(dir, io, contextZones(await deployContext(client), io), params.secrets);
  if (only !== null && !Object.hasOwn(loaded.apps, only)) return usage(`No app has the key ${only}.`);
  const place = await applyMachine(target, machine);
  let state = await remote.readState(client);
  let applied = 0;
  const cards: Record<string, string> = {};
  for (const [key, app] of Object.entries(loaded.apps)) {
    if (only !== null && key !== only) continue;
    const field = pluginFieldOf(app);
    if (field !== "service" && field !== "card-actions") {
      io.err(`kitshn: ${key} is a ${field} app: kitshn deploy puts it on its card.`);
      continue;
    }
    if (app.service?.runsOn !== undefined)
      return fail(
        "runsOn selects the machine on first deploy. Use kitshn deploy or omit runsOn for kitshn apply.",
      );
    const lan = field === "service" && ingressOf(app) === "lan";
    // card.create takes no ingress. On a shared machine use deploy.ensure_card to opt in atomically.
    if (lan && app.card === undefined && !lanMachine(state, place.placeId))
      return fail(
        `${key} asks for LAN ingress, and ${place.name} does not show ingress lan. kitshn apply makes no card, and sends no source or secrets. Deploy with runsOn to select LAN for this app alone.`,
      );
    let cardId = app.card ?? null;
    if (cardId === null) {
      // Without `card`, the app's card is the one of this machine named by its key that apply made: a service card, or
      // a card that holds only Actions. A card of anything else with that name is never taken over.
      const named = state.cards.filter((card) => card.placeId === place.placeId && card.title === key);
      const own = named.filter((card) =>
        field === "service"
          ? card.look === "service"
          : Object.keys(card.configs).every((capability) => capability === "actions"),
      );
      if (named.length > own.length || own.length > 1)
        return fail(
          `${place.name} has ${named.length === 1 ? "a card" : "cards"} named ${key} that this app does not own: give the app its card id with card.`,
        );
      cardId = own[0]?.id ?? null;
    }
    if (cardId === null) {
      const made = (await callData(client, "card.create", {
        name: key,
        roomId: "private",
        placeId: place.placeId,
        capabilities: field === "service" ? { workload: { driver: "service" } } : {},
      })) as { cardId: string };
      cardId = made.cardId;
      io.err(`kitshn: made the card ${key} (${cardId}) on ${place.name}.`);
      state = await remote.readState(client);
    }
    const title = state.cards.find((card) => card.id === cardId)?.title ?? key;
    const label = nameWithId(title, cardId);
    const appLabel = title === key ? label : `${key}: ${label}`;
    if (field === "service") {
      if (lan) await requireLan(client, key, cardId, null, app);
      await configureGateway(client, io, app, cardId, appLabel + ": ");
      const env = await appEnv(client, io, app, cardId, false, params);
      await deployService(
        target,
        dir,
        app,
        serviceInput(app.service!, { cardId, key, environment: "prod", env }),
        {},
      );
      io.out(`${appLabel}: running \`${app.service!.command.join(" ")}\` on ${place.name}`);
    } else {
      const actions = app.actions ?? {};
      saysStopped(
        io,
        cardId,
        await callData(client, FIELD_TARGETS["card-actions"].deploy, { cardId, actions }),
      );
      io.out(`${appLabel}: ${Object.keys(actions).length} Action(s)`);
    }
    cards[key] = cardId;
    applied++;
  }
  if (applied === 0) {
    io.err("kitshn: the recipe has no service or card-actions app to apply.");
    return EXIT.ok;
  }
  const recipe = { source: loaded.source, revision: commitOf(dir, io.env) };
  const synced = await syncSubscriptions(client, io, loaded.apps, cards, recipe, place.placeId);
  if (synced === "asked") io.err(waitsText(true));
  return synced === "ok" ? EXIT.ok : synced === "asked" ? EXIT.asked : EXIT.failed;
}

/** The input of `service.apply` for the `service` field of an app. */
function serviceInput(
  service: NonNullable<App["service"]>,
  at: {
    readonly cardId: string;
    readonly key: string;
    readonly environment: string;
    readonly env: AppEnv;
  },
) {
  return {
    cardId: at.cardId,
    command: [...service.command],
    ...(service.cwd === undefined ? {} : { cwd: service.cwd }),
    ...(service.restart === undefined ? {} : { restart: service.restart }),
    ...(service.port === undefined ? {} : { port: service.port }),
    // The recipe says all of a service. Without a `hostname`, the service gives up every address.
    hostnames: service.hostname === undefined ? [] : [...hostnamesOf(service.hostname)],
    env: at.env.values,
    secretKeys: [...at.env.secretKeys],
    recipeKey: at.key,
    environment: at.environment,
  };
}

async function deployService(
  target: remote.Remote,
  dir: string,
  app: App,
  input: ReturnType<typeof serviceInput>,
  events: ReturnType<typeof broughtBy>,
) {
  const { client } = target;
  const { env, secretKeys, ...settings } = input;
  // kitshn gives them to the card when the service is live.
  const brings = { ...(app.actions === undefined ? {} : { actions: app.actions }), ...events };
  const start = (op: string, call: object) =>
    callData(client, op, { ...call, ...brings }).catch((error: unknown) => {
      // An older kitshn does not know a start that brings anything, and says that the machine is offline.
      if (Object.keys(brings).length > 0 && error instanceof CliError && error.message.includes("is offline"))
        return fail(
          `${error.message} If the machine is online, this kitshn is older than the command line. Update kitshn first.`,
        );
      throw error;
    });
  let answer: unknown;
  let result: unknown;
  if (app.service?.source) {
    // Only the machine gets the values, and it would refuse after everybody approved.
    const shown = [...settings.command, ...settings.hostnames, settings.recipeKey, settings.environment];
    if (holdsSecret(shown, env, secretKeys))
      return fail(
        "Pass the secrets of a service only through env. Its command and settings would show one to others. Let the program read the variable, or a file in the folder of the service.",
      );
    await withBundle("service", dir, undefined, async (bundle) => {
      const sessionKey = await newSessionKey();
      const call = {
        ...settings,
        files: bundle.files,
        envNames: Object.keys(env).sort(),
        key: sessionKey.thumbprint,
      };
      const grant = await start("service.publish", call);
      answer = grant;
      await openBundleSession(
        target,
        input.cardId,
        bundle,
        grant,
        sessionKey,
        { values: env, secretKeys: new Set(secretKeys) },
        "service.publish",
        (isRecord(grant) && grant["bringsActions"] === true) || events.subscriptions !== undefined,
      );
    });
    result = { started: true };
  } else {
    answer = await start("service.apply", input);
    result = answer;
  }
  if (app.actions !== undefined) {
    const { cardId } = input;
    const call = { cardId, actions: app.actions };
    // An ordinary approval of the start does not cover them, so they ask by themselves.
    if (!isOnce(answer) && (!isRecord(answer) || answer["bringsActions"] !== true))
      answer = await callData(client, "actions.configure", call).catch((error: unknown) => {
        target.io.err(
          `kitshn: ${cardId} is live, but its Actions are not set up yet. To finish: kitshn op actions.configure '${JSON.stringify(call)}'`,
        );
        throw error;
      });
    saysStopped(target.io, cardId, answer);
  }
  return result;
}

/** `release.activate` runs at most this often, unless the release is live and only waits for its address. */
const RELEASE_TRIES = 8;
/** How long a deploy waits for the address of a release that is live. */
const ROUTE_WAIT_MS = 60_000;

/** Whether a card runs on a machine, also on one that the caller may not see, and not on place-edge. */
async function onMachine(client: OpClient, cardId: string): Promise<boolean> {
  const { card } = (await callData(client, "diagnostics.read", { cardId, changes: false })) as {
    card?: { placeId?: string | null };
  };
  return typeof card?.placeId === "string" && card.placeId !== PLACE_EDGE_ID;
}

/**
 * Opens the Session of the Pass that `op` answered and sends the bundle on its stdin: one JSON line with the env, then
 * the archive. The output of the machine prints as it comes; a failed deploy fails the command.
 */
async function openBundleSession(
  target: remote.Remote,
  cardId: string,
  { archive }: Bundle,
  started: unknown,
  sessionKey: Awaited<ReturnType<typeof newSessionKey>>,
  env: AppEnv,
  op: "deploy.start" | "service.publish" = "deploy.start",
  brings = false,
) {
  const grant = remote.grantOf(op, started);
  const machine = grant.placeId;
  target.io.err(`kitshn: sending ${cardId} to ${String(machine)}...`);
  const session = await remote.openSession(target, grant, sessionKey, await remote.sessionRoute(target));
  async function* stdin(): AsyncIterable<Uint8Array> {
    yield new TextEncoder().encode(
      `${JSON.stringify({ env: env.values, secretKeys: [...env.secretKeys] })}\n`,
    );
    yield* createReadStream(archive) as AsyncIterable<Uint8Array>;
  }
  let code: number;
  try {
    code = await remote.runJobSession(target.io, session, stdin());
  } catch (error) {
    // A `service.publish` ends with its client.
    if (op !== "deploy.start" || !(error instanceof SessionError)) throw error;
    target.io.err(
      `kitshn: ${error.message} A deploy that has all its files goes on at the machine. Its output from the start:`,
    );
    return followDeploy(target, cardId, grant.jobId);
  }
  if (code !== 0)
    fail(`the deploy of ${cardId} failed (exit ${code}).${op === "deploy.start" ? TRY_AGAIN : ""}`);
  if (brings) await untilHeard(target, cardId, grant.jobId);
}

/** How long a deploy waits until kitshn heard from the machine that the app is live. */
const HEARD_MS = 10_000;
/**
 * The command line hears the end of a deploy from the machine. kitshn hears it by itself, and gives the card its Actions
 * in the same step. So a deploy is over when kitshn says so too.
 */
async function untilHeard({ client, io }: remote.Remote, cardId: string, jobId: string) {
  for (let waited = 0; waited < HEARD_MS; waited += 500) {
    // It is a Job of its own, which needs no share. No answer is worth a request to somebody.
    const job = await callData(client, "jobs.get", { cardId, jobId }, { noAsk: true }).catch(() => null);
    // An older kitshn answers something else, or nothing.
    if (!isRecord(job) || (job["state"] !== "running" && job["state"] !== "queued")) return;
    await (io.sleep ?? remote.wait)(500);
  }
  io.err(
    `kitshn: ${cardId} is live. Its machine did not tell kitshn yet, and its Actions and functions change when it does.`,
  );
}

const TRY_AGAIN = " Run the same command again to try it once more: it needs no new approval for 24 hours.";
/** How long a deploy waits before it asks again whether another one of the same app is over. */
const AFTER_ANOTHER_MS = 10_000;
/** A machine stops a deploy that hangs after an hour. */
const AFTER_ANOTHER_MOST_MS = 70 * 60 * 1000;

/** Prints the output of a deploy that goes on at its machine, until it ends. */
async function followDeploy(target: remote.Remote, cardId: string, jobId: string) {
  const code = await remote.jobs(target, "logs", [cardId, jobId], {
    json: false,
    follow: true,
    stdin: false,
  });
  if (code !== 0) fail(`the deploy of ${cardId} did not succeed.${TRY_AGAIN}`);
}

/** What this computer says it deploys (`deploys/claim`), and the Room that a new card gets. */
interface FromHere {
  readonly claim: { readonly repo: string } | { readonly folder: string; readonly name: string };
  readonly roomId: string | undefined;
}

/**
 * A computer names the app by the GitHub repository of its Git remote, else by the folder. Where no card says that it is
 * this app, the new one goes to the Room of `--room`, else of the recipe, else to Private.
 */
async function fromHere(
  target: remote.Remote,
  dir: string,
  key: string,
  app: App,
  room: string | undefined,
): Promise<FromHere> {
  const { client, io } = target;
  const repo = githubRemoteOf(dir);
  // A build machine forgets its number, so each build would make another card.
  if (repo === null && io.env["CI"])
    return usage(
      "This folder has no GitHub remote, and a build machine cannot remember it. Name the card with --to.",
    );
  const { chooseRoom, folderDigest } = await import("./publish.ts");
  const claim =
    repo === null
      ? { folder: folderDigest(io, dir), name: (basename(realpathSync(dir)) || "app").slice(0, 80) }
      : { repo };
  const said = "repo" in claim ? `github:${claim.repo.toLowerCase()}` : `folder:${claim.folder}`;
  const state = await remote.readState(client);
  const own = state.cards.find((card) => {
    const workload = remote.configOf(card, "workload");
    return workload["claim"] === said && workload["appKey"] === key;
  });
  if (own) {
    if (room !== undefined && chooseRoom(state, { room, public: false }) !== own.roomId)
      return fail(`${own.title} (${own.id}) is in another Room. Move it on the map.`);
    return { claim, roomId: room === undefined ? undefined : own.roomId };
  }
  if (room === undefined && app.suggest?.room !== undefined) return { claim, roomId: undefined };
  const roomId = chooseRoom(state, { room, public: false });
  const name = state.rooms.find(({ id }) => id === roomId)?.name ?? roomId;
  io.err(
    `kitshn: a new card for ${key} goes to the Room ${name}.${room === undefined ? " --room chooses another one." : ""}`,
  );
  return { claim, roomId };
}

/**
 * The production card of a `compose` or `cf-app` app without `card`. `deploy.ensure_card` finds the card of this repo
 * and key, or asks the Owner to create it (an Ask whose `/ask` page offers the machines of `runsOn`).
 */
async function ensureCard(
  client: OpClient,
  here: FromHere | null,
  key: string,
  field: PluginField,
  app: App,
  io: CliIo,
  releaseDigest?: string,
): Promise<{
  readonly cardId: string;
  readonly pendingMove: PendingMove | null;
  /** The ingress of the card that the server reports, or null when it reports none. */
  readonly ingress: string | null;
}> {
  const driver = ensuredDriverOf(field) ?? fail(`unreachable: ${key} has a card of its own.`);
  const inActions = io.env["GITHUB_ACTIONS"] === "true";
  // Every field with a driver names its address in `hostname`, and a machine field its machines in `runsOn`.
  const config = (app[field as keyof App] ?? {}) as {
    readonly hostname?: string | readonly string[];
    readonly runsOn?: RunOnTarget;
  };
  const composeProxies =
    field === "compose" && app.compose?.proxies !== undefined
      ? normalizeComposeProxies(app.compose.proxies).map((each) => each.cardId)
      : [];
  const composeHostAccess = field === "compose" ? (app.compose?.hostAccess ?? []) : [];
  const active = app.site?.active;
  const takes = active?.uploads;
  const { collections = {} } = active ?? {};
  // What a visitor can start: with a file, or with a row of a collection.
  const uploads = Object.values(app.subscriptions ?? {}).filter(({ on, where }) => {
    if (on === "site.uploaded") return takes?.enabled;
    const collection = where?.match?.["collection"];
    return (
      on === "site.submitted" &&
      Object.keys(collections).some((name) => collection === undefined || collection === name)
    );
  });
  // One yes to a new app covers what its builds need too, so its page names them.
  const builds = inActions
    ? Object.values(app.subscriptions ?? {}).filter(
        ({ handler, where }) => handler.kind !== "op" && where.subject === undefined,
      )
    : [];
  // The buttons of a service run on its machine too, so its page names them.
  const commands =
    field === "service"
      ? Object.values(app.actions ?? {}).flatMap(({ kind, title }) => (kind === "http" ? [] : [title]))
      : [];
  const answer = await client.call("deploy.ensure_card", {
    key,
    driver,
    hostnames: config.hostname === undefined ? [] : [...hostnamesOf(config.hostname)],
    cardId: null,
    ...(here === null ? {} : { claim: here.claim }),
    // A Compose app always runs on a machine of Deploy machines; a site goes to one only when it names `runsOn`.
    ...(config.runsOn === undefined ? {} : { runsOn: config.runsOn }),
    suggest: here?.roomId === undefined ? (app.suggest ?? null) : { ...app.suggest, room: here.roomId },
    envSummary: envSummary(app),
    ...(uploads.length > 0 ? { uploads } : {}),
    ...(builds.length > 0 ? { builds } : {}),
    ...(Object.keys(app.actions ?? {}).length > 0 ? { buttons: true } : {}),
    ...(commands.length > 0 ? { commands } : {}),
    ...(takes?.enabled && takes.create !== "control" && takes.maxTotalBytes === undefined
      ? { unlimitedUploads: true }
      : {}),
    ...(active && hasActiveFeatures(active as ActiveConfig)
      ? { visitorLimits: visitorLimitsOf(active) }
      : {}),
    ...(composeHostAccess.length > 0 ? { hostAccess: [...composeHostAccess] } : {}),
    ...(composeProxies.length > 0 ? { proxies: composeProxies } : {}),
    ...(releaseDigest === undefined ? {} : { releaseDigest }),
    // Its page and its shares are one request.
    ...(app.view ? { view: viewConfig(await placesFor(client, app.view), app.view) } : {}),
    // A first deploy makes the card with LAN ingress: no Cloudflare address, so a hostname outside the zones works.
    ...(ingressOf(app) === "lan" ? { ingress: "lan" } : {}),
  });
  if (here && !answer.ok && "error" in answer && answer.error.message.startsWith("Name a cardId"))
    return fail(
      `This kitshn server is older than this command, so it makes no card for a computer. Update it, or name a card that you control: kitshn deploy --app ${key} --to <card>`,
    );
  const data = dataOf(client, "deploy.ensure_card", answer);
  if (!isRecord(data) || typeof data["cardId"] !== "string" || data["cardId"] === "")
    return fail("deploy.ensure_card returned no cardId.");
  printSkipped(io, key, data["skipped"]);
  for (const domain of Array.isArray(data["domains"]) ? data["domains"] : [])
    io.err(`kitshn: ${key}: added the domain ${safeText(String(domain))}. kitshn did not have it before.`);
  const pending = data["pendingMove"];
  const from = isRecord(pending) ? pending["from"] : null;
  const pendingMove: PendingMove | null =
    isRecord(pending) && (from === "cf-worker" || from === "compose") && typeof pending["note"] === "string"
      ? { from, note: pending["note"] }
      : null;
  const ingress = typeof data["ingress"] === "string" ? data["ingress"] : null;
  return { cardId: data["cardId"], pendingMove, ingress };
}

/** A pull request run of an app that moves to a site on the merge: the driver that its card still runs. */
interface PendingMove {
  readonly from: "cf-worker" | "compose";
  readonly note: string;
}

/** Removes the preview card `previewId` of a closed pull request, with the ops of the driver that it runs. */
async function removePreview(client: OpClient, previewId: string, field: "compose" | "cf-app" | "site") {
  const call = async (name: string, input: Record<string, unknown>) => {
    const answer = await client.call(name, input);
    if (!answer.ok && !("error" in answer && answer.error.code === "not-found")) dataOf(client, name, answer);
  };
  if (field === "compose") await call("compose.remove", { cardId: previewId, volumes: true });
  else if (field === "cf-app") await call("cf-app.teardown", { cardId: previewId });
  // The files of a preview site: its R2 objects on place-edge, or its releases on its machine.
  else if (await onMachine(client, previewId)) await call("site.remove", { cardId: previewId });
  // Edge revisions follow the deleted Site retention window.
}

/** Build first so consent binds the exact bytes. */
function buildSite(
  dir: string,
  key: string,
  label: string,
  site: NonNullable<App["site"]>,
  existing: boolean,
  artifact: Artifact | null,
  io: CliIo,
): { readonly folder: string; readonly paths: string[] } {
  prepareArtifact(dir, key, label, site.output, site.build !== undefined, artifact, io.env, io);
  if (site.build !== undefined && artifact === null) runBuild(dir, site.build);
  const folder = insideRepo(dir, site.output, "the site folder");
  const paths = siteFiles(folder);
  if (paths.length === 0) return fail(`The site folder ${site.output} has no files.`);
  // Explicit cards keep their placement. Check their actual destination when the plan arrives.
  const issue =
    siteOutputProblem(folder, paths, site.spa) ??
    (!existing && site.runsOn === undefined ? edgeSiteRulesProblem(folder, paths) : null);
  if (issue) return fail(issue);
  return { folder, paths };
}

/** The parts of a `suggest` that kitshn did not make, so the owner can make them on the map. */
function printSkipped(io: CliIo, key: string, skipped: unknown) {
  for (const line of Array.isArray(skipped) ? skipped : [])
    io.err(`kitshn: ${key}: suggest: not made: ${String(line)}.`);
}

/** GitHub Actions does not wait: kitshn starts the run again after the approval. */
const inWorkflow = ({ env }: CliIo) => env["GITHUB_ACTIONS"] === "true" || hasOidc(env);

/** The deploy of a Worker: the same call again goes on, after its approval and after each upload. */
async function deployWorker(
  target: remote.Remote,
  payload: { readonly cardId: string; readonly assets?: { readonly files: readonly WorkerFile[] } },
  { folder, label }: { readonly folder: string; readonly label: string },
): Promise<unknown> {
  const { client, io } = target;
  const name = FIELD_TARGETS["cf-app"].deploy;
  // The token of an upload can end before a slow upload does. Cloudflare keeps the files, so another round is short.
  for (let round = 0; round < 3; round++) {
    const data = (await callData(client, name, payload)) as {
      readonly upload?: readonly (readonly string[])[];
    };
    if (!data.upload) return data;
    await sendWorkerFiles(client, payload.cardId, folder, payload.assets?.files ?? [], data.upload, {
      ...(io.sleep ? { sleep: io.sleep } : {}),
      note: (line) => io.err(`kitshn: ${label}${line}`),
    });
  }
  return fail("The upload took too long. The previous version stays live. Run the deploy again.");
}

/** Resolve before building, hashing or asking for consent. Never mutate the saved recipe. */
function resolveSiteHooks(app: App, deployed: ReadonlyMap<string, string>, preview: boolean, io: CliIo): App {
  const site = app.site;
  const active = site?.active;
  if (!site || !active?.hooks) return app;
  const hooks = Object.fromEntries(
    Object.entries(active.hooks).map(([name, hook]) => {
      const target = hook.target;
      if (target.kind !== "app") return [name, hook];
      const cardId = deployed.get(target.app);
      if (!cardId)
        return fail(
          `Hook ${name} needs ${target.app} in this ${preview ? "preview" : "deployment"}. Deploy the full recipe with that app enabled, or bind an existing card explicitly.`,
        );
      io.out(`kitshn: hook ${name} → ${target.app} (${cardId}) ${target.method ?? "POST"} ${target.path}`);
      return [
        name,
        {
          ...hook,
          target: {
            kind: "card" as const,
            cardId,
            path: target.path,
            ...(target.method ? { method: target.method } : {}),
          },
        },
      ];
    }),
  );
  return { ...app, site: { ...site, active: { ...active, hooks } } };
}

/**
 * The cards that a sibling hook may bind to: the apps deployed earlier in this run, and for a production `--app` run,
 * the production cards that the stored recipe of the last full production deploy names (`deploy.recipe_read`). A pull
 * request run binds only to what it deployed itself, never to a production card. With no stored recipe, a single-app
 * run binds nothing, so its hook fails and asks for a full deploy.
 */
async function siblingCards(
  client: OpClient,
  repo: string,
  apps: Readonly<Record<string, App>>,
  deployed: ReadonlyMap<string, string>,
  only: string | null,
  preview: boolean,
): Promise<ReadonlyMap<string, string>> {
  const app = only === null ? undefined : apps[only];
  const hooksSibling = Object.values(app?.site?.active?.hooks ?? {}).some(
    (hook) => hook.target.kind === "app",
  );
  if (only === null || preview || !hooksSibling) return deployed;
  // By repo, so a Site with no `card:` (its card is ensured) or newly added to the recipe still finds its siblings.
  const answer = await client.call("deploy.recipe_read", { repo });
  const stored = answer.ok ? Schema.decodeUnknownOption(StoredRecipe)(answer.data) : Option.none();
  // Only the recipe of this repository names its siblings. GitHub names are case-insensitive; kitshn stores lower case.
  if (Option.isNone(stored) || stored.value.repo.toLowerCase() !== repo.toLowerCase()) return deployed;
  const cards = new Map(deployed);
  for (const [key, cardId] of Object.entries(stored.value.current.cards)) {
    const sibling = apps[key];
    // A sibling that now names another card must deploy first, so never bind to the card it left.
    const named = sibling === undefined ? null : cardOf(key, sibling);
    if (key !== only && sibling !== undefined && !cards.has(key) && (named === null || named === cardId))
      cards.set(key, cardId);
  }
  return cards;
}

/** Deploys one app with its plugin's deploy op. Returns its production card and the lines to print, or null when skipped. */
async function deployApp(
  target: remote.Remote,
  dir: string,
  key: string,
  label: string,
  app: App,
  gh: GithubRunContext,
  deployParams: DeployParams,
  artifact: Artifact | null,
  deployedCards: ReadonlyMap<string, string>,
  recipe: RecipeId,
  room: string | undefined,
): Promise<{ readonly cardId: string; readonly prodCardId: string; readonly lines: string[] } | null> {
  const { client, io } = target;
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

  if (field === "site" && !(preview && gh.action === "closed"))
    app = resolveSiteHooks(app, deployedCards, preview, io);
  const built =
    field === "site" && !(preview && gh.action === "closed")
      ? buildSite(dir, key, label, app.site!, cardOf(key, app) !== null, artifact, io)
      : app.file
        ? {
            folder: dirname(insideRepo(dir, app.file.path, "the file")),
            paths: [basename(app.file.path)],
          }
        : null;
  const files = built?.paths.map((path) => ({
    path,
    contentType: contentType(path),
    sha256: createHash("sha256")
      .update(readFileSync(join(built.folder, path)))
      .digest("hex"),
  }));
  const ownCardId = cardOf(key, app);
  const prod =
    ownCardId === null
      ? isEnsuredField(field)
        ? await ensureCard(
            client,
            inWorkflow(io) || gh.eventName !== null ? null : await fromHere(target, dir, key, app, room),
            key,
            field,
            app,
            io,
            files && (await jobSpecHash({ site: app.site, files })),
          )
        : fail(`unreachable: ${key} has no card.`)
      : { cardId: ownCardId, pendingMove: null, ingress: null };
  const prodCardId = prod.cardId;
  // Refuse an unverified LAN card, then an unsupported or unauthorized gateway, before sending source, secrets or
  // starting the app. A LAN app has no previews.
  if (ingressOf(app) === "lan") await requireLan(client, key, prodCardId, prod.ingress, app);
  if (!preview) await configureGateway(client, io, app, prodCardId, label);
  let targetCardId = prodCardId;
  const done = (lines: string[]) => ({ cardId: targetCardId, prodCardId, lines });
  let environment = "prod";
  let previewHostname: string | null = null;

  if (pr !== null && previewPattern !== undefined) {
    previewHostname = previewPattern.replaceAll("{pr}", String(pr));
    environment = `pr-${pr}`;
    if (gh.action === "closed") {
      const previewId = previewCardIdOf(prodCardId, pr);
      // A preview made before the recipe moved to a site still runs the driver of the production card.
      const from = prod.pendingMove?.from;
      const runs = from === undefined ? field : PLUGIN_FIELDS.find((each) => ensuredDriverOf(each) === from);
      if (runs === "compose" || runs === "cf-app" || runs === "site")
        await removePreview(client, previewId, runs);
      await callData(client, "deploy.preview_remove", { cardId: prodCardId, pr });
      return done([`removed preview pr-${pr} (${previewId})`]);
    }
    if (prod.pendingMove !== null) {
      io.out(`kitshn: ${label}skipped (${prod.pendingMove.note}).`);
      return null;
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

  /** The subscriptions of this app. Only a production deploy changes them. */
  const events = preview ? {} : broughtBy(app, { appCard: prodCardId, machine: null }, recipe, io.env);
  switch (field) {
    case "compose": {
      const compose = app.compose!;
      const env = await appEnv(client, io, app, targetCardId, preview, deployParams, prodCardId);
      const hostnames = previewHostname !== null ? [previewHostname] : hostnamesOf(compose.hostname);
      const dump = backup?.dump && backup.service ? { service: backup.service, command: backup.dump } : null;
      // Always sent, so an Action that the recipe drops leaves the card body too.
      const actions = app.actions ?? {};
      // K-906: only a preview sends its cap; the Worker forwards it only for a preview card too.
      const limits = app.previews?.limits;
      const previewLimits: PreviewLimitsField =
        previewHostname !== null && limits !== undefined ? { previewLimits: limits } : {};
      const commit = commitOf(dir, io.env);
      return done(
        await deployComposeBundle(
          target,
          dir,
          targetCardId,
          key,
          environment,
          compose,
          hostnames,
          env,
          dump,
          { actions, ...events },
          previewLimits,
          commit,
        ),
      );
    }
    case "cf-app": {
      const cfApp = app["cf-app"]!;
      // First of all: a missing key must cost no build, no storage and no upload.
      const resolved = await appEnv(client, io, app, targetCardId, preview, deployParams, prodCardId);
      if (cfApp.assets !== undefined) {
        prepareArtifact(dir, key, label, cfApp.assets.folder, Boolean(cfApp.build), artifact, io.env, io);
      }
      let moduleCode: string;
      if (workerNeedsBundle(cfApp)) {
        const work = mkdtempSync(join(tmpdir(), "kitshn-worker-"));
        try {
          moduleCode = bundleWorker(
            dir,
            {
              main: cfApp.main,
              compatibilityDate: cfApp.compatibilityDate,
              ...(cfApp.build === undefined ? {} : { build: cfApp.build }),
              ...(cfApp.durableObjects === undefined ? {} : { durableObjects: cfApp.durableObjects }),
            },
            work,
          ).module;
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      } else moduleCode = moduleThatFits(readRepoFile(dir, cfApp.main));

      const assets = cfApp.assets && workerFiles(insideRepo(dir, cfApp.assets.folder, "the assets folder"));

      // A literal or a value of the env goes to the Worker as a plain var, a secret as a secret binding.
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

      const payload = {
        cardId: targetCardId,
        module: moduleCode,
        compatibilityDate: cfApp.compatibilityDate,
        ...(cfApp.compatibilityFlags === undefined ? {} : { compatibilityFlags: cfApp.compatibilityFlags }),
        ...(assets === undefined
          ? {}
          : {
              assets: {
                ...assets,
                ...(cfApp.assets?.runWorkerFirst === undefined
                  ? {}
                  : { runWorkerFirst: cfApp.assets.runWorkerFirst }),
              },
            }),
        ...(cfApp.kv === undefined ? {} : { kv: cfApp.kv }),
        ...(cfApp.durableObjects === undefined ? {} : { durableObjects: cfApp.durableObjects }),
        ...(cfApp.crons === undefined ? {} : { crons: cfApp.crons }),
        ...(Object.keys(vars).length === 0 ? {} : { vars }),
        ...(Object.keys(secrets).length === 0 ? {} : { secrets }),
        ...(hostnames === undefined ? {} : { hostnames }),
        ...events,
      };

      const data = await deployWorker(target, payload, {
        folder: cfApp.assets?.folder === undefined ? dir : join(dir, cfApp.assets.folder),
        label,
      });
      const script = isRecord(data) ? String(data["script"]) : "?";
      const urls = (hostnames ?? []).map((h) => `https://${h}`);
      const observed = isRecord(data) ? data["observedVersion"] : undefined;
      if (typeof observed === "string")
        io.err(
          "kitshn: Cloudflare reported matching Worker code on version " + observed + " at 100% traffic.",
        );
      return done([`Worker ${script}`, ...urls]);
    }
    case "site":
    case "file": {
      const { site } = app;
      if (!built || !files) return fail("Missing Site artifact.");
      const hostnames = previewHostname
        ? [previewHostname]
        : site?.hostname === undefined
          ? undefined
          : [...hostnamesOf(site.hostname)];
      const manifest = site
        ? {
            key,
            move: ownCardId === null && !preview,
            hostnames,
            runsOn: site.runsOn,
            active: site.active,
            // A recipe describes the whole release. Removing spa clears an earlier machine fallback.
            spa: site.spa ?? false,
            autoindex: site.autoindex,
            headers: site.headers,
            commit: commitOf(dir, io.env),
            files,
          }
        : // A page of one file, as `kitshn publish` makes it. The card keeps its addresses.
          { key: "site", move: false, files };
      const requestId = io.env["GITHUB_RUN_ID"] ? "github-" + io.env["GITHUB_RUN_ID"] : undefined;
      const plan = (await callData(client, FIELD_TARGETS[field].deploy, {
        cardId: targetCardId,
        requestId,
        manifest,
        ...events,
      })) as SiteRelease;
      if (!plan?.revision) return fail("release.deploy returned no revision.");
      if (plan.placeId === PLACE_EDGE_ID && ingressOf(app) === "lan")
        return fail(
          `${key} asks for LAN ingress, but release.deploy plans ${targetCardId} on place-edge. kitshn sent no files.`,
        );
      if (plan.leftOut) io.err(`kitshn: ${label}Left out in previews: ${plan.leftOut.join(", ")}.`);
      const ref = { cardId: targetCardId, revision: plan.revision };
      if (plan.state === "staging") {
        if (plan.placeId === PLACE_EDGE_ID) {
          const rules = edgeSiteRulesProblem(built.folder, built.paths);
          if (rules) return fail(`${rules} kitshn uploaded no files. The current release stays.`);
          await uploadSiteFiles({
            client,
            ref,
            folder: built.folder,
            paths: files.map(({ path }) => path),
            sleep: io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
            note: (line) => io.err(`kitshn: ${label}${line}`),
          });
        } else {
          await withBundle("site", built.folder, built.paths, async (bundle) => {
            const sessionKey = await newSessionKey();
            const started = await callData(client, "release.bundle", {
              ...ref,
              manifest,
              key: sessionKey.thumbprint,
            });
            await openBundleSession(target, targetCardId, bundle, started, sessionKey, {
              values: {},
              secretKeys: new Set(),
            });
          });
        }
      }
      let result = plan;
      const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      let waited = 0;
      let copying = 0;
      for (let attempt = 0; result.state !== "confirmed"; attempt++) {
        // A live release only waits for its address, and a new address can need most of a minute. Each try can write
        // on the server, so the longer wait asks less often.
        const longer = attempt >= RELEASE_TRIES;
        if (longer && (result.state !== "routing" || waited >= ROUTE_WAIT_MS)) break;
        if (attempt === RELEASE_TRIES)
          io.err(`kitshn: ${label}The release is live. Waiting up to a minute for its address to answer.`);
        if (attempt > 0) {
          const pause = longer ? 4000 : 1000;
          waited += pause;
          await sleep(pause);
        }
        result = (await callData(client, "release.activate", {
          ...ref,
          ...(result.state === "staging" || result.state === "activating" ? { manifest } : {}),
        })) as SiteRelease;
        if (result.revision !== plan.revision) return fail("The release reply names another revision.");
        if (result.state === "cleanup") break;
        if (result.copying) {
          // The Site moves to a machine, and works as before until all of its files are there.
          if (result.copying !== copying)
            io.err(`kitshn: ${label}The app moves to its machine. Files left: ${result.copying}.`);
          copying = result.copying;
          attempt = waited = 0;
        }
      }
      const again = requestId ? "Run this workflow run again" : "Run the same command again";
      if (result.state === "cleanup")
        io.err(
          `kitshn: The Site ${targetCardId} is live, but its old app is not removed yet. ${again} to finish.`,
        );
      // `routing`: the release is current and serves its files; kitshn has not yet seen its route, and retires a
      // moved app only after it does. `staging` and `activating`: the release is not current, the previous one serves.
      else if (result.state === "routing")
        return fail(
          `Site release ${plan.revision} is active on ${targetCardId}, but kitshn has not ` +
            `confirmed its route yet. A moved app stays until then. ${again} to finish.`,
        );
      else if (result.state !== "confirmed")
        return fail(
          `Site release ${plan.revision} is not active (${result.state}). Any previous release remains in place. ` +
            `${again} with the same build to finish.`,
        );
      // A machine serves the one file of a page at its own path, and only the edge also at the plain address.
      const path = site || plan.placeId === PLACE_EDGE_ID ? "" : "/" + encodeURIComponent(files[0]!.path);
      return done([
        plan.state === "confirmed"
          ? `no changes, already live as release ${plan.revision}`
          : `${files.length} file(s) as release ${plan.revision}`,
        ...(result.hostnames ?? hostnames ?? []).map((host) => "https://" + host + path),
      ]);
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
    case "service": {
      const env = await appEnv(client, io, app, targetCardId, preview, deployParams, prodCardId);
      const status = await deployService(
        target,
        dir,
        app,
        serviceInput(app.service!, { cardId: targetCardId, key, environment, env }),
        events,
      );
      return done([`${app.service!.command.join(" ")}`, JSON.stringify(status)]);
    }
    case "card-actions": {
      // Always sent, so an Action that the recipe drops leaves the card body too.
      const actions = app.actions ?? {};
      const set = { cardId: targetCardId, actions };
      saysStopped(io, targetCardId, await callData(client, FIELD_TARGETS["card-actions"].deploy, set));
      const scheduled = Object.values(actions).filter((action) => action.schedule !== undefined).length;
      return done([`${Object.keys(actions).length} Action(s), ${scheduled} scheduled`]);
    }
    case "plugin": {
      const plugin = app.plugin!;
      const env = (await appEnv(client, io, app, targetCardId, preview, deployParams, prodCardId)).values;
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
async function deploy(
  asking: remote.Remote,
  dir: string,
  only: string | null,
  { to, room }: { readonly to: string | undefined; readonly room: string | undefined },
): Promise<number> {
  if (inWorkflow(asking.io) && (to !== undefined || room !== undefined))
    return usage("A workflow run takes no --to and no --room. Name the card or the Room in the recipe.");
  const direct = throughUpdate(inWorkflow(asking.io) ? { ...asking, approvalMs: null } : asking);
  const { client, io } = withApprovals(direct, { resumes: true });
  // Before the recipe runs: the params file leaves the disk, so no repo code reads it.
  const deployParams = readDeployParams(io);
  const context = await deployContext(client);
  const loaded = loadRecipe(dir, io, contextZones(context, io), deployParams.secrets);
  let apps = loaded.apps;
  if (only !== null && !Object.hasOwn(apps, only)) return usage(`No app has the key ${only}.`);
  if (to !== undefined) {
    const [key, another] = only === null ? Object.keys(apps) : [only];
    if (key === undefined || another !== undefined)
      return usage("--to names the card of one app. Choose the app with --app.");
    const { cards } = await remote.readState(client);
    const card =
      pickNamed(cards, to, "cards", ({ id, title }) => ({ id, label: title })) ??
      usage(`No card has the id or name ${to}.`);
    const { suggest: _suggest, ...app } = apps[key]!;
    apps = { ...apps, [key]: { ...app, card: card.id } };
  }
  if (
    room !== undefined &&
    !Object.entries(apps).some(([key, app]) => (only ?? key) === key && cardOf(key, app) === null)
  )
    return usage("--room is for the first deploy of an app. This recipe names its cards.");
  const ordered = deployOrder(apps);
  if ("error" in ordered) return fail(ordered.error);
  const gh = readGithubContext(io.env);
  const closing = gh.eventName === "pull_request" && gh.action === "closed";
  const keys = Object.keys(apps);
  const artifacts = artifactsByApp(keys, io.env);
  if (!(artifacts instanceof Map)) return fail(artifacts.error);
  const order = closing ? [...ordered.order].reverse() : ordered.order;
  const results = new Map<string, AppResult>();
  const deployedCards = new Map<string, string>();
  const cards: Record<string, string> = {};
  /** An app waits for an Ask: it is not a failure, so the run exits 3 unless another app failed. */
  let failed = false;
  for (const key of order) {
    if (only !== null && key !== only) continue;
    const app = apps[key]!;
    const label = keys.length === 1 ? "" : `[${key}] `;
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
        withApprovals(direct, { label, resumes: true }),
        dir,
        key,
        label,
        app,
        gh,
        deployParams,
        artifacts.get(key) ?? null,
        await siblingCards(
          client,
          `${loaded.inputs.repo.owner}/${loaded.inputs.repo.name}`,
          apps,
          deployedCards,
          only,
          gh.eventName === "pull_request" || closing,
        ),
        { source: loaded.source, revision: commitOf(dir, io.env) },
        room,
      );
      if (deployed !== null) {
        cards[key] = deployed.prodCardId;
        if (!closing && (gh.eventName !== "pull_request" || deployed.cardId !== deployed.prodCardId))
          deployedCards.set(key, deployed.cardId);
        io.out(`kitshn: ${label}deployed ${deployed.cardId}: ${deployed.lines.join(" ")}`);
      }
      results.set(key, "done");
    } catch (error) {
      const known = plainError(error, client.server);
      if (!(known instanceof AskedError)) failed = true;
      io.err(`kitshn: ${label}${known instanceof CliError ? known.message : errorText(known)}`);
      results.set(key, "failed");
    }
  }
  // Only a production deploy stores the recipe and keeps its subscriptions in step: a preview or a skipped branch never
  // changes them, and kitshn refuses event ops to a pull request run.
  const production = gh.eventName !== "pull_request" && Object.keys(cards).length > 0;
  if (production) for (const line of await fallbackProblems(dir, apps)) io.err(`kitshn: warning: ${line}`);
  const synced = production
    ? await syncSubscriptions(
        client,
        io,
        apps,
        cards,
        { source: loaded.source, revision: commitOf(dir, io.env) },
        null,
      )
    : "ok";
  const viewed = production ? await syncViews(client, io, apps, cards) : "ok";
  // After the subscriptions, because their approvals cover the recipe too. Only the GitHub repo can save it.
  if (production && (io.env["GITHUB_ACTIONS"] === "true" || hasOidc(io.env)))
    await saveRecipe(client, io, loaded, cards, Object.keys(deployParams.values));
  if (failed || synced === "failed" || viewed === "failed") return EXIT.failed;
  const done = [...results.values()].filter((result) => result === "done").length;
  if (synced === "ok" && viewed === "ok" && done === results.size) return EXIT.ok;
  io.err(waitsText(done > 0));
  return EXIT.asked;
}

/**
 * A production deploy stores its compiled recipe on the Worker (`deploy.recipe_save`), so the map, MCP and agents read
 * it without running repo code. A preview never stores one. A failure only warns: the apps are deployed.
 */
async function saveRecipe(
  client: OpClient,
  io: CliIo,
  loaded: LoadedRecipe,
  cards: Record<string, string>,
  params: readonly string[],
) {
  const answer = await client.call("deploy.recipe_save", snapshotOf(loaded, cards, io.env, params));
  if (!answer.ok)
    io.err(
      `kitshn: warning: the compiled recipe was not stored (${"error" in answer ? answer.error.message : "it waits for approval"}).`,
    );
  else if (isRecord(answer.data) && Array.isArray(answer.data["kept"]))
    io.err(
      `kitshn: the approvals of this run do not cover the stored recipe of ${answer.data["kept"].join(", ")}. The map goes on with the one from before, if there is one.`,
    );
}

// ── logs ─────────────────────────────────────────────────────────────────────

/**
 * The input of `<plugin>.logs` beyond `cardId`. The Worker and the daemon own the op schemas, so the CLI knows only
 * the built-ins; a custom plugin gets `{ cardId }`. Revisit when the OpRegistry lists plugin op inputs.
 */
function logsInput(kind: string, cardId: string, tail: number, now: number): object {
  if (kind === "compose") return { cardId, tail };
  if (kind === "service") return { cardId, lines: tail };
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
      if (typeof line === "string") io.out(line);
      else if (isRecord(line))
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
  socket.binaryType = "arraybuffer";
  let output = Promise.resolve();
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("message", ({ data }) => {
        // Keep text and binary frames in order even when stdout needs time to drain.
        output = output.then(() =>
          typeof data === "string" ? io.out(data) : io.write(new Uint8Array(data)),
        );
        void output.catch(reject);
      });
      socket.addEventListener("close", () => resolve(output));
      socket.addEventListener("error", () => reject(new CliError(`The live tail at ${url} failed.`)));
      signal?.addEventListener("abort", () => socket.close());
    });
  } finally {
    socket.close();
  }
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
  client: remote.NamedClient,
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
    const key = Object.keys(cards).find((each) => cards[each] === client.card());
    const app = key === undefined ? undefined : apps[key];
    if (key !== undefined) {
      const kind = storedPluginKind(key, app);
      if (kind) return kind;
    }
  }
  if (!existsSync(join(dir, RECIPE_FILE))) {
    // A caller that may not read the recipe still sees what kind of app it is.
    const state = await remote.readState(client).catch(() => null);
    const look = state && remote.findCard(state, cardId)?.look;
    const seen = Object.entries(DRIVERS).find(([driver]) => driver === look)?.[1].logs?.ops[0];
    return (
      seen?.split(".")[0] ?? usage(`Name the plugin of ${cardId} with --plugin, such as --plugin compose.`)
    );
  }
  await warnUntrusted(dir, io, await deployContext(client));
  const apps = loadRecipe(dir, io, offlineZones(io.env)).apps;
  const entry = Object.entries(apps).find(([key, app]) => cardOf(key, app) === client.card());
  if (entry === undefined)
    return usage(`No app of ${RECIPE_FILE} deploys to ${cardId}. Name it with --plugin.`);
  return pluginKindOf(entry[1]);
}

// ── restart, rollback, redeploy (#384) ───────────────────────────────────────

async function restart(client: OpClient, io: CliIo, cardId: string, service: string | undefined) {
  const data = (await callData(client, "compose.restart", {
    cardId,
    ...(service === undefined ? {} : { service }),
  })) as BuiltinOutput<"compose.restart">;
  io.out(
    `kitshn: restarted ${service ?? "every service"} of ${cardId}${data.releaseTag === null ? "" : ` (release ${data.releaseTag})`}.`,
  );
  return EXIT.ok;
}

/**
 * Starts a release that the machine keeps. With the recipe of the app in `dir`, the CLI reads its env as a deploy does
 * (stores, then `KITSHN_<KEY>` params); else kitshn reads it from the stores that the caller may use.
 */
async function rollback(client: OpClient, io: CliIo, dir: string, word: string, release: string | undefined) {
  let envOfCard = async (_cardId: string): Promise<AppEnv | undefined> => undefined;
  if (existsSync(join(dir, RECIPE_FILE))) {
    const deployParams = readDeployParams(io);
    const loaded = loadRecipe(dir, io, contextZones(await deployContext(client), io), deployParams.secrets);
    envOfCard = async (cardId) => {
      const app = Object.entries(loaded.apps).find(([key, each]) => cardOf(key, each) === cardId)?.[1];
      return app && appEnv(client, io, app, cardId, false, deployParams);
    };
  }
  // The env of the app follows from the id, so a name has to become one before the call goes out again.
  const names = remote.byName(client, word);
  const send = async () => {
    const cardId = names.card()!;
    const env = await envOfCard(cardId);
    return client.call("compose.rollback", {
      cardId,
      ...(release === undefined ? {} : { releaseTag: release }),
      ...(env === undefined ? {} : { env: env.values, secretKeys: [...env.secretKeys] }),
    });
  };
  let answer = await send();
  if (!answer.ok && "error" in answer && (await names.again(answer.error))) answer = await send();
  const data = dataOf(client, "compose.rollback", answer) as BuiltinOutput<"compose.rollback">;
  io.out(
    `kitshn: ${names.card()} runs release ${data.releaseTag}${data.commit === null ? "" : ` (commit ${data.commit.slice(0, 7)})`}, after ${data.previousReleaseTag ?? "none"}. Kept: ${data.retainedReleases.join(", ")}.`,
  );
  return EXIT.ok;
}

async function redeploy(client: OpClient, io: CliIo, cardId: string, rebuild: boolean) {
  const data = (await callData(client, "deploy.redeploy", {
    cardId,
    ...(rebuild ? { rebuild: true } : {}),
  })) as BuiltinOutput<"deploy.redeploy">;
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

/** `share localhost:<port> --card`: an address of a card that stays. */
async function sharePort(target: remote.Remote, port: number, cardId: string, hostname: string) {
  const { io } = target;
  const data = await callData(target.client, "localhost.share", { cardId, hostname, port });
  io.out(`https://${hostname}`);
  if (isRecord(data) && data["online"] === false)
    io.err(`kitshn: nothing listens on port ${port} yet; the address shows the offline page until it does.`);
  if (isRecord(data) && typeof data["endsAt"] === "number")
    io.err(`kitshn closes this address at ${remote.clockTime(data["endsAt"])}, as approved.`);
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

async function op(
  client: OpClient,
  mcp: McpTarget,
  io: CliIo,
  name: string,
  json: string | undefined,
  options: CallOptions,
) {
  let input: unknown = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json);
    } catch {
      const shown = json.length > SHOWN_INPUT_CHARS ? `${json.slice(0, SHOWN_INPUT_CHARS)}…` : json;
      return usage(`The input of ${name} is not JSON: ${shown}`);
    }
  }
  const answer = await client.call(name, input, options);
  if (!answer.ok && "error" in answer && answer.error.message === `No op ${name}.`) {
    const { tools } = await toolDescriptors(mcp).catch(() => ({ tools: [] }));
    return fail(
      unknownOp(
        name,
        tools.map((tool) => tool.name),
        io.scope,
      ),
    );
  }
  io.out(JSON.stringify(dataOf(client, name, answer), null, 2));
  return EXIT.ok;
}

// ── main ─────────────────────────────────────────────────────────────────────

export const OPTIONS = {
  level: { type: "string" },
  until: { type: "string" },
  approver: { type: "string" },
  op: { type: "string", multiple: true },
  permanent: { type: "boolean" },
  unrestricted: { type: "boolean" },
  "no-approver": { type: "boolean" },
  "ask-at-page": { type: "boolean" },
  "require-passkey": { type: "boolean" },
  "no-require-passkey": { type: "boolean" },
  preview: { type: "boolean" },
  confirm: { type: "string" },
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
  allow: { type: "string", multiple: true },
  check: { type: "boolean" },
  upstream: { type: "string" },
  sites: { type: "boolean" },
  "no-build": { type: "boolean" },
  cwd: { type: "string" },
  secrets: { type: "string", multiple: true },
  "no-stdin": { type: "boolean", short: "n" },
  stdin: { type: "boolean" },
  "stdin-file": { type: "string" },
  detach: { type: "boolean" },
  notify: { type: "boolean" },
  json: { type: "boolean" },
  plan: { type: "string" },
  sh: { type: "string" },
  script: { type: "string" },
  timeout: { type: "string" },
  "wait-for-approval": { type: "string" },
  user: { type: "string" },
  follow: { type: "boolean" },
  window: { type: "string" },
  kind: { type: "string" },
  cursor: { type: "string" },
  service: { type: "string" },
  release: { type: "string" },
  rebuild: { type: "boolean" },
  ttl: { type: "string" },
  "per-minute": { type: "string" },
  "per-day": { type: "string" },
  "per-visitor": { type: "string" },
  room: { type: "string" },
  machine: { type: "string" },
  public: { type: "boolean" },
  view: { type: "string" },
  may: { type: "string", multiple: true },
  "may-without-asking": { type: "string", multiple: true },
  loads: { type: "string", multiple: true },
  new: { type: "boolean" },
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
export const SERVER_COMMANDS: ReadonlySet<string> = new Set(
  COMMAND_SPECS.filter((spec) => spec.scope === "app" && spec.server).map((spec) => spec.name),
);
/** Every command of `runCli`. */
export const COMMANDS: ReadonlySet<string> = new Set(
  COMMAND_SPECS.filter((spec) => spec.scope === "app").map((spec) => spec.name),
);
/** The commands whose first word is a card. `access`, `ready`, `connect` and `publish --to` read the map themselves. */
const CARD_FIRST: ReadonlySet<string> = new Set(["restart", "redeploy", "logs", "jobs", "do", "stats"]);
/** The commands that exit with the code of a remote command, as `jobs logs --follow` does: a failure of kitshn exits 255. */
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
function serverOf(
  serverFlag: string | undefined,
  io: CliIo,
  call: CallOptions,
  approvalMs: number | null,
  quiet = false,
) {
  const server = serverFlag ?? io.env["KITSHN_SERVER"] ?? "";
  if (!URL.canParse(server))
    return missing(
      server === ""
        ? "no kitshn server named. Pass --server <url>, or set it once for this shell:\n  export KITSHN_SERVER=https://kitshn.example.com"
        : `${server} is no address. Pass the address of your kitshn, such as --server https://kitshn.example.com.`,
    );
  const fetcher = io.fetch ?? fetch;
  const store = io.login ?? systemStore(io.env);
  const auth = io.credentials ?? credentials(server, io.env, fetcher, store);
  const identity =
    io.credentials || serviceToken(io.env) || hasOidc(io.env)
      ? undefined
      : identityClient(new URL(server).origin, store, fetcher, io, quiet);
  const target: remote.Remote = {
    client: remote.githubMasked(
      opClient(server, identity?.credentials ?? auth, fetcher, call, identity?.renew),
      io,
    ),
    io,
    fetch: fetcher,
    login: store,
    approvalMs,
  };
  return { server, fetcher, store, auth, target, identity };
}

/** `kitshn help [<command>]` and `kitshn <command> --help`: the overview, or the help of one command. */
function help(name: string | undefined, io: CliIo, scope: Scope): number {
  if (name === undefined) {
    io.out(overview(scope, io.color));
    return EXIT.ok;
  }
  const text = commandHelp(name, scope, io.color);
  if (text === null) {
    io.err(`kitshn: ${unknownCommand(name, scope)}`);
    return EXIT.usage;
  }
  io.out(text);
  return EXIT.ok;
}

/**
 * `kitshn __complete`: one Tab, or with `--refresh` the read of the names for the next one (completion.ts). It uses the
 * credentials of `io` for the server of the line only, and it never prints an error.
 */
async function complete(argv: readonly string[], io: CliIo): Promise<number> {
  const tab = tabOf(argv, io.scope ?? "app");
  if (tab === null) return EXIT.usage;
  const caller = () => (io.caller === undefined ? callerOf(tab.plan, io.env, null) : io.caller);
  const login = io.login ?? systemStore(io.env);
  const source = (whose: Caller): Source => {
    const ambient = io.env["KITSHN_SERVER"] ?? "";
    const same = URL.canParse(ambient) && new URL(ambient).origin === new URL(whose.server).origin;
    const env = tab.plan.server === null || same ? io.env : stripAmbientCredentials(io.env);
    const fetcher = io.fetch ?? fetch;
    return {
      caller: whose,
      login,
      fetch: fetcher,
      credentials: () => io.credentials ?? credentials(whose.server, env, fetcher, login),
    };
  };
  if (tab.refresh) {
    const whose = caller();
    if (whose !== null) await refreshNames(source(whose));
    return EXIT.ok;
  }
  const lines = await answerTab(tab, {
    names: async (waitMs) => {
      const whose = caller();
      return whose === null
        ? "no-server"
        : keptNames(whose, login, () => refreshNames(source(whose)), waitMs);
    },
    live: async (wants, names, waitMs) => {
      const whose = caller();
      return whose === null ? "no-server" : liveNames(source(whose), wants, names, waitMs);
    },
  });
  for (const line of lines ?? []) io.out(line);
  return EXIT.ok;
}

/** Runs one CLI command. Never throws a `CliError`: it prints it and returns the exit code. */
export async function runCli(typed: readonly string[], io: CliIo): Promise<number> {
  const argv = withDefaults(typed);
  // The words after `--` are the remote command of `run` and `ssh`; kitshn reads none of their flags.
  const split = argv.indexOf("--");
  const own = commandFirst(split < 0 ? argv : argv.slice(0, split));
  const tail = split < 0 ? [] : argv.slice(split + 1);
  if (own[0] === COMPLETE_COMMAND) return complete(argv, io);
  const scope = io.scope ?? "app";
  let command: string | undefined;
  let sub: string | undefined;
  let json = false;
  /** Where the calls of this command go. */
  let server: string | undefined;
  try {
    const loose = parseArgs({
      args: [...own],
      options: OPTIONS,
      allowPositionals: true,
      strict: false,
    }).positionals;
    command = loose[0];
    sub = loose[1];
    // Help needs no server and no login, so it goes before every other check.
    const helpFlag = own.includes("--help") || own.includes("-h");
    if (command === undefined && (argv.length === 0 || helpFlag)) return help(undefined, io, scope);
    const problem = validateCommand(argv, scope);
    if (problem !== null) return usage(problem);
    if (command === "help") return help(loose[1] ?? (helpFlag ? "help" : undefined), io, scope);
    if (command !== undefined && !COMMANDS.has(command)) {
      io.err(`kitshn: ${unknownCommand(command, scope)}`);
      return EXIT.usage;
    }
    if (command !== undefined && helpFlag) {
      // `kitshn run box df -h` lacks its `--`: the `-h` belongs to `df`, so it must not print help and exit 0.
      if (REMOTE_EXIT.has(command) && !own.includes("--help") && loose.length > 1)
        return usage("Pass -- before remote command flags (for example: kitshn run <machine> -- df -h).");
      return help(command, io, scope);
    }
    if (command === "completion") {
      const shell = loose[1];
      if (shell === "install") {
        await (await import("./completion-install.ts")).installCompletion(loose[2], io);
        return EXIT.ok;
      }
      if (!isShell(shell) || loose.length > 2)
        return usage(
          `completion takes install, zsh, bash, fish or powershell${shell === undefined ? "" : `, not ${loose.slice(1).join(" ")}`}.`,
        );
      io.out(completionScript(shell));
      return EXIT.ok;
    }
    // `ssh-agent` has flags of its own: its `--env` is a switch.
    if (command === "ssh-agent")
      return await sshAgentCommand(
        own,
        tail,
        io,
        (server, call, wait) => serverOf(server, io, call, approvalWait(wait, io.env)).target,
      );
    let parsed;
    try {
      parsed = parseArgs({ args: [...own], options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      return usage(errorText(error));
    }
    const { values, positionals } = parsed;
    const rest = positionals.slice(1);
    json = values.json ?? command === "op";
    if (command === "ready" && rest.length === 0) return listReadiness(io, values.json);
    if (command === "skill") {
      const text = await showSkill(rest[1], io.env["KITSHN_SERVER"], skillText, io.err, io.fetch);
      await io.write(new TextEncoder().encode(text));
      return EXIT.ok;
    }
    const dir = resolve(io.cwd, values.dir ?? ".");
    if (values.dir !== undefined && !statSync(dir, { throwIfNoEntry: false })?.isDirectory())
      return usage(`The --dir folder ${dir} does not exist.`);
    // `check`, `types` and `try` stay local unless --server names a kitshn; KITSHN_SERVER alone does not.
    const localClient = () => {
      if (values.server === undefined) return null;
      server = values.server;
      if (!URL.canParse(values.server)) return usage("--server takes the address of a kitshn.");
      const fetcher = io.fetch ?? fetch;
      const login = io.login ?? systemStore(io.env);
      const client = opClient(
        values.server,
        io.credentials ?? credentials(values.server, io.env, fetcher, login),
        fetcher,
      );
      const approvalMs = approvalWait(values["wait-for-approval"], io.env);
      return withApprovals({ client, io, fetch: fetcher, login, approvalMs }).client;
    };
    if (command === "check") {
      const params = io.env["KITSHN_PARAMS_JSON"] ? readDeployParams(io, true).values : null;
      return (await check(dir, io, localClient(), params)) ? EXIT.ok : EXIT.failed;
    }
    if (command === "types") {
      await types(dir, io, localClient(), values.sites);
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
        {
          dir,
          app: values.app ?? null,
          port,
          env: values.env ?? [],
          check: values.check ?? false,
          build: !(values["no-build"] ?? false),
          upstream: values.upstream,
        },
        io,
        io.tryDeps ?? nodeTryDeps(),
      );
      return ok ? EXIT.ok : EXIT.failed;
    }
    if (command === undefined || !SERVER_COMMANDS.has(command))
      return usage("name a command, such as kitshn vault list. Run kitshn --help to see all commands.");
    // Every op of the command goes with its --passkey and --intent.
    const call: CallOptions = {
      passkey: values.passkey ?? false,
      ...(values.intent === undefined ? {} : { intent: values.intent }),
    };
    const {
      fetcher,
      store,
      auth,
      target: direct,
      identity,
    } = serverOf(values.server, io, call, approvalWait(values["wait-for-approval"], io.env), values.json);
    server = direct.client.server;
    const secrets = (values.secrets ?? [])
      .flatMap((value) => value.split(","))
      .filter((value) => value !== "");
    // The words of the line that name a card. A card that a recipe names is always an id.
    const word = !CARD_FIRST.has(command)
      ? undefined
      : command === "jobs" && remote.isJobCommand(rest[0])
        ? rest[1]
        : rest[0];
    /** The commands that go on in their own way after an approval take this one. Every other one waits in its client. */
    const asking = { ...direct, client: remote.byName(direct.client, word ?? values.card, secrets) };
    const target = withApprovals(asking);
    const { client } = target;
    if (command === "login")
      return await remote.login(
        server,
        io,
        fetcher,
        store,
        io.accessLogin ?? cloudflaredLogin,
        values.passkey ?? false,
      );
    if (command === "export") {
      if (rest.length > 0) return usage("export takes no argument. It writes to stdout.");
      return await (await import("./export.ts")).exportCopy(server, io, fetcher, store);
    }
    const mcp: McpTarget = { server, credentials: auth, fetch: fetcher };
    const required = (name: "card" | "hostname") => values[name] ?? usage(`${command} needs --${name}.`);
    const flags: remote.RunFlags = {
      cwd: values.cwd ?? null,
      env: envOf(values.env ?? []),
      secrets,
      allowKeys: values.allow ?? [],
      stdin: command === "do" ? (values.stdin ?? false) : !(values["no-stdin"] ?? false),
      ...(values.stdin ? {} : { stdinByDefault: io.stdinFile ? "refuse" : "drop" }),
      ...(values["stdin-file"] === undefined ? {} : { stdinFile: resolve(io.cwd, values["stdin-file"]) }),
      detach: values.detach ?? false,
      notify: values.notify ?? false,
      json: values.json ?? false,
      timeoutMs: timeoutOf(values.timeout),
      sh: values.sh,
      ...(values.script === undefined ? {} : { script: values.script }),
    };
    switch (command) {
      case "usage": {
        if (rest.length) return usage("Use kitshn usage [--plan free|paid] [--json].");
        if (values.plan !== undefined) {
          const plan = CLOUDFLARE_PLANS.find((each) => each === values.plan);
          if (plan === undefined) return usage("--plan takes free or paid.");
          const data = await callData(withApprovals(direct).client, "diagnostics.set_plan", { plan });
          io.out(values.json ? JSON.stringify(data) : `kitshn now takes the ${plan} plan.`);
          return EXIT.ok;
        }
        const response = await fetcher(new URL("/api/usage", server), {
          method: "GET",
          headers: await auth(),
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.timeout(READ_LIMIT_MS),
        });
        const body: unknown = await response.json().catch(() => null);
        checkPlan(response, body);
        if (response.status === 403) return fail("Reading usage requires control of the top Room.");
        if (!response.ok) return fail(`Cannot read usage (HTTP ${response.status}).`);
        const report = body as UsageSummary;
        if (!Array.isArray(report?.quotas) || !Array.isArray(report.causes))
          return fail("This server does not report usage by caller.");
        if (values.json) io.out(JSON.stringify(report));
        else {
          const count = (n: number) => n.toLocaleString("en-US");
          const paid = report.plan?.plan === "paid";
          io.out(`${paid ? "Paid" : "Free"} plan · ${safeText(report.day)} UTC`);
          for (const quota of report.quotas) {
            if (!quota.daily) continue;
            const used = quota.used === null ? "not measured" : count(quota.used);
            const share = quota.percent === null ? "" : ` (${quota.percent}%)`;
            io.out(
              `${safeText(quota.label)} · ${used} / ${count(quota.limit)}${quota.unit === "GB-s" ? " GB-s" : ""}${share}`,
            );
          }
          const month = monthLine(report);
          if (month !== null) {
            io.out(PAID_SHARE);
            io.out(month);
          }
          const refused = planRefused(report);
          if (refused !== null) io.out(`${refused} Change it with kitshn usage --plan free.`);
          if (overFreeLimit(report)) {
            io.out(OVER_FREE_LIMIT);
            if (report.plan?.assumed)
              io.out("If this account has the paid plan, run kitshn usage --plan paid.");
          }
          io.out("Top causes counted by kitshn");
          if (!report.causes.length) io.out("Nothing counted yet today.");
          for (const row of report.causes) {
            io.out(
              `${safeText(causeLabel(row.id))} · ${row.estimated ? "about " : ""}${count(row.rowsRead)} rows read · ${count(row.rowsWritten)} written · ${count(row.hits)} requests`,
            );
          }
          const estimates = estimateNote(report);
          if (estimates !== null) io.out(estimates);
          const unexplained = unexplainedRows(report);
          if (unexplained !== null) io.out(unexplained);
          if (report.spaces?.length) io.out("Rows by Durable Object, counted by Cloudflare");
          for (const space of report.spaces ?? [])
            io.out(
              `${safeText(spaceLabel(space))} · ${count(space.rowsRead)} rows read · ${count(space.rowsWritten)} written`,
            );
        }
        return EXIT.ok;
      }
      case "access":
        return await access(registering(client), mcp, io, rest, values, direct.approvalMs, identity);
      case "ready":
        return await ready(registering(client), mcp, io, rest, values);
      case "ls":
      case "show":
      case "whoami":
      case "draft":
        return await discover(command, registering(client), mcp, io, rest, values);
      case "deploy":
        return await deploy(withDomains(asking), dir, values.app ?? null, {
          to: values.to,
          room: values.room,
        });
      case "apply":
        return await apply(withApprovals(asking, { resumes: true }), dir, values.app ?? null, values.machine);
      case "restart":
        return await restart(client, io, rest[0] ?? usage("restart needs a card."), values.service);
      case "rollback":
        return await rollback(
          withApprovals(direct).client,
          io,
          dir,
          rest[0] ?? usage("rollback needs a card."),
          values.release,
        );
      case "redeploy":
        return await redeploy(
          client,
          io,
          rest[0] ?? usage("redeploy needs a card."),
          values.rebuild ?? false,
        );
      case "logs": {
        const tail = Number(values.tail ?? "200");
        if (!Number.isInteger(tail) || tail < 1 || tail > 5000)
          return usage("--tail takes a number from 1 to 5000.");
        const cardId = rest[0] ?? usage("logs needs a card.");
        const kind = await kindOfCard(client, io, dir, cardId, values.plugin);
        if (values.tail !== undefined && kind !== "compose" && kind !== "service")
          return usage(logLimitError(kind));
        return await logs(target, cardId, kind, values.live ?? false, tail);
      }
      case "publish":
        return await publish(withDomains(asking), rest[0] ?? "", {
          to: values.to,
          name: values.name,
          room: values.room,
          public: values.public ?? false,
          fresh: values.new ?? false,
          view:
            values.view === undefined
              ? undefined
              : {
                  name: values.view,
                  needs: [
                    ...(values.may ?? []).map((text) => wantOf(text, true)),
                    ...(values["may-without-asking"] ?? []).map((text) => wantOf(text, false)),
                  ],
                  loads: values.loads ?? [],
                },
          json,
        });
      case "address":
        return await address(withDomains(asking), rest[0] ?? "", rest[1] ?? "", { json });
      case "domains":
        return await domains(target, rest, { json });
      case "limits":
        return await limits(
          target,
          rest[0] ?? "",
          {
            perMinute: values["per-minute"],
            perDay: values["per-day"],
            perVisitorPerDay: values["per-visitor"],
          },
          { json },
        );
      case "share": {
        const port = portOf(rest[0] ?? "") ?? usage(SHARE_FILE);
        if (values.card !== undefined)
          return await sharePort(withApprovals(withDomains(asking)), port, values.card, required("hostname"));
        return await shareEphemeral(withApprovals(withDomains(asking)), {
          port,
          ttl: values.ttl,
          room: values.room,
          machine: values.machine,
          hostname: values.hostname,
          public: values.public ?? false,
        });
      }
      case "vault":
        return await vault(target, rest, tail, { raw: values.raw ?? false, allow: values.allow ?? [] });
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
        return await toolCall(asking, mcp, name, toolArguments(json, values.arg ?? []), {
          json: values.json ?? false,
          intent: values.intent,
        });
      }
      case "mcp":
        return await mcpStdio(mcp, io);
      case "run":
        // With no command, `remote.run` says what the line lacks, before anything is sent.
        if (values.sync === true && (values.sh !== undefined || rest.length + tail.length > 1))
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
      case "connection":
        return await (
          await import("./connection.ts")
        ).connection(
          { ...target, client: registering(client) },
          rest[0] ?? usage("connection needs a machine."),
          values.json ?? false,
        );
      case "stats": {
        const name = rest[0] ?? usage("stats needs a machine or a Compose card.");
        const window = windowOf(values.window);
        const kind = values.kind;
        const of =
          kind === undefined
            ? await remote.statsTarget(client, name)
            : kind === "place" || kind === "compose"
              ? ({ cardId: name, kind } as const)
              : usage(`--kind takes place or compose, not ${kind}.`);
        return await stats(target, of, window, values.json ?? false);
      }
      case "requests":
        if (!identity) return fail("Requests need a personal login. Remove service or workflow credentials.");
        await identity.command(rest, values.json ?? false, values.confirm);
        return EXIT.ok;
      case "asks": {
        if (rest[0] === undefined) return (await remote.asks(target, values.json ?? false)) ?? EXIT.ok;
        const which = () => rest[1] ?? usage(`asks ${rest[0]} needs an Ask id or its /ask link.`);
        if (rest[0] === "show") return await remote.showAsk(target, which(), json);
        if (rest[0] === "cancel") return await remote.cancelAsk(target, which(), json);
        if (rest[0] !== "wait") return usage(`asks takes show, wait or cancel, not ${rest[0]}.`);
        return await remote.waitAsk(target, which(), timeoutOf(values.timeout), values.json ?? false);
      }
      default: {
        const name = rest[0] ?? usage("op needs an op name, such as card.move.");
        if (values.input !== undefined && rest[1] !== undefined)
          return usage("op takes its input as an argument or with --input, not both.");
        // `--body` takes a file path only, so the two flags never share stdin.
        if (values.input === "-" && values.body === "-")
          return usage("--input - reads stdin, so --body - cannot: give --body a file path.");
        const json = values.input === undefined ? rest[1] : await inputText(io, values.input);
        const file = values.body === undefined ? undefined : resolve(io.cwd, values.body);
        if (file !== undefined && !statSync(file, { throwIfNoEntry: false })?.isFile())
          return usage(`The --body file ${file} does not exist.`);
        const body = file === undefined ? undefined : await openAsBlob(file);
        return await op(client, mcp, io, name, json, body === undefined ? {} : { body });
      }
    }
  } catch (caught) {
    const error = plainError(caught, server);
    if (!(error instanceof CliError)) throw error;
    // A bad argument shows the synopsis of its command, not the whole overview.
    const hint =
      error instanceof UsageError &&
      error.synopsis &&
      command !== undefined &&
      specsNamed(command, scope).length > 0
        ? `\n${usageHint(command, scope, sub)}`
        : "";
    if (json && error instanceof AskedError) io.out(JSON.stringify(error.json));
    const unread = command === "asks" && sub === "wait" && !(error instanceof UsageError);
    io.err(`kitshn: ${unread ? askStaysOpen(error.message) : error.message}${hint}`);
    if (error instanceof UsageError) return EXIT.usage;
    if (error instanceof AskedError) io.err(waitsText(error.later));
    // `asks wait` ends with 1 only when kitshn says so. Without an identity, for example, it could not ask.
    if (error instanceof AskedError || unread) return EXIT.asked;
    const follows = command === "jobs" && own.includes("--follow");
    return command !== undefined && (REMOTE_EXIT.has(command) || follows) ? EXIT.remote : EXIT.failed;
  }
}
