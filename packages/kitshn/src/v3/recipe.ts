// The compiled v3 recipe (docs/v3/architecture.md section 1.2, capabilities 6 and 7; K-801 to K-804): the JSON that
// `kitshn.recipe.ts` compiles to, which the CLI checks before a deploy and the Worker stores. Each app has exactly one
// plugin field: a typed field for a built-in plugin, or `plugin: { kind, config }` for a custom one.
import {
  EMAIL_PATTERN,
  ACTION_NAME,
  ACTION_STAMPS,
  validateGatewayRoute,
  DeployStrategySchema,
  ExecStores,
  HealthcheckSchema,
  UnknownPlaceholder,
  fillPlaceholders,
  kernelOps,
  KERNEL_NAMESPACES,
  keysMatch,
  placeholdersOf,
  RunOnTargetSchema,
  HandlerSchema,
  headerNameProblem,
  headerValueProblem,
  keyRefsOf,
  SubscriptionSpecSchema,
  urlProblem,
  type SubscriptionSpec,
  type RoomId,
  viewConfigProblem,
  viewNeeds,
} from "@kitshn/core";
import {
  RECIPE_ACTIVE_FIELDS,
  SiteSpaSchema,
  HookConfigSchema,
  HookNames,
  HookPath,
  HookMethod,
  MAX_HOOKS,
  cronProblem,
  machineDataProblem,
} from "@kitshn/core/active-site";
export { queryLevel } from "@kitshn/core/active-site";
import { pluginNameProblem } from "@kitshn/core/plugin-names";
import { subscriptionShapeProblems } from "@kitshn/core/subscription-rules";
import { Schema } from "effect";
import { AppKey, deployOrder } from "../recipe.ts";
import { EnvSchema, envSchemaIssues } from "./env.ts";
import { PLUGIN_KIND, EXPIRES_IN } from "./syntax.ts";
export { PLUGIN_KIND, EXPIRES_IN, expiresInMs } from "./syntax.ts";

/** The card ids of the kernel, so a recipe and the Worker never disagree on what an id is. */
const CardId = kernelOps["card.move"].input.fields.cardId;
/**
 * Where a new card runs: one Member (a machine or a set of machines, by id or name), an ordered priority list, or
 * `{ allOf }` (`RunOnTarget` of `@kitshn/core`).
 */
const RunOn = RunOnTargetSchema;

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Command = Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(256));
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
/** Lowercase labels, as Cloudflare DNS takes them. The same rule as the daemon plugins. */
const Hostname = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
);
/**
 * `lan`: the card serves only on the LAN, with no Cloudflare DNS record, Tunnel route or Access application, so its
 * hostnames may lie outside the zones of this kitshn. A first deploy sends it with `deploy.ensure_card`.
 */
const Ingress = Schema.Literal("lan");
/** One hostname or up to 5 hostnames (first is primary; extras may use KITSHN_ZONES). */
const Hostnames = Schema.Union([
  Hostname,
  Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5), Schema.isUnique()),
]);
/** A preview hostname pattern containing `{pr}`, e.g. `tick3d-pr-{pr}.yarden-zamir.com`. */
const PreviewHostname = Schema.String.check(
  Schema.makeFilter((value) => {
    if (!value.includes("{pr}")) return "a preview hostname must contain {pr}";
    const sample = value.replaceAll("{pr}", "1");
    return Schema.is(Hostname)(sample) ? undefined : `${value} does not form a valid DNS hostname`;
  }),
);
/** K-906: a memory size as Docker takes it, such as `512m` or `2g`. */
export const MEMORY_SIZE = /^([1-9][0-9]{0,6})([kmg])$/;
const MEMORY_UNITS = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;
export const PREVIEW_MEMORY_MIN = 16 * 1024 ** 2;
export const PREVIEW_MEMORY_MAX = 512 * 1024 ** 3;
/** The bytes of a memory size, or null when it is none. */
export function memoryBytes(text: string): number | null {
  const match = MEMORY_SIZE.exec(text);
  return match === null ? null : Number(match[1]) * MEMORY_UNITS[match[2] as keyof typeof MEMORY_UNITS];
}
const MemorySize = Schema.String.check(
  Schema.makeFilter((value: string) => {
    const bytes = memoryBytes(value);
    if (bytes === null) return "a memory size such as 512m or 2g";
    return bytes >= PREVIEW_MEMORY_MIN && bytes <= PREVIEW_MEMORY_MAX ? undefined : "a size from 16m to 512g";
  }),
);
/** K-906: one cap for all the previews of a Compose app together. Production is never limited. */
export const RecipePreviewLimits = Schema.Struct({
  cpus: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0.01, maximum: 64 }))),
  memory: Schema.optionalKey(MemorySize),
}).check(
  Schema.makeFilter(
    (limits: { readonly cpus?: number; readonly memory?: string }) =>
      limits.cpus !== undefined || limits.memory !== undefined || "cpus, memory or both",
  ),
);
export type RecipePreviewLimits = typeof RecipePreviewLimits.Type;
/** The cap as the daemon takes it (`PreviewLimitsWire` of the daemon protocol). */
export const normalizePreviewLimits = (
  limits: RecipePreviewLimits,
): { readonly cpus?: number; readonly memoryBytes?: number } => {
  const bytes = limits.memory === undefined ? null : memoryBytes(limits.memory);
  return {
    ...(limits.cpus === undefined ? {} : { cpus: limits.cpus }),
    ...(bytes === null ? {} : { memoryBytes: bytes }),
  };
};
/** A relative path that stays inside the repo. */
const RepoPath = Text.check(
  Schema.makeFilter((path) =>
    /^([/\\]|[A-Za-z]:)/.test(path) || path.split(/[/\\]/).includes("..")
      ? "the path must be inside the repo"
      : undefined,
  ),
);
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/));
const PluginKind = Schema.String.check(Schema.isPattern(PLUGIN_KIND));

/**
 * Capability 7. Without `dump`, the backup engine takes a two-pass backup with `quiesce`/`resume` or `stop`/`start`
 * (K-1816). `service`: the Compose service that runs `dump`.
 */
const Backup = Schema.Struct({
  paths: Schema.Array(Text).check(Schema.isMaxLength(64)),
  dump: Schema.optionalKey(Command),
  quiesce: Schema.optionalKey(Command),
  resume: Schema.optionalKey(Command),
  stop: Schema.optionalKey(Command),
  start: Schema.optionalKey(Command),
  service: Schema.optionalKey(Text),
});
export type Backup = typeof Backup.Type;

const CfAppAssets = Schema.Struct({
  folder: RepoPath,
  runWorkerFirst: Schema.optionalKey(
    Schema.Union([
      Schema.Boolean,
      Schema.Array(Schema.String.check(Schema.isPattern(/^!?\/\S{0,200}$/))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(20),
      ),
    ]),
  ),
});

/**
 * A param of an Action, which a caller fills: an integer in a range, one of a list of words, or a text that matches
 * `pattern` in full (and that never starts with `-`, so it cannot become an option). `maxLength` defaults to 256.
 */
const ActionParam = Schema.Union([
  Schema.Struct({ type: Schema.Literal("int"), min: Schema.Int, max: Schema.Int }),
  Schema.Struct({
    type: Schema.Literal("enum"),
    values: Schema.Array(Text.check(Schema.isMaxLength(256))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(50),
      Schema.isUnique(),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("string"),
    pattern: Text.check(Schema.isMaxLength(256)),
    maxLength: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 }))),
  }),
]);
export type ActionParam = typeof ActionParam.Type;

/** When a scheduled run of an Action pushes the Member who scheduled it. Default `never`. */
export const ACTION_NOTIFY = ["on-fail", "always", "never"] as const;
export type ActionNotify = (typeof ACTION_NOTIFY)[number];

/**
 * What else starts an Action, besides a caller and its `schedule`: `login` when the daemon of its machine starts (a
 * boot or a login of the user that runs it), `wake` each time the machine connects to kitshn again, `webhook` a
 * `POST /join/hooks/actions/<card>/<action>` with the token of `actions.webhook_token`. Each such run is a detached Job of
 * `grantedBy`, as a scheduled one.
 */
export const ACTION_TRIGGERS = ["login", "wake", "webhook"] as const;
export type ActionTrigger = (typeof ACTION_TRIGGERS)[number];

/** What a run that is not a caller's does while the last such run of the Action still runs. Default `forbid`. */
export const ACTION_CONCURRENCY = ["forbid", "replace"] as const;

/** The longest `timeoutMs` of an Action: one day. */
export const ACTION_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000;

/** What an Action runs: a `command` on a machine (the default), or an `http` call that the Worker makes itself. */
export const ACTION_KINDS = ["command", "http"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];
export const HTTP_ACTION_METHODS = ["GET", "POST", "HEAD"] as const;
/** The bounds of an `http` Action: its run time (default and range), its URL, its headers and its request body. */
export const HTTP_ACTION_TIMEOUT_MS = 15_000;
export const HTTP_ACTION_TIMEOUT_MIN_MS = 1000;
export const HTTP_ACTION_TIMEOUT_MAX_MS = 30_000;
export const HTTP_ACTION_URL_MAX = 2048;
export const HTTP_ACTION_HEADERS_MAX = 16;
export const HTTP_ACTION_BODY_MAX_BYTES = 64 * 1024;
/** The most segments of an `expectJsonPath`, and the names that never are one, so a path cannot reach a prototype. */
export const JSON_PATH_MAX_SEGMENTS = 16;
const UNSAFE_PATH_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const StatusCode = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }));

/** The fields that only a `command` Action has, and those that only an `http` Action has. */
const COMMAND_FIELDS = ["run", "service", "params", "cwd", "secrets"] as const;
const HTTP_FIELDS = ["url", "method", "headers", "body", "expectStatus", "expectJsonPath"] as const;

/**
 * A named command of a card (K-1781), or with `kind: "http"` a named HTTPS call that the Worker makes itself.
 * `level`: what a caller needs on the card (`action.<name>` at that level). `hidden`: no button on the card; callers
 * still run it by name, and its schedule and Jobs still show. `actionProblems` holds the rules of each kind.
 * Command Actions:
 * - `run` is the argv; each `{param}` in it takes the value of that param, inside its one element.
 * - `service`: the Compose service that runs it in its container; without it, it runs on the host, which needs
 *   `exec.run` or full `control` on the machine when the Actions are defined. A service name cannot start with `-`,
 *   so `docker compose exec` never reads it as an option.
 * - `cwd`: the folder of a host Action. `secrets`: stores whose keys the process gets; each needs `use`.
 * HTTP Actions (any card, no machine):
 * - `url`: https on a public name, no credentials and no fragment; it never holds a `{secret:KEY}` or `{value:KEY}`.
 * - `method` (default `GET`), `headers` and `body` (POST only); headers and body may hold `{secret:KEY}` and
 *   `{value:KEY}` of the card itself, which kitshn fills at each run and never logs.
 * - `expectStatus` (default 200 to 299) and `expectJsonPath`: what makes a run pass.
 * Both:
 * - `schedule`: a 5-field UTC cron; kitshn runs the Action then as a detached Job of `grantedBy`.
 * - `trigger`: `login`, `wake` or `webhook` (`ACTION_TRIGGERS`) also start it as such a Job; an `http` Action takes
 *   `webhook` only.
 * - `concurrency`: `forbid` (the default) skips a scheduled or triggered run while the last one runs; `replace` stops
 *   the last one first.
 * - `timeoutMs`: the job-shim stops the program after this long (TERM, then KILL); an `http` call ends after it.
 * - `notify`: when a run tells people: `on-fail`, `always` or `never`. A run by hand tells its caller, and says `never`
 *   by default. One that starts by itself tells whoever controls the card of a failure, and says `on-fail` by default;
 *   `always` also tells `grantedBy` when it passed.
 * - `grantedBy`: the Member who defined the Actions. Only kitshn writes it; a scheduled run checks that Member's Wires.
 * - `approval`: the request of the people who approved what `grantedBy` lacks. Only kitshn writes it; the Action runs by
 *   itself while they still stand by it.
 * - `ofApp`: `grantedBy` may run it only because they deploy this service. Only kitshn writes it; each run looks again.
 * - `webhookNonce`: a random part of the token of a webhook Action. Only kitshn writes it; `actions.webhook_token` with
 *   `rotate` makes a new one, which ends the old token.
 */
export const RecipeAction = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(ACTION_KINDS)),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  level: Schema.Literals(["use", "control"]),
  hidden: Schema.optionalKey(Schema.Boolean),
  run: Schema.optionalKey(Command),
  service: Schema.optionalKey(
    Text.check(Schema.makeFilter((name) => !name.startsWith("-") || "starts with -")),
  ),
  params: Schema.optionalKey(
    Schema.Record(Schema.String, ActionParam).check(
      Schema.isMaxProperties(20),
      keysMatch(ACTION_NAME, "param"),
    ),
  ),
  url: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(HTTP_ACTION_URL_MAX)),
  ),
  method: Schema.optionalKey(Schema.Literals(HTTP_ACTION_METHODS)),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.String),
  expectStatus: Schema.optionalKey(
    Schema.Union([StatusCode, Schema.Array(StatusCode).check(Schema.isMinLength(1), Schema.isMaxLength(50))]),
  ),
  expectJsonPath: Schema.optionalKey(
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
      equals: Schema.Union([Schema.String.check(Schema.isMaxLength(1024)), Schema.Finite, Schema.Boolean]),
    }),
  ),
  schedule: Schema.optionalKey(
    Schema.String.check(Schema.makeFilter((schedule: string) => cronProblem(schedule) ?? undefined)),
  ),
  notify: Schema.optionalKey(Schema.Literals(ACTION_NOTIFY)),
  trigger: Schema.optionalKey(Schema.Literals(ACTION_TRIGGERS)),
  concurrency: Schema.optionalKey(Schema.Literals(ACTION_CONCURRENCY)),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: ACTION_TIMEOUT_MAX_MS })),
  ),
  cwd: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(512),
      Schema.makeFilter((path: string) => !/\p{Cc}/u.test(path) || "holds a control character"),
    ),
  ),
  secrets: Schema.optionalKey(ExecStores),
  grantedBy: Schema.optionalKey(Schema.String),
  webhookNonce: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  approval: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  ofApp: Schema.optionalKey(Schema.Literal(true)),
});
export type RecipeAction = typeof RecipeAction.Type;
/** A command Action, as `actionProblems` leaves it: it has `run`. */
export type CommandAction = RecipeAction & { readonly kind?: "command"; readonly run: readonly string[] };
/** An `http` Action, as `actionProblems` leaves it: it has `url`. */
export type HttpAction = RecipeAction & { readonly kind: "http"; readonly url: string };
export const isHttpAction = (action: RecipeAction): action is HttpAction =>
  action.kind === "http" && action.url !== undefined;
export const isCommandAction = (action: RecipeAction): action is CommandAction =>
  action.kind !== "http" && action.run !== undefined;
/** An Action as a recipe or the Worker holds it: the store ids of a recipe are plain text. */
type ActionShape = Omit<RecipeAction, "secrets"> & { readonly secrets?: readonly string[] };

/** The segments of an `expectJsonPath`, or why the path is not one: dotted names, none of them a prototype key. */
export function jsonPathSegments(path: string): readonly string[] | { readonly problem: string } {
  const segments = path.split(".");
  if (segments.length > JSON_PATH_MAX_SEGMENTS)
    return { problem: `A JSON path has at most ${JSON_PATH_MAX_SEGMENTS} segments.` };
  if (segments.some((segment) => segment === ""))
    return { problem: "A JSON path is dotted names, with no empty one." };
  const unsafe = segments.find((segment) => UNSAFE_PATH_SEGMENTS.has(segment));
  if (unsafe !== undefined) return { problem: `A JSON path does not name ${unsafe}.` };
  return segments;
}

/**
 * The value at `segments` of a JSON value, through own properties only (`Object.hasOwn`), so no path reaches a
 * prototype. Undefined when a segment is missing.
 */
export function readJsonPath(value: unknown, segments: readonly string[]): unknown {
  let current = value;
  for (const segment of segments) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Whether `status` passes `expectStatus`: one code, a list of codes, or by default 200 to 299. */
export const statusPasses = (expect: RecipeAction["expectStatus"], status: number): boolean =>
  expect === undefined
    ? status >= 200 && status <= 299
    : typeof expect === "number"
      ? status === expect
      : expect.includes(status);

/** The Actions of an app, by name. A deploy writes them to the `actions` key of the card body. */
export const RecipeActions = Schema.Record(Schema.String, RecipeAction).check(
  Schema.isMaxProperties(20),
  keysMatch(ACTION_NAME, "Action"),
);

/** The value of an Action param, as a caller sends it. An `int` param also takes its decimal text. */
export type ActionParamValue = string | number;

/** The longest text param, unless the Action sets `maxLength`. */
export const ACTION_TEXT_MAX = 256;

const DECIMAL = /^-?[0-9]{1,15}$/;

/** The text that one param fills into its element, or why the value does not fit the param. */
function paramText(name: string, param: ActionParam, value: ActionParamValue): string | { error: string } {
  switch (param.type) {
    case "int": {
      const number = typeof value === "number" ? value : DECIMAL.test(value) ? Number(value) : Number.NaN;
      return Number.isSafeInteger(number) && number >= param.min && number <= param.max
        ? String(number)
        : { error: `${name} is an integer from ${param.min} to ${param.max}.` };
    }
    case "enum":
      return typeof value === "string" && param.values.includes(value)
        ? value
        : { error: `${name} is one of ${param.values.join(", ")}.` };
    case "string": {
      const max = param.maxLength ?? ACTION_TEXT_MAX;
      if (typeof value !== "string" || value.length > max)
        return { error: `${name} is a text of at most ${max} characters.` };
      // A value that starts with `-` could turn into an option of the command, and NUL cannot be in an argument.
      if (value.startsWith("-") || value.includes("\0"))
        return { error: `${name} cannot start with - or hold NUL.` };
      return new RegExp(`^(?:${param.pattern})$`, "u").test(value)
        ? value
        : { error: `${name} does not match ${param.pattern}.` };
    }
  }
}

/**
 * The argv of one run of `action` with the caller's `params`: each `{param}` of `run` takes its value inside its own
 * element, so a value never adds or splits an argument. Every param of the Action is needed, and no other.
 */
export function buildActionArgv(
  action: CommandAction,
  params: Readonly<Record<string, ActionParamValue>>,
): { readonly ok: true; readonly argv: readonly string[] } | { readonly ok: false; readonly error: string } {
  const declared = action.params ?? {};
  const extra = Object.keys(params).find((name) => !Object.hasOwn(declared, name));
  if (extra !== undefined) return { ok: false, error: `The Action takes no param ${extra}.` };
  const texts = new Map<string, string>();
  for (const [name, param] of Object.entries(declared)) {
    if (!Object.hasOwn(params, name)) return { ok: false, error: `The Action needs the param ${name}.` };
    const text = paramText(name, param, params[name]!);
    if (typeof text !== "string") return { ok: false, error: text.error };
    texts.set(name, text);
  }
  try {
    const argv = action.run.map((element) =>
      fillPlaceholders(element, (name) => {
        const text = texts.get(name);
        if (text === undefined) throw new UnknownPlaceholder(name);
        return text;
      }),
    );
    return { ok: true, argv };
  } catch (error) {
    if (error instanceof UnknownPlaceholder) return { ok: false, error: error.message };
    throw error;
  }
}

/**
 * Why one Action breaks a rule that the schema cannot hold, by field, for the CLI and for every Worker op that writes
 * Actions. `compose`: the card runs Compose services, so an Action may name one.
 */
export function actionProblems(
  action: ActionShape,
  compose: boolean,
): readonly { readonly field: string; readonly message: string }[] {
  const problems: { field: string; message: string }[] = [];
  const problem = (field: string, message: string) => problems.push({ field, message });
  // A cron fire or a trigger has no caller to fill params.
  const hasParams = action.params !== undefined && Object.keys(action.params).length > 0;
  if (action.schedule !== undefined && hasParams) problem("params", "A scheduled Action takes no params.");
  if (action.trigger !== undefined && hasParams) problem("params", "A triggered Action takes no params.");
  if (action.kind === "http") {
    for (const field of COMMAND_FIELDS)
      if (action[field] !== undefined) problem(field, `An http Action has no ${field}.`);
    if (action.trigger !== undefined && action.trigger !== "webhook")
      problem("trigger", "An http Action runs on no machine, so its only trigger is webhook.");
    if (
      action.timeoutMs !== undefined &&
      (action.timeoutMs < HTTP_ACTION_TIMEOUT_MIN_MS || action.timeoutMs > HTTP_ACTION_TIMEOUT_MAX_MS)
    )
      problem("timeoutMs", "An http Action ends after 1 to 30 seconds.");
    problems.push(...httpProblems(action));
    return problems;
  }
  for (const field of HTTP_FIELDS)
    if (action[field] !== undefined) problem(field, `Only an http Action (kind: "http") has ${field}.`);
  if (action.run === undefined) problem("run", "A command Action needs run.");
  if (action.service !== undefined && !compose)
    problem("service", "Only an Action of a compose app runs in a service.");
  if (action.service !== undefined && action.cwd !== undefined)
    problem("cwd", "An Action in a service runs in its container: set no cwd.");
  return problems;
}

/** The rules of the call of an `http` Action: its URL, method, headers, body and checks. */
function httpProblems(action: ActionShape): { field: string; message: string }[] {
  const problems: { field: string; message: string }[] = [];
  const problem = (field: string, message: string) => problems.push({ field, message });
  if (action.url === undefined) problem("url", "An http Action needs url.");
  else {
    const url = action.url;
    if (keyRefsOf(url).length > 0)
      problem("url", "The url holds no {secret:KEY} or {value:KEY}: put a secret in a header or the body.");
    if (!URL.canParse(url)) problem("url", "The url is no URL.");
    else {
      const parsed = new URL(url);
      const ssrf = urlProblem(parsed, false);
      if (url.includes("#")) problem("url", "The url has no fragment.");
      else if (ssrf !== null) problem("url", `kitshn does not call ${parsed.origin}: ${ssrf}`);
    }
  }
  if (action.body !== undefined && (action.method ?? "GET") !== "POST")
    problem("body", "Only a POST sends a body.");
  if (
    action.body !== undefined &&
    new TextEncoder().encode(action.body).byteLength > HTTP_ACTION_BODY_MAX_BYTES
  )
    problem("body", `A body has at most ${HTTP_ACTION_BODY_MAX_BYTES} bytes.`);
  const names = Object.keys(action.headers ?? {});
  if (names.length > HTTP_ACTION_HEADERS_MAX)
    problem("headers", `An http Action sets at most ${HTTP_ACTION_HEADERS_MAX} headers.`);
  for (const [name, value] of Object.entries(action.headers ?? {})) {
    const trouble = headerNameProblem(name) ?? headerValueProblem(value);
    if (trouble !== null) problem(`headers.${name}`, trouble);
  }
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length)
    problem("headers", "Two headers have the same name.");
  if (action.expectJsonPath !== undefined) {
    const segments = jsonPathSegments(action.expectJsonPath.path);
    if ("problem" in segments) problem("expectJsonPath.path", segments.problem);
  }
  return problems;
}

/** Every rule of the Actions of an app that the schema cannot hold. */
function actionIssues(
  field: PluginField,
  actions: NonNullable<App["actions"]>,
  issue: (path: string, message: string) => void,
) {
  if (field !== "compose" && field !== "service" && field !== "card-actions")
    return issue("actions", "Only a compose, service or cardActions app takes Actions.");
  for (const [name, action] of Object.entries(actions)) {
    for (const problem of actionProblems(action, field === "compose"))
      issue(`actions.${name}.${problem.field}`, problem.message);
    for (const field of ACTION_STAMPS)
      if (action[field] !== undefined) issue(`actions.${name}.${field}`, `kitshn sets ${field}.`);
    const used = new Set((action.run ?? []).flatMap(placeholdersOf));
    const declared = action.params ?? {};
    for (const placeholder of used)
      if (!Object.hasOwn(declared, placeholder))
        issue(`actions.${name}.run`, `{${placeholder}} names no param of the Action.`);
    for (const [param, spec] of Object.entries(declared)) {
      if (!used.has(param) && action.run !== undefined)
        issue(`actions.${name}.params.${param}`, "The run command does not use this param.");
      if (spec.type === "int" && spec.min > spec.max)
        issue(`actions.${name}.params.${param}`, "min is above max.");
      if (spec.type === "string")
        try {
          new RegExp(spec.pattern, "u");
        } catch {
          issue(`actions.${name}.params.${param}.pattern`, "The pattern is no regular expression.");
        }
    }
  }
}

/** The most proxy cards that `proxies` of a Compose app names. */
export const COMPOSE_PROXIES_MAX = 10;
/** One alias key in `compose.proxies` when declared as a record (`KITSHN_MESH_PROXY_<ALIAS>`). */
export const PROXY_ALIAS_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export interface ComposeProxyBinding {
  readonly alias: string | null;
  readonly cardId: string;
}

/** Normalize `compose.proxies` (array of card ids OR alias -> cardId map) to an ordered list of bindings. */
export function normalizeComposeProxies(
  proxies: readonly string[] | Readonly<Record<string, string>> | undefined,
): readonly ComposeProxyBinding[] {
  if (proxies === undefined) return [];
  if (Array.isArray(proxies)) return proxies.map((cardId) => ({ alias: null, cardId }));
  return Object.entries(proxies).map(([alias, cardId]) => ({ alias, cardId }));
}

const ComposeProxiesMap = Schema.Record(Schema.String, CardId).check(
  Schema.isMaxProperties(COMPOSE_PROXIES_MAX),
  Schema.makeFilter((record: Readonly<Record<string, string>>) => {
    const aliases = Object.keys(record);
    const bad = aliases.find((alias) => !PROXY_ALIAS_PATTERN.test(alias));
    if (bad !== undefined)
      return `proxy alias ${JSON.stringify(bad)} must start with a letter and use letters, digits or _`;
    const upper = new Set(aliases.map((alias) => alias.toUpperCase()));
    if (upper.size !== aliases.length) return "two proxy aliases collide when uppercased";
    const ids = Object.values(record);
    if (new Set(ids).size !== ids.length) return "each proxy card may appear at most once";
    return undefined;
  }),
);

export const ComposeProxiesSchema = Schema.Union([
  Schema.Array(CardId).check(Schema.isMaxLength(COMPOSE_PROXIES_MAX), Schema.isUnique()),
  ComposeProxiesMap,
]);

// App references exist only in a recipe. The server accepts resolved card targets.
const recipeHook = Schema.Struct({
  ...HookConfigSchema.fields,
  target: Schema.Union([
    HookConfigSchema.fields.target,
    Schema.Struct({
      kind: Schema.Literal("app"),
      app: AppKey,
      path: HookPath,
      method: Schema.optionalKey(HookMethod),
    }),
  ]),
});
const recipeActive = Schema.Struct({
  ...RECIPE_ACTIVE_FIELDS,
  hooks: Schema.optionalKey(
    Schema.Record(Schema.String, recipeHook).check(HookNames, Schema.isMaxProperties(MAX_HOOKS)),
  ),
});
/** The plugin fields of an app. Exactly one of them is set; `validateRecipe` checks it. */
const pluginFields = {
  /** A Docker Compose app on a machine. Without `port`, it serves `$KITSHN_DEFAULT_SOCKET` (K-607). */
  compose: Schema.Struct({
    file: RepoPath,
    hostname: Hostnames,
    port: Schema.optionalKey(Port),
    /** True to upload the repo source bundle and run `docker compose up --build`; inferred when compose has `build:`. */
    build: Schema.optionalKey(Schema.Boolean),
    /**
     * The machines that may run a new card: a Member set or machine (`"Docker"`), a priority list, or `{ allOf }`.
     * kitshn takes them only from the set Deploy machines (K-610); without it, any machine of that set.
     */
    runsOn: Schema.optionalKey(RunOn),
    /**
     * `recreate` (default): `docker compose up` in place. `blue-green`: start a second slot, wait for `healthcheck`,
     * then switch traffic with no downtime. A blue-green app with `port` listens on `${KITSHN_PORT}`.
     */
    strategy: Schema.optionalKey(DeployStrategySchema),
    healthcheck: Schema.optionalKey(HealthcheckSchema),
    /**
     * The proxy cards that the app calls on its proxy bridge (`KITSHN_MESH_URL` / `$KITSHN_MESH_SOCKET`). Accepts
     * either an array of proxy card ids or an `{ alias: cardId }` map (exposing `KITSHN_MESH_PROXY_<ALIAS>`).
     * Each deploy links the card to them (`uses`), and the deployer must call each one itself. A preview gets none.
     */
    proxies: Schema.optionalKey(ComposeProxiesSchema),
    /** Exact Compose host-access risk strings (`K-818`) that this app requests owner approval for. */
    hostAccess: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))).check(
        Schema.isMaxLength(64),
        Schema.isUnique(),
      ),
    ),
    ingress: Schema.optionalKey(Ingress),
  }),
  /**
   * Custom Worker JS on the Cloudflare edge (`main`), with optional static `assets` that it serves first. A site of
   * static files alone is a `site` app.
   */
  "cf-app": Schema.Struct({
    main: RepoPath,
    compatibilityDate: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
    compatibilityFlags: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,80}$/))).check(Schema.isMaxLength(20)),
    ),
    build: Schema.optionalKey(Text),
    assets: Schema.optionalKey(CfAppAssets),
    kv: Schema.optionalKey(Schema.Array(Identifier).check(Schema.isMaxLength(10))),
    durableObjects: Schema.optionalKey(
      Schema.Record(Identifier, Identifier).check(Schema.isMaxProperties(10)),
    ),
    crons: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isPattern(/^\S+( \S+){4,5}$/))).check(Schema.isMaxLength(3)),
    ),
    hostname: Schema.optionalKey(Hostnames),
  }),
  /**
   * Every file under `output`, except dot files (K-805), to a `site` card. On place-edge each file goes to R2
   * under an immutable prefix. The Site configuration switches with the revision. Data stays in its
   * `SiteDO`. On a machine the folder goes over a Session as one release (`release.bundle`), served at `hostname` with
   * `spa`, `autoindex` and `headers`.
   */
  site: Schema.Struct({
    output: RepoPath,
    active: Schema.optionalKey(recipeActive),
    /** A shell command that writes `output` before the deploy publishes it. */
    build: Schema.optionalKey(Text),
    hostname: Schema.optionalKey(Hostnames),
    /** The machines that a first deploy may put the site on (as for `compose`); without them, `place-edge`. */
    runsOn: Schema.optionalKey(RunOn),
    /** A LAN site runs on a machine: it needs `runsOn`, or a `card` on one. */
    ingress: Schema.optionalKey(Ingress),
    spa: Schema.optionalKey(SiteSpaSchema),
    autoindex: Schema.optionalKey(Schema.Boolean),
    headers: Schema.optionalKey(
      Schema.Record(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)), Schema.String).check(
        Schema.isMaxProperties(20),
      ),
    ),
  }),
  /** A page of one file, on a `site` card that exists. */
  file: Schema.Struct({ path: RepoPath }),
  /** A game port: DNS records, nftables doors and a relay. */
  ports: Schema.Struct({
    hostname: Hostname,
    port: Port,
    protocol: Schema.Literals(["tcp", "udp"]),
    srv: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,32}$/))),
  }),
  /**
   * One process that the daemon of a machine keeps running, with no Docker: `command` (an argv), `restart` (`always`,
   * `on-failure` by default, or `never`), and `port` and `hostname` when it serves HTTP. `kitshn apply` puts it on this
   * machine; `kitshn deploy` on the card of the app.
   */
  service: Schema.Struct({
    source: Schema.optionalKey(Schema.Boolean),
    runsOn: Schema.optionalKey(RunOn),
    command: Command,
    cwd: Schema.optionalKey(Text.check(Schema.isMaxLength(1024))),
    restart: Schema.optionalKey(Schema.Literals(["always", "on-failure", "never"])),
    port: Schema.optionalKey(Port),
    hostname: Schema.optionalKey(Hostnames),
    ingress: Schema.optionalKey(Ingress),
  }),
  /**
   * The Actions of a card that this recipe does not deploy: command Actions of a machine or of a card placed on one,
   * and `http` Actions of any card. A deploy sends `actions` with `actions.configure`, so an Action that the recipe
   * drops goes.
   */
  "card-actions": Schema.Struct({}),
  /** A custom plugin: kitshn passes `config` to `<kind>.deploy` and never reads it. */
  plugin: Schema.Struct({ kind: PluginKind, config: Schema.Unknown }),
};
export type PluginField = keyof typeof pluginFields;
export const PLUGIN_FIELDS = Object.keys(pluginFields) as PluginField[];
export type BuiltInField = Exclude<PluginField, "plugin">;

/**
 * The plugin and deploy op of each built-in field, which app options that op takes, and `driver`: the workload driver
 * of the card that `deploy.ensure_card` finds or makes for an app of the field with no `card`. A field with no driver
 * deploys to the card whose id is its app key.
 */
export const FIELD_TARGETS: Record<
  BuiltInField,
  {
    readonly kind: string;
    readonly deploy: string;
    readonly env: boolean;
    readonly backup: boolean;
    readonly driver: "compose" | "cf-worker" | "site" | "service" | null;
  }
> = {
  compose: { kind: "compose", deploy: "deploy.start", env: true, backup: true, driver: "compose" },
  "cf-app": { kind: "cf-app", deploy: "cf-app.deploy", env: true, backup: false, driver: "cf-worker" },
  site: { kind: "release", deploy: "release.deploy", env: false, backup: false, driver: "site" },
  file: { kind: "release", deploy: "release.deploy", env: false, backup: false, driver: null },
  ports: { kind: "ports", deploy: "ports.set", env: false, backup: true, driver: null },
  service: { kind: "service", deploy: "service.apply", env: true, backup: false, driver: "service" },
  "card-actions": { kind: "actions", deploy: "actions.configure", env: false, backup: false, driver: null },
};

/** Who a suggested Wire is for (`suggest.wires[].who`). */
const Who = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("everyone") }),
  Schema.Struct({ kind: Schema.Literal("member"), name: Text.check(Schema.isMaxLength(80)) }),
  Schema.Struct({
    kind: Schema.Literal("email"),
    email: Schema.String.check(Schema.isPattern(EMAIL_PATTERN)),
  }),
  Schema.Struct({ kind: Schema.Literal("machine"), name: Text.check(Schema.isMaxLength(80)) }),
  Schema.Struct({
    kind: Schema.Literal("repo"),
    repo: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/)),
  }),
]);
export type Who = typeof Who.Type;
/** A Wire that a first deploy suggests on the new card; the Owner keeps, changes or drops it in the Ask. */
export const SuggestedWire = Schema.Struct({
  who: Who,
  level: Schema.Literals(["view", "use", "control"]),
  ops: Schema.optionalKey(
    Schema.Array(Text.check(Schema.isMaxLength(120))).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  ),
  needsPasskey: Schema.optionalKey(Schema.Boolean),
  asks: Schema.optionalKey(Text.check(Schema.isMaxLength(80))),
  expiresIn: Schema.optionalKey(Schema.String.check(Schema.isPattern(EXPIRES_IN))),
});
export type SuggestedWire = typeof SuggestedWire.Type;
/** Where a first deploy puts a new card (`room`, a name or id) and its first Wires. Only a first deploy reads it. */
export const Suggest = Schema.Struct({
  room: Schema.optionalKey(Text.check(Schema.isMaxLength(80))),
  wires: Schema.optionalKey(Schema.Array(SuggestedWire).check(Schema.isMaxLength(20))),
});
export type Suggest = typeof Suggest.Type;

// ── Subscriptions (docs/v3/architecture.md section 1.6) ──────────────────────

const [CommandHandler, CoreRecipeHandler, OpHandler] = HandlerSchema.members;
/** A subscription name: the same rule as the `export` of a `recipe` handler, which names it. */
const SubscriptionName = CoreRecipeHandler.fields.export;
const {
  recipe: _recipe,
  handler: _handler,
  where: coreWhere,
  secrets: cards,
  ...specFields
} = SubscriptionSpecSchema.fields;
/**
 * One subscription as a recipe compiles it: `SubscriptionSpec` of the core without `recipe`, a `recipe` handler
 * without `repo` (the deploy sets both to the repo card), and a subject that defaults to the card of its app.
 * `secrets: true`: the keys of that card.
 */
export const RecipeSubscription = Schema.Struct({
  ...specFields,
  secrets: Schema.optionalKey(Schema.Union([Schema.Literal(true), cards.schema])),
  where: Schema.Struct({
    subject: Schema.optionalKey(coreWhere.fields.subject),
    match: coreWhere.fields.match,
  }),
  handler: Schema.Union([
    CommandHandler,
    Schema.Struct({ kind: CoreRecipeHandler.fields.kind, export: SubscriptionName }),
    OpHandler,
  ]),
});
export type RecipeSubscription = typeof RecipeSubscription.Encoded;

/** The rules of one subscription that the schema cannot say: the shape rules of core, and the name of a function. */
function subscriptionIssues(
  name: string,
  each: RecipeSubscription,
  issue: (path: string, message: string) => void,
) {
  const path = `subscriptions.${name}`;
  for (const problem of subscriptionShapeProblems(each)) issue(`${path}.${problem.path}`, problem.message);
  if (each.handler.kind === "recipe" && each.handler.export !== name)
    issue(`${path}.handler.export`, `A function handler names its own subscription: ${name}.`);
}

/**
 * The `SubscriptionSpec` of one subscription of a recipe for `subscriptions.create`: the subject defaults to
 * `appCard`, and `source` (which recipe, `recipeSource` of evaluate.ts) marks the recipe that declared it, with the
 * `machine` of a local apply. A machine checks a function handler out of the repo of the app card.
 */
export function subscriptionSpecOf(
  name: string,
  each: RecipeSubscription,
  at: {
    readonly appCard: string;
    readonly machine: string | null;
    readonly source: string;
  },
): SubscriptionSpec | { readonly problem: string } {
  const { handler, where, secrets, ...rest } = each;
  if (handler.kind === "recipe" && at.machine !== null)
    return {
      problem: `${name} runs a function of the recipe, which a machine checks out of GitHub. Deploy the recipe from its GitHub repository, or run a command instead.`,
    };
  return Schema.decodeUnknownSync(SubscriptionSpecSchema)({
    ...rest,
    where: { ...where, subject: where.subject ?? at.appCard },
    ...(secrets === undefined ? {} : { secrets: secrets === true ? [at.appCard] : secrets }),
    handler: handler.kind === "recipe" ? { ...handler, repo: at.appCard } : handler,
    recipe: { ...(at.machine === null ? {} : { repo: at.machine }), source: at.source, name },
  });
}

const optionalPluginFields = Object.fromEntries(
  PLUGIN_FIELDS.map((field) => [field, Schema.optionalKey(pluginFields[field])]),
) as { readonly [K in PluginField]: Schema.optionalKey<(typeof pluginFields)[K]> };

/** The most vault cards that `secrets` of an app names. */
export const CARD_SECRETS_MAX = 10;

/** The vault cards of `secrets` of an app, in the order that they give keys; the app's own card comes after them. */
export const secretsCardsOf = (app: { readonly secrets?: true | readonly string[] }): readonly string[] =>
  app.secrets === undefined || app.secrets === true ? [] : app.secrets;

const Route = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("tcp"), port: Port }),
  Schema.Struct({
    kind: Schema.Literal("http"),
    hostname: Schema.String,
    protocols: Schema.Array(Schema.Literals(["http", "https"])),
    pathPrefix: Schema.optionalKey(Schema.String),
    stripPrefix: Schema.optionalKey(Schema.Boolean),
    streaming: Schema.optionalKey(Schema.Boolean),
  }),
]).check(
  Schema.makeFilter((route) => {
    try {
      validateGatewayRoute(route);
      return true;
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid gateway route";
    }
  }),
);
const App = Schema.Struct({
  gateway: Schema.optionalKey(
    Schema.Struct({
      gatewayId: CardId,
      routes: Schema.Array(Route),
      serveOffline: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  ...optionalPluginFields,
  /**
   * The card that the app deploys to. Without it, a `compose` or `cf-app` app asks kitshn for its card on deploy
   * (`deploy.ensure_card`), and every other app deploys to the card with the app key as id.
   */
  card: Schema.optionalKey(CardId),
  /** The Room and Wires of a new card. kitshn reads it only when a first deploy creates the card. */
  suggest: Schema.optionalKey(Suggest),
  /** Branch that `push` deploys from (defaults to the repo's default branch in GitHub Actions). */
  branch: Schema.optionalKey(Text),
  /** K-820: the apps that deploy first. */
  needs: Schema.optionalKey(Schema.Struct({ apps: Schema.optionalKey(Schema.Array(AppKey)) })),
  /** The typed env of the app: secrets, values and constants (K-808). */
  env: Schema.optionalKey(EnvSchema),
  /** Store cards whose every key the app takes, besides `env`. */
  stores: Schema.optionalKey(Schema.Array(CardId).check(Schema.isMaxLength(20), Schema.isUnique())),
  /**
   * Compose and cf-app only: `true` takes every key of the app's own card; a list takes every key of these vault cards
   * (the later wins a key), then of the app's own card. The lowest source of the env (`CARD_SECRETS_MAX` cards).
   */
  secrets: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(true),
      Schema.Array(CardId).check(Schema.isMaxLength(CARD_SECRETS_MAX), Schema.isUnique()),
    ]),
  ),
  /**
   * Pull request previews:
   * - `hostname`: preview address pattern with `{pr}` (e.g. `app-pr-{pr}.example.com`). Enables ephemeral PR cards.
   * - `suggest`: the Room and Wires of a new preview card; default Private.
   * - `stores`: swap a store for another store card, or `null` to leave it out.
   * - `limits`: K-906, one CPU and memory limit for all previews together (compose only).
   */
  previews: Schema.optionalKey(
    Schema.Struct({
      hostname: Schema.optionalKey(PreviewHostname),
      suggest: Schema.optionalKey(Suggest),
      stores: Schema.optionalKey(Schema.Record(CardId, Schema.NullOr(CardId))),
      limits: Schema.optionalKey(RecipePreviewLimits),
    }),
  ),
  backup: Schema.optionalKey(Backup),
  /** Named commands that callers run on the card with typed params (`action.<name>`). Compose, service and card-actions apps. */
  actions: Schema.optionalKey(RecipeActions),
  /** The event subscriptions that a deploy keeps in step, by a name that is unique in the recipe. */
  subscriptions: Schema.optionalKey(Schema.Record(SubscriptionName, RecipeSubscription)),
  /**
   * The page of the app is a view of kitshn, which everybody can put beside Map and List. `needs`: what it may do, and
   * where. `path`: its page, `/` by default. `loads`: the websites that the page may load from. false: it is no view any
   * more.
   */
  view: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        name: Text,
        needs: Schema.Array(
          Schema.Struct({
            may: Schema.Union([Text, Schema.Array(Text).check(Schema.isMinLength(1))]),
            on: Schema.optionalKey(Text),
            asks: Schema.optionalKey(Schema.Boolean),
          }),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
        path: Schema.optionalKey(Text),
        loads: Schema.optionalKey(Schema.Array(Text)),
      }),
      Schema.Literal(false),
    ]),
  ),
});
/** One app of a recipe, as a recipe writes it. Set exactly one plugin field. */
export type App = typeof App.Encoded;
/** The field names of an app, which `RECIPE_RESERVED_NAMES` of the Worker keeps from external plugins. */
export const APP_FIELD_NAMES: readonly string[] = Object.keys(App.fields);
export type Apps = { readonly [key: string]: App };

const AppsSchema = Schema.Record(AppKey, App).check(Schema.isMinProperties(1));

export interface RecipeIssue {
  /** Dot path, such as `web.compose.file`. Empty for the whole recipe. */
  readonly path: string;
  readonly message: string;
}

const standard = Schema.toStandardSchemaV1(AppsSchema, {
  parseOptions: { errors: "all", onExcessProperty: "error" },
});

const pathText = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined) =>
  (path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join(".");

/** Normalizes a `hostname` string or array into a non-empty readonly list. */
export const hostnamesOf = (value: string | readonly string[]): readonly string[] =>
  typeof value === "string" ? [value] : value;

/** The plugin field of an app. It throws on an app that `validateRecipe` did not accept. */
export function pluginFieldOf(app: App): PluginField {
  const [field, ...rest] = PLUGIN_FIELDS.filter((name) => app[name] !== undefined);
  if (field === undefined || rest.length > 0) throw new Error("An app needs exactly one plugin field.");
  return field;
}

/** The workload driver of the card that `deploy.ensure_card` resolves for an app of `field`, or null (`FIELD_TARGETS`). */
export const ensuredDriverOf = (field: PluginField): "compose" | "cf-worker" | "site" | "service" | null =>
  field === "plugin" ? null : FIELD_TARGETS[field].driver;
/** Whether kitshn resolves the card of an app of `field` on deploy (`deploy.ensure_card`) when it names none. */
export const isEnsuredField = (field: PluginField): boolean => ensuredDriverOf(field) !== null;

/**
 * `lan` when the app serves only on the LAN: its plugin field sets `ingress: "lan"`, or it names a gateway, which
 * serves only LAN workloads. Null for the ingress of its place.
 */
export function ingressOf(app: App): "lan" | null {
  if (app.gateway !== undefined) return "lan";
  const config = app.compose ?? app.site ?? app.service;
  return config?.ingress === "lan" ? "lan" : null;
}

/** The card that an app deploys to, or null when kitshn resolves it on deploy (`deploy.ensure_card`). */
export function cardOf(key: string, app: App): string | null {
  if (app.card !== undefined) return app.card;
  // Existing service recipes address their card by key. Only runsOn requests first-deploy placement.
  if (app.service && app.service.runsOn === undefined) return key;
  // No `pluginFieldOf`: `validateRecipe` calls this on apps with a wrong number of plugin fields too.
  return PLUGIN_FIELDS.some((field) => isEnsuredField(field) && app[field] !== undefined) ? null : key;
}

/** The plugin kind of an app, for its ops such as `<kind>.logs`. */
export function pluginKindOf(app: App): string {
  const field = pluginFieldOf(app);
  if (field !== "plugin") return FIELD_TARGETS[field].kind;
  if (app.plugin === undefined) throw new Error("unreachable: pluginFieldOf found the plugin field");
  return app.plugin.kind;
}

const COMPOSE_PROJECT = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * What is wrong with the Compose file of an app for its recipe, or null. A blue-green app with a port starts each slot
 * on its own loopback port behind the daemon, so the file must listen on `${KITSHN_PORT}`, not on the recipe port.
 */
export function composeFileIssue(compose: NonNullable<App["compose"]>, text: string): string | null {
  if (compose.strategy !== "blue-green" || compose.port === undefined) return null;
  return text.includes("${KITSHN_PORT") || text.includes("$KITSHN_PORT")
    ? null
    : `A blue-green app with a port listens on \${KITSHN_PORT} (each slot gets its own); ${compose.file} never names it.`;
}

function backupIssues(field: PluginField, backup: Backup, issue: (path: string, message: string) => void) {
  if ((backup.quiesce === undefined) !== (backup.resume === undefined))
    issue("backup", "Set quiesce and resume together.");
  if ((backup.stop === undefined) !== (backup.start === undefined))
    issue("backup", "Set stop and start together.");
  if (field === "compose") {
    // `deploy.start` takes only a dump: the daemon backs up every named volume and the data folder itself.
    if (backup.paths.length > 0)
      issue("backup.paths", "Compose backs up every named volume and the data folder; list no paths.");
    for (const name of ["quiesce", "resume", "stop", "start"] as const)
      if (backup[name] !== undefined) issue(`backup.${name}`, "Compose takes only a dump command.");
    if ((backup.dump === undefined) !== (backup.service === undefined))
      issue("backup", "Set dump and service together: the dump runs in that Compose service.");
    return;
  }
  if (backup.service !== undefined) issue("backup.service", "Only a Compose app names a service.");
  // `ports.set` takes one world folder.
  if (field === "ports" && backup.paths.length !== 1)
    issue("backup.paths", "A port backs up one world folder: list exactly one path.");
  if (field === "plugin" && backup.paths.length === 0)
    issue("backup.paths", "List at least one path to back up.");
}

/**
 * The rules of an Active Site config that `site.configure` checks without the map, so `kitshn check` reports them
 * before a deploy. The checks of cards and Members stay with the Worker.
 */
function activeIssues(active: typeof recipeActive.Encoded, issue: (path: string, message: string) => void) {
  const hooks = active.hooks ?? {};
  for (const [name, each] of Object.entries(active.ops ?? {}))
    if (each.grantedBy !== undefined) issue(`site.active.ops.${name}.grantedBy`, "kitshn sets grantedBy.");
  for (const [name, each] of Object.entries(hooks))
    if (each.grantedBy !== undefined) issue(`site.active.hooks.${name}.grantedBy`, "kitshn sets grantedBy.");
  for (const [name, each] of Object.entries(active.inbound ?? {})) {
    const path = `site.active.inbound.${name}`;
    if (each.grantedBy !== undefined) issue(`${path}.grantedBy`, "kitshn sets grantedBy.");
    if (each.target.kind === "collection" && !Object.hasOwn(active.collections ?? {}, each.target.collection))
      issue(`${path}.target`, `${each.target.collection} is no collection of this site.`);
    if (each.target.kind === "kv" && active.kv !== true)
      issue(`${path}.target`, "An inbound webhook that writes a kv key needs kv: true.");
  }
  for (const [name, cron] of Object.entries(active.crons ?? {}))
    if (!Object.hasOwn(hooks, cron.hook))
      issue(`site.active.crons.${name}.hook`, `${cron.hook} is no hook of this site.`);
}

/** Why kitshn would refuse this view, before anything is sent. It looks at no place. */
export function viewProblem({
  name,
  path,
  loads = [],
  needs,
}: Exclude<NonNullable<App["view"]>, false>): string | null {
  for (const want of needs) {
    const made = viewNeeds(want, () => ({ targetKind: "room", targetId: "x" as RoomId }));
    if ("problem" in made) return made.problem;
  }
  return viewConfigProblem({ name, ...(path === undefined ? {} : { path }), loads: [...loads] });
}

function appIssues(key: string, app: App): RecipeIssue[] {
  const issues: RecipeIssue[] = [];
  const issue = (path: string, message: string) =>
    issues.push({ path: path === "" ? key : `${key}.${path}`, message });

  const fields = PLUGIN_FIELDS.filter((name) => app[name] !== undefined);
  const [field] = fields;
  if (field === undefined || fields.length > 1) {
    issue("", `Set exactly one of ${PLUGIN_FIELDS.join(", ")}; this app sets ${fields.length}.`);
    return issues;
  }
  if (app.gateway) {
    if (field !== "compose" && field !== "site" && field !== "service")
      issue("gateway", "Only machine workloads can use a LAN gateway.");
    if (app.previews) issue("previews", "Deploy previews separately from a LAN gateway.");
  }
  if (ingressOf(app) === "lan") {
    // A Site with no machine runs on place-edge, which has no LAN.
    if (field === "site" && !app.card && app.site?.runsOn === undefined)
      issue("site.runsOn", "Choose a LAN machine for this Site.");
    // A preview card gets no LAN ingress, so it would take a Cloudflare address.
    if (app.previews && !app.gateway) issue("previews", "A LAN app has no previews.");
  }
  const target = field === "plugin" ? { env: true, backup: true } : FIELD_TARGETS[field];
  // Docker takes only lowercase project names, and the daemon names the project after the card.
  if (field === "compose" && app.card !== undefined && !COMPOSE_PROJECT.test(app.card))
    issue("card", `A Compose card id is lowercase letters, digits, - and _; ${app.card} is not.`);
  if (field === "compose" && app.compose?.healthcheck !== undefined && app.compose.strategy !== "blue-green")
    issue(
      "compose.healthcheck",
      'Only a blue-green app waits for a health check; set strategy: "blue-green".',
    );
  if (app.suggest !== undefined && cardOf(key, app) !== null)
    issue(
      "suggest",
      "Set suggest only on a compose, cf-app or site app without card: it sets up the card that a first deploy creates.",
    );
  if (field === "cf-app") {
    const cf = app["cf-app"]!;
    const names = [
      ...(cf.assets === undefined ? [] : ["ASSETS"]),
      ...(cf.kv ?? []),
      ...Object.keys(cf.durableObjects ?? {}),
      ...Object.keys(app.env ?? {}),
    ];
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice !== undefined) issue("cf-app", `The binding name ${twice} is used twice.`);
  }
  for (const { key: name, message } of envSchemaIssues(app.env ?? {})) issue(`env.${name}`, message);
  if (app.previews !== undefined && (!isEnsuredField(field) || field === "service"))
    issue("previews", "Only a compose, cf-app or site app has previews.");
  else if (app.previews?.limits !== undefined && field !== "compose")
    issue("previews.limits", "Only a compose app limits its previews.");
  // The same names that the daemon refuses for an external plugin.
  const kindProblem = app.plugin === undefined ? null : pluginNameProblem(app.plugin.kind, KERNEL_NAMESPACES);
  if (kindProblem !== null) issue("plugin.kind", `"${app.plugin!.kind}" is taken: ${kindProblem}.`);

  const stores = app.stores ?? [];
  const takesEnv = stores.length > 0 || Object.keys(app.env ?? {}).length > 0;
  if (takesEnv && !target.env) issue("env", `A ${field} app takes no env or store values.`);
  if (app.secrets !== undefined && field !== "compose" && field !== "cf-app")
    issue("secrets", `Only a compose or cf-app app takes the keys of its card; a ${field} app does not.`);
  const swappable = new Set([
    ...stores,
    ...secretsCardsOf(app),
    ...Object.values(app.env ?? {}).flatMap((spec) =>
      spec.kind !== "literal" && spec.from !== undefined ? [spec.from] : [],
    ),
  ]);
  for (const [store, replacement] of Object.entries(app.previews?.stores ?? {})) {
    if (!swappable.has(store))
      issue(`previews.stores.${store}`, `${store} is not one of the stores of this app.`);
    else if (replacement === store)
      issue(`previews.stores.${store}`, "A preview store must differ from the store it replaces.");
  }

  for (const [name, each] of Object.entries(app.subscriptions ?? {})) subscriptionIssues(name, each, issue);
  const problem = app.view ? viewProblem(app.view) : null;
  if (problem !== null) issue("view", problem);
  if (app.service?.runsOn !== undefined && app.card !== undefined)
    issue("service.runsOn", "Choose either an existing service card or runsOn for first deployment.");
  if (app.service?.source && app.service.cwd !== undefined)
    issue("service.cwd", "A service with source runs at the root of its bundle. Omit cwd.");
  if (app.actions !== undefined) actionIssues(field, app.actions, issue);
  else if (field === "card-actions") issue("actions", "A cardActions app sets actions.");
  if (app.site?.active !== undefined) {
    activeIssues(app.site.active, issue);
    const problem = app.site.runsOn === undefined ? null : machineDataProblem(app.site.active);
    if (problem !== null) issue("site.active", problem);
  }
  if (app.backup === undefined) return issues;
  if (!target.backup) issue("backup", `A ${field} app has no backup. Compose apps and ports have one.`);
  else backupIssues(field, app.backup, issue);
  return issues;
}

/** Every rule that a recipe breaks. An empty list means that the CLI can deploy it. Pure. */
export function validateRecipe(input: unknown): RecipeIssue[] {
  const result = standard["~standard"].validate(input);
  if (result instanceof Promise) throw new Error("The recipe schema must validate synchronously.");
  if (result.issues !== undefined)
    return result.issues.map((issue) => ({ path: pathText(issue.path), message: issue.message }));
  const apps: Apps = result.value;
  const issues = Object.entries(apps).flatMap(([key, app]) => appIssues(key, app));
  const owners = new Map<string, string>();
  for (const [key, app] of Object.entries(apps)) {
    for (const [name, hook] of Object.entries(app.site?.active?.hooks ?? {})) {
      if (hook.target.kind !== "app") continue;
      const sibling = hook.target.app;
      const target = Object.hasOwn(apps, sibling) ? apps[sibling] : undefined;
      const path = `${key}.site.active.hooks.${name}.target`;
      if (!target || !app.needs?.apps?.includes(sibling))
        issues.push({ path, message: `Hook target ${sibling} must be a dependency in this recipe.` });
      else if (!target.compose && !target.service?.hostname && !target["cf-app"]?.hostname)
        issues.push({
          path,
          message: `Hook target ${sibling} needs a Compose app, service or Worker with a hostname.`,
        });
    }
    const card = cardOf(key, app);
    if (card === null) continue;
    if (app.card === undefined && !Schema.is(CardId)(card))
      issues.push({ path: key, message: "This key cannot be used as a Card ID. Set card explicitly." });
    const other = owners.get(card);
    if (other !== undefined)
      issues.push({ path: key, message: `The apps ${other} and ${key} deploy to the card ${card}.` });
    owners.set(card, key);
  }
  const subscribers = new Map<string, string>();
  for (const [key, app] of Object.entries(apps))
    for (const name of Object.keys(app.subscriptions ?? {})) {
      const other = subscribers.get(name);
      if (other !== undefined)
        issues.push({
          path: `${key}.subscriptions.${name}`,
          message: `${other} also names the subscription ${name}; each name is unique in the recipe.`,
        });
      subscribers.set(name, key);
    }
  const order = deployOrder(apps);
  if ("error" in order) issues.push({ path: "", message: order.error });
  return issues;
}

// A stored recipe can omit siblings the viewer cannot see. This read only discovers the app's plugin.
export function storedPluginKind(key: string, input: unknown): string | null {
  const decoded = Schema.decodeUnknownOption(App)(input);
  if (decoded._tag === "None" || appIssues(key, decoded.value).length) return null;
  return pluginKindOf(decoded.value);
}
