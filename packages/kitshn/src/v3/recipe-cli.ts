// The recipe commands of the CLI: loading `kitshn.recipe.ts` (K-803), `kitshn check`, `kitshn types` and the warning
// before the CLI runs the code of a repo whose owner this kitshn does not trust (K-811).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { edgeSiteRulesProblem, siteFiles, siteOutputProblem } from "./site-output.ts";
import { contextPreflight } from "./recipe-preflight.ts";
import { insideRepo } from "../build.ts";
import { join } from "node:path";
import { jsonSchemaProblem, jsonSchemaToTs, validateJsonSchema, type JsonSchema } from "@kitshn/core/client";
import { Schema } from "effect";
import { fail } from "../cli-error.ts";
import type { Inputs } from "../index.ts";
import type { OpAnswer, OpClient } from "./client.ts";
import { askedError, callData, type CliIo } from "./common.ts";
import { AppEnvCheck, DeployContext, StoredRecipe, blocks, type RecipeSnapshot } from "./context.ts";
import { RECIPE_FILE, evaluateRecipe, inputsFor, leakedSecrets, recipeSource, repoOf } from "./evaluate.ts";
import {
  cardOf,
  composeFileIssue,
  normalizeComposeProxies,
  pluginKindOf,
  validateRecipe,
  queryLevel,
  secretsCardsOf,
  type App,
  type Apps,
} from "./recipe.ts";
import { fallbackProblems } from "./fallback-workflow.ts";
import { siteTypes } from "./site-types.ts";
import { localEnvValue } from "./env.ts";
import { buildRecipeDeclarations } from "./recipe-dts-build.ts";

/** The `.d.ts` of the `kitshn` module, which every build of the CLI and the daemon defines (scripts/recipe-defines.ts). */
declare const KITSHN_RECIPE_DTS: string;

/** The file that `kitshn types` writes next to the recipe. */
export const TYPES_FILE = "kitshn-env.d.ts";

export interface LoadedRecipe {
  readonly apps: Apps;
  readonly inputs: Inputs;
  /** The SHA-256 of `kitshn.recipe.ts`, which the stored recipe names. */
  readonly sha256: string;
  /** Which recipe this is, for the marker of its subscriptions (`recipeSource`). */
  readonly source: string;
}

/**
 * Runs and checks the recipe of `dir`. `secrets` are the values that the compiled JSON must not hold (the params
 * secrets of a deploy); the environment adds its own credentials.
 */
export function loadRecipe(
  dir: string,
  io: Pick<CliIo, "env">,
  zones: readonly string[],
  secrets: Readonly<Record<string, string>> = {},
): LoadedRecipe {
  const inputs = inputsFor(dir, io.env, zones);
  const apps = evaluateRecipe(dir, inputs, io.env);
  const leaks = leakedSecrets(JSON.stringify(apps) ?? "", { secrets }, io.env);
  if (leaks.length > 0)
    return fail(
      `${RECIPE_FILE} put the value of ${leaks.join(", ")} into the recipe; kitshn sends no recipe with a secret.`,
    );
  const issues = validateRecipe(apps);
  if (issues.length > 0)
    return fail(
      `${RECIPE_FILE} has ${issues.length} issue(s):\n${issues.map((issue) => `  ${issue.path || "(recipe)"}: ${issue.message}`).join("\n")}`,
    );
  const fileIssues = Object.entries(apps as Apps).flatMap(([key, app]) => {
    const file = app.compose === undefined ? null : join(dir, app.compose.file);
    const problem =
      file === null || !existsSync(file) ? null : composeFileIssue(app.compose!, readFileSync(file, "utf8"));
    return problem === null ? [] : [`  ${key}.compose: ${problem}`];
  });
  if (fileIssues.length > 0)
    return fail(`${RECIPE_FILE} has ${fileIssues.length} issue(s):\n${fileIssues.join("\n")}`);
  const sha256 = createHash("sha256")
    .update(readFileSync(join(dir, RECIPE_FILE)))
    .digest("hex");
  return { apps: apps as Apps, inputs, sha256, source: recipeSource(dir, io.env) };
}

/** The zones of a run with no server: `KITSHN_ZONE` and `KITSHN_ZONES`, else `example.com`. */
export const offlineZones = (env: Readonly<Record<string, string | undefined>>): string[] => [
  env["KITSHN_ZONE"] || "example.com",
  ...(env["KITSHN_ZONES"] ?? "")
    .split(",")
    .map((zone) => zone.trim())
    .filter((zone) => zone !== ""),
];

export async function deployContext(client: OpClient): Promise<DeployContext> {
  const data = await callData(client, "deploy.context", {});
  try {
    return Schema.decodeUnknownSync(DeployContext)(data);
  } catch {
    return fail(
      "deploy.context answered in a shape this CLI does not know; use the CLI of the server's release.",
    );
  }
}

export const contextZones = (context: DeployContext, io: Pick<CliIo, "env">): string[] =>
  context.zones.length > 0 ? [...context.zones] : offlineZones(io.env);

/**
 * K-811: before the CLI runs the code of a repo, warn when its owner is not one that the server trusts. The owner id
 * comes from `GITHUB_REPOSITORY_OWNER_ID` in Actions, else from the public GitHub API. It never blocks, and a failed
 * lookup says nothing.
 */
export async function warnUntrusted(dir: string, io: CliIo, context: DeployContext): Promise<void> {
  const repo = repoOf(dir, io.env);
  if (repo === null) return;
  let ownerId = io.env["GITHUB_REPOSITORY_OWNER_ID"] ?? null;
  if (ownerId === null) {
    try {
      const response = await (io.fetch ?? fetch)(
        new URL(`https://api.github.com/users/${encodeURIComponent(repo.owner)}`),
        {
          headers: { accept: "application/vnd.github+json", "user-agent": "kitshn-cli" },
          signal: AbortSignal.timeout(3000),
        },
      );
      const body = response.ok ? ((await response.json()) as { id?: unknown }) : null;
      ownerId = typeof body?.id === "number" ? String(body.id) : null;
    } catch {
      return;
    }
  }
  if (ownerId !== null && !context.trustedOwners.includes(ownerId))
    io.err(
      `kitshn: warning: ${repo.owner} is not a GitHub owner that this kitshn trusts across all repositories. Deploys require a matching repository grant. ` +
        `${RECIPE_FILE} runs on this machine now: read it first if you do not know this repo.`,
    );
}

// ── check ────────────────────────────────────────────────────────────────────

/** The env variable of a proxy alias in a Compose container (`compose({ proxies: { alias: cardId } })`). */
export const proxyAliasEnv = (alias: string) => `KITSHN_MESH_PROXY_${alias.toUpperCase()}`;

/**
 * What `kitshn check` says about the proxies and host access of a Compose app: each proxy card and how the container
 * names it, and each exact host-access setting (K-818) that its deploy asks the machine owner to allow.
 */
export function composeAccessLines(key: string, app: Apps[string]): string[] {
  const compose = app.compose;
  if (compose === undefined) return [];
  const lines = normalizeComposeProxies(compose.proxies).map((each) =>
    each.alias === null
      ? `${key}.proxies: ${each.cardId} (KITSHN_MESH_URL, by its slug or card id)`
      : `${key}.proxies.${each.alias}: ${each.cardId} (${proxyAliasEnv(each.alias)})`,
  );
  if (lines.length > 0)
    lines.push(
      `${key}.proxies: the deployer and the machine each need use with proxy.call, without an approval or passkey. Previews reach no proxy.`,
    );
  const hostAccess = compose.hostAccess ?? [];
  if (hostAccess.length > 0) {
    lines.push(
      `${key}.hostAccess: asks control on the machine to allow ${hostAccess.length === 1 ? "this exact setting" : `these ${hostAccess.length} exact settings`}. Previews never get them:`,
    );
    for (const each of hostAccess) lines.push(`  ${each}`);
  }
  return lines;
}

/** Each line of a JSON diff, `+`/`-` for lines that differ, with up to 3 lines of context. */
export function jsonDiff(before: unknown, after: unknown): string[] {
  const a = JSON.stringify(before, null, 2).split("\n");
  const b = JSON.stringify(after, null, 2).split("\n");
  // Longest common subsequence: recipes are small, so O(n·m) is fine.
  const table = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const lines: { mark: " " | "+" | "-"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ mark: " ", text: a[i++]! });
      j++;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!))
      lines.push({ mark: "+", text: b[j++]! });
    else lines.push({ mark: "-", text: a[i++]! });
  }
  const near = lines.map((_, index) =>
    lines.slice(Math.max(0, index - 3), index + 4).some((line) => line.mark !== " "),
  );
  return lines.flatMap((line, index) => (near[index] ? [`${line.mark} ${line.text}`] : []));
}

/**
 * The optional keys of an app that a card gives of which it takes every key (`secrets` and `stores`), by name only. A
 * deploy keeps them before the card of the app (`givenByBag`).
 */
/** An answer that this command can go on without. One that asks still ends it, because its request is open now. */
async function answered(client: OpClient, name: string, input: object) {
  const answer: OpAnswer = await client.call(name, input);
  if (!answer.ok && "askId" in answer) throw askedError(client.server, name, answer);
  return answer;
}

async function baggedKeys(key: string, app: App, cardId: string, io: CliIo, client: OpClient) {
  const optional = Object.entries(app.env ?? {}).flatMap(([name, spec]) =>
    spec.kind !== "literal" && spec.optional === true ? [name] : [],
  );
  const bags = [
    ...(app.secrets === undefined ? [] : [...secretsCardsOf(app), cardId]),
    ...(app.stores ?? []),
  ];
  const found = new Set<string>();
  if (optional.length === 0) return [];
  for (const bag of new Set(bags)) {
    // Only for a warning, so nobody is asked.
    const answer = await client.call("secrets.list", { cardId: bag }, { noAsk: true });
    const keys = answer.ok ? (answer.data as { keys?: readonly { key: string }[] }).keys : undefined;
    if (keys === undefined)
      io.err(
        `kitshn: warning: ${key}: cannot list the keys of ${bag}, which may give ${optional.join(", ")}.`,
      );
    for (const each of keys ?? []) found.add(each.key);
  }
  return optional.filter((name) => found.has(name));
}

/**
 * `kitshn check`: the apps, and with a server their plugin configs, env values and the diff to the stored recipe.
 * `params`: the `KITSHN_<KEY>` params of the workflow. null: this run does not see them, so the names of the last deploy
 * stand in, which kitshn stores.
 */
export async function check(
  dir: string,
  io: CliIo,
  client: OpClient | null,
  params: Readonly<Record<string, string>> | null = null,
): Promise<boolean> {
  const context = client === null ? null : await deployContext(client);
  if (context !== null) await warnUntrusted(dir, io, context);
  const loaded = loadRecipe(dir, io, context === null ? offlineZones(io.env) : contextZones(context, io));
  let ok = true;
  for (const [key, app] of Object.entries(loaded.apps)) {
    io.out(`${key}: ${pluginKindOf(app)} → ${cardOf(key, app) ?? "(found or created on deploy)"}`);
    if (app.site && existsSync(join(dir, app.site.output))) {
      const folder = insideRepo(dir, app.site.output, "the site folder");
      const paths = siteFiles(folder);
      const problem = siteOutputProblem(folder, paths, app.site.spa);
      if (problem) {
        io.err(key + ": " + problem);
        ok = false;
      }
      // A Site without runsOn goes to place-edge, which reads _headers and _redirects. A machine Site applies neither.
      const rules = app.site.runsOn === undefined ? edgeSiteRulesProblem(folder, paths) : null;
      if (rules && cardOf(key, app) !== null) {
        io.err(key + ": " + rules + " The deploy checks the actual placement of this card.");
      } else if (rules) {
        io.err(key + ": " + rules);
        ok = false;
      } else if (
        app.site.runsOn !== undefined &&
        paths.some((path) => path === "_headers" || path === "_redirects")
      )
        io.out(
          `${key}: a machine Site applies no rules of _headers or _redirects. Use headers and spa in the recipe.`,
        );
    }
    if (app.site?.active?.kv)
      io.out(
        `${key}.kv: use can write shared keys. For editor-only writes, use a collection with control write rules.`,
      );
    if (app.site?.active?.live)
      io.out(
        `${key}.live: anonymous viewers on a public Site can see signed-in participants' names and IDs through presence.`,
      );
    for (const [name, query] of Object.entries(app.site?.active?.queries ?? {}))
      io.out(
        `${key}.queries.${name}: requires ${queryLevel(query)}${query.level === undefined ? " (default)" : ""}. Collection rules do not filter named SQL. Use collection.list for scoped rows.`,
      );
    for (const line of composeAccessLines(key, app)) io.out(line);
  }
  for (const line of await fallbackProblems(dir, loaded.apps)) {
    io.err(`kitshn: ${line}`);
    ok = false;
  }
  if (client === null || context === null) return ok;

  for (const [key, app] of Object.entries(loaded.apps)) {
    if (app.plugin === undefined) continue;
    const declared = context.plugins[app.plugin.kind];
    if (declared === undefined || declared.schema === null || jsonSchemaProblem(declared.schema) !== null)
      continue;
    for (const issue of validateJsonSchema(declared.schema as JsonSchema, app.plugin.config)) {
      ok = false;
      io.err(`kitshn: ${key}.plugin.config${issue.path === "" ? "" : `.${issue.path}`}: ${issue.message}`);
    }
  }

  const repo = repoOf(dir, io.env);
  const answer =
    repo === null
      ? null
      : await answered(client, "deploy.recipe_read", { repo: `${repo.owner}/${repo.name}` });
  const stored = answer?.ok === true ? Schema.decodeUnknownOption(StoredRecipe)(answer.data) : null;
  const current = stored !== null && stored._tag === "Some" ? stored.value.current : null;
  const preflight = contextPreflight(loaded.apps, context, current?.cards ?? {});
  for (const line of preflight.errors) io.err(`kitshn: ${line}`);
  for (const line of preflight.warnings) io.err(`kitshn: warning: ${line}`);
  if (preflight.errors.length > 0) ok = false;
  for (const [key, app] of Object.entries(loaded.apps)) {
    const cardId = cardOf(key, app) ?? current?.cards[key] ?? null;
    if (app.env === undefined) continue;
    if (cardId === null) {
      const needed = Object.entries(app.env).flatMap(([name, spec]) =>
        spec.kind === "literal" ||
        spec.optional === true ||
        spec.from !== undefined ||
        (spec.kind === "value" && spec.default !== undefined)
          ? []
          : [name],
      );
      if (needed.length > 0)
        io.out(
          `${key}: not checked yet: ${needed.join(", ")}. kitshn holds no finished deploy of this app. The first deploy makes its card, then stops with a link to add each key that no store and no KITSHN_<KEY> parameter gives.`,
        );
      continue;
    }
    const checked = await answered(client, "stores.check", {
      cardId,
      env: app.env,
      previewStores: app.previews?.stores ?? {},
      given: {
        params: (params === null ? (current?.params ?? []) : Object.keys(params)).filter((name) =>
          Object.hasOwn(app.env!, name),
        ),
        bagged: await baggedKeys(key, app, cardId, io, client),
      },
    });
    if (!checked.ok) {
      io.err(`kitshn: ${key}: stores.check: ${checked.error.message}`);
      continue;
    }
    const result = Schema.decodeUnknownSync(AppEnvCheck)(checked.data);
    for (const each of result.keys) {
      const where =
        each.source === null
          ? ""
          : ` (${each.source.storeId}.${each.source.storeKey}, ${each.source.via === "own" ? "the card of the app" : each.source.via})`;
      const preview =
        app.previews === undefined || each.previewStatus === each.status
          ? ""
          : `; previews: ${each.previewStatus}${each.previewMessage === null ? "" : ` – ${each.previewMessage}`}`;
      io.out(
        `${key}.env.${each.key}: ${each.status}${where}${each.message === null ? "" : ` – ${each.message}`}${preview}`,
      );
      // kitshn holds no param, so only this run can check its value.
      const spec = app.env[each.key];
      if (each.status !== "given" || spec === undefined || params === null) continue;
      const local = localEnvValue(spec, params[each.key], false);
      if (!("problem" in local)) continue;
      ok = false;
      io.err(`kitshn: ${key}.env.${each.key}: KITSHN_${each.key} ${local.problem}`);
    }
    if (result.keys.some((each) => blocks(each.status))) ok = false;
  }
  if (current !== null) {
    // The stored recipe names no `suggest` (only a first deploy reads it) and only the apps whose cards the caller sees.
    const comparable = Object.fromEntries(
      Object.entries(storedApps(loaded.apps)).map(([key, app]) => {
        const { suggest: _suggest, ...rest } = app;
        return [key, rest];
      }),
    );
    const diff = jsonDiff(current.apps, comparable);
    io.out(
      diff.length === 0
        ? "The recipe is the same as the stored one."
        : ["Changes to the stored recipe:", ...diff].join("\n"),
    );
  } else if (repo !== null) io.out("No stored recipe yet: the first production deploy stores it.");
  return ok;
}

/**
 * The apps as a deploy stores them: without `subscriptions`, whose commands not every viewer may read (K-2111),
 * while anyone who sees the card of an app reads its stored recipe.
 */
const storedApps = (apps: Apps): Apps =>
  Object.fromEntries(
    Object.entries(apps).map(([key, app]) => {
      const { subscriptions: _subscriptions, ...rest } = app;
      return [key, rest];
    }),
  );

/** The snapshot that a production deploy stores (`deploy.recipe_save`). */
export function snapshotOf(
  loaded: LoadedRecipe,
  cards: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>>,
  params: readonly string[] = [],
): Omit<RecipeSnapshot, "at"> {
  return {
    source: { commit: env["GITHUB_SHA"] ?? null, sha256: loaded.sha256 },
    inputs: { zone: loaded.inputs.zone, zones: [...loaded.inputs.zones], repo: { ...loaded.inputs.repo } },
    apps: storedApps(loaded.apps),
    cards: { ...cards },
    ...(params.length === 0 ? {} : { params: [...params].sort() }),
  };
}

// ── types ────────────────────────────────────────────────────────────────────

/** The declarations of the `kitshn` module: from the build, else built from the source. */
const recipeDeclarations = (): string =>
  typeof KITSHN_RECIPE_DTS === "string" ? KITSHN_RECIPE_DTS : buildRecipeDeclarations();

/**
 * The services of a Compose file, by its top-level `services:` block. Known limit: it reads the block style only, not
 * a flow map such as `services: { app: ... }`; revisit when a repo writes its services that way.
 */
export function composeServices(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === "services:");
  if (start < 0) return [];
  const services: string[] = [];
  let indent: number | null = null;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const depth = line.length - line.trimStart().length;
    if (depth === 0) break;
    indent ??= depth;
    if (depth !== indent) continue;
    const name = line.trim().split(":")[0]!.replaceAll('"', "").replaceAll("'", "");
    if (name !== "") services.push(name);
  }
  return services;
}

const union = (names: readonly string[]) =>
  names.length === 0
    ? "never"
    : [...new Set(names)]
        .sort()
        .map((name) => JSON.stringify(name))
        .join(" | ");

/** The text of `kitshn-env.d.ts`: the `kitshn` module, with the facts of this repo and, with a server, of its kitshn. */
export function typesText(
  declarations: string,
  services: readonly string[],
  context: DeployContext | null,
  sites = "",
): string {
  const body = declarations
    .replaceAll("export declare ", "export ")
    .replaceAll("\ndeclare ", "\n")
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");
  const facts: string[] = [];
  if (services.length > 0) facts.push(`readonly services: ${union(services)};`);
  if (context !== null) {
    facts.push(`readonly rooms: ${union(context.rooms.map((room) => room.name))};`);
    facts.push(`readonly members: ${union(context.members.map((member) => member.name))};`);
    for (const [field, kind] of [
      ["secretStores", "secrets"],
      ["valueStores", "values"],
    ] as const) {
      const stores = Object.entries(context.stores).filter(([, store]) => store[kind].length > 0);
      facts.push(
        `readonly ${field}: {${stores.map(([id, store]) => `\n      readonly ${JSON.stringify(id)}: ${union(store[kind])};`).join("")}\n    };`,
      );
    }
    const plugins = Object.entries(context.plugins).filter(
      ([, plugin]) => plugin.schema !== null && jsonSchemaProblem(plugin.schema) === null,
    );
    facts.push(
      `readonly plugins: {${plugins.map(([kind, plugin]) => `\n      readonly ${JSON.stringify(kind)}: ${jsonSchemaToTs(plugin.schema as JsonSchema, "      ")};`).join("")}\n    };`,
    );
  }
  return [
    `// Written by \`kitshn types\`${context === null ? "" : " from a kitshn server"}. Run it again after a change; do not edit it.`,
    "// It holds names only, never a secret or a value. Keep it out of a public repo if its names are private.",
    'declare module "kitshn" {',
    body.trimEnd(),
    ...(sites ? [sites] : []),
    `  export interface KitshnFacts {${facts.map((fact) => `\n    ${fact}`).join("")}\n  }`,
    "}",
    "",
  ].join("\n");
}

/** `kitshn types`: writes `kitshn-env.d.ts` in `dir`. */
export async function types(
  dir: string,
  io: CliIo,
  client: OpClient | null,
  includeSites = false,
): Promise<void> {
  const context = client === null ? null : await deployContext(client);
  const compose = ["compose.yaml", "compose.yml"]
    .map((name) => join(dir, name))
    .find((path) => existsSync(path));
  const services = compose === undefined ? [] : composeServices(readFileSync(compose, "utf8"));
  const file = join(dir, TYPES_FILE);
  if (includeSites && context) await warnUntrusted(dir, io, context);
  const sites = includeSites
    ? await siteTypes(loadRecipe(dir, io, context ? contextZones(context, io) : offlineZones(io.env)).apps)
    : "";
  writeFileSync(file, typesText(recipeDeclarations(), services, context, sites));
  io.out(file);
  io.err(
    `kitshn: wrote ${TYPES_FILE}. An editor without a tsconfig.json that includes it needs /// <reference path="./${TYPES_FILE}" /> at the top of ${RECIPE_FILE}.`,
  );
}

/** A short line per env key of an app, for the Ask of its first deploy. */
export const envSummary = (app: Apps[string]) =>
  Object.entries(app.env ?? {}).map(([key, spec]) => ({
    key,
    kind: spec.kind,
    optional: spec.kind === "literal" ? false : spec.optional === true,
  }));
