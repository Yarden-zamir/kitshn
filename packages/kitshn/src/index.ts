/**
 * The `kitshn` module of `kitshn.recipe.ts` (K-801): the recipe constructors and their types. It has no imports, so
 * the CLI serves it as one in-memory module when it runs a recipe (K-803), and its `.d.ts` stands alone in the
 * `kitshn-env.d.ts` that `kitshn types` writes. The CLI checks the compiled JSON again with the schema of
 * `src/v3/recipe.ts`, so this file shapes values and leaves the rules to that schema.
 */

// ── Inputs and the facts of a kitshn ─────────────────────────────────────────

/** What kitshn passes to a recipe function: where the app lives. The recipe declares what the app is. */
export interface Inputs {
  /** The main zone of this kitshn, such as `example.com`. `kitshn try` passes `localhost`. */
  readonly zone: Lowercase<string>;
  /** The main zone, then the further zones that an app address may use (K-817). */
  readonly zones: readonly Lowercase<string>[];
  readonly repo: {
    readonly owner: string;
    /** The GitHub spelling, which may hold capitals. */
    readonly name: string;
    /** `name` as one DNS label: lowercase, other characters as `-`. */
    readonly slug: Lowercase<string>;
  };
}

/**
 * The facts of one kitshn, which `kitshn types --server` adds to `kitshn-env.d.ts`: its Room and Member names, the
 * keys of its stores, its plugin configs and the services of the local `compose.yaml`. Empty, every name is a string.
 */
export interface KitshnFacts {}

type Fact<K extends string, Fallback> = KitshnFacts extends { readonly [P in K]: infer T } ? T : Fallback;
type SuggestedName<K extends string> = Fact<K, never> | (string & {});
/** A Room name of this kitshn; any other name asks the Owner to create that Room. */
export type RoomName = SuggestedName<"rooms">;
/** A named Member of this kitshn; an unknown name is skipped on the first deploy. */
export type MemberName = SuggestedName<"members">;
type SecretStores = Fact<"secretStores", { readonly [store: string]: string }>;
type ValueStores = Fact<"valueStores", { readonly [store: string]: string }>;
type PluginConfigs = Fact<"plugins", {}>;
/** A service of `compose.yaml`. */
export type ComposeService = Fact<"services", string>;

/** `name` of a GitHub repo as one DNS label. */
export const repoSlug = (name: string): Lowercase<string> =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") as Lowercase<string>;

// ── env: secrets, values and constants ───────────────────────────────────────

const ENV = Symbol("kitshn.env");
interface EnvCommon<Store extends string, Key extends string> {
  readonly description?: string;
  /** The app deploys without it. */
  readonly optional?: boolean;
  /**
   * A card that gives the key, for a key that several apps or the previews share. Without it, the app takes the key from
   * the stores that the map binds to it, and last from its own card.
   */
  readonly from?: Store;
  /** The key in that store, when it differs from the env key. */
  readonly key?: Key;
}
/** A key of the env of an app: made by `secret.*` or `value.*`. */
export interface EnvEntry {
  readonly [ENV]: Readonly<Record<string, unknown>>;
}
const entry = (spec: Record<string, unknown>): EnvEntry => ({
  [ENV]: Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined)),
});

type StoreKey<Stores, S> = S extends keyof Stores ? Stores[S] & string : string;

/** Encrypted secrets of a card. A secret has no default and no preview value, so none lands in a recipe. */
export const secret = {
  string: <S extends keyof SecretStores & string = never>(
    options: EnvCommon<S, StoreKey<SecretStores, S>> & {
      readonly minLength?: number;
      readonly pattern?: string;
      /** `false`: previews never get it. `"override"`: previews get only its `preview:<KEY>` value. */
      readonly preview?: boolean | "override";
    } = {},
  ): EnvEntry =>
    entry({
      kind: "secret",
      ...options,
      preview: options.preview === false ? "block" : options.preview === "override" ? "override" : undefined,
    }),
};

type ValueOptions<T, S extends string> = EnvCommon<S, StoreKey<ValueStores, S>> & {
  readonly default?: T;
  /** `false`: previews never get it. A value: previews get that value. */
  readonly preview?: boolean | T;
};
const valueEntry = (
  type: string,
  options: { readonly default?: string | number | boolean; readonly preview?: string | number | boolean },
  extra: Record<string, unknown> = {},
) => {
  const { default: fallback, preview, ...rest } = options;
  return entry({
    kind: "value",
    type,
    ...rest,
    ...extra,
    default: fallback === undefined ? undefined : String(fallback),
    // A bool value takes a boolean preview as its preview value; the other types read it as on or off.
    preview:
      preview === undefined || (preview === true && type !== "bool")
        ? undefined
        : preview === false && type !== "bool"
          ? "block"
          : { value: String(preview) },
  });
};

/** Typed plain values of a card, with a default and a preview value. */
export const value = {
  string: <S extends keyof ValueStores & string = never>(
    options: ValueOptions<string, S> & {
      readonly pattern?: string;
      readonly minLength?: number;
      readonly maxLength?: number;
    } = {},
  ): EnvEntry => valueEntry("string", options),
  int: <S extends keyof ValueStores & string = never>(
    options: ValueOptions<number, S> & { readonly min?: number; readonly max?: number } = {},
  ): EnvEntry => valueEntry("int", options),
  bool: <S extends keyof ValueStores & string = never>(options: ValueOptions<boolean, S> = {}): EnvEntry =>
    valueEntry("bool", options),
  oneOf: <const V extends readonly [string, ...string[]], S extends keyof ValueStores & string = never>(
    values: V,
    options: ValueOptions<V[number], S> = {},
  ): EnvEntry => valueEntry("oneOf", options, { values: [...values] }),
  url: <S extends keyof ValueStores & string = never>(options: ValueOptions<string, S> = {}): EnvEntry =>
    valueEntry("url", options),
};

/** The env of an app: secrets, values, and plain strings, which go to the app as constants. */
export type Env = { readonly [key: string]: EnvEntry | string };

// ── Actions (K-1781) ─────────────────────────────────────────────────────────

/**
 * A param of an Action inside `run`. It turns into `{name}` in a string, and the type refuses math and comparisons on
 * it: kitshn fills the value when a caller runs the Action, never when the recipe runs.
 */
export interface Slot<T> {
  readonly [Symbol.toPrimitive]: (hint: string) => string;
  toString(): string;
  /** Only the type uses it. */
  readonly __value?: T;
}
const PARAM = Symbol("kitshn.param");
export interface Param<T> {
  readonly [PARAM]: Readonly<Record<string, unknown>>;
  readonly __value?: T;
}
const paramOf = <T>(spec: Record<string, unknown>): Param<T> => ({ [PARAM]: spec });

/** The params of an Action, which a caller fills. */
export const param = {
  /** An integer from `min` to `max`. */
  int: (options: { readonly min: number; readonly max: number }): Param<number> =>
    paramOf({ type: "int", min: options.min, max: options.max }),
  /** One of a list of words. */
  oneOf: <const V extends readonly [string, ...string[]]>(values: V): Param<V[number]> =>
    paramOf({ type: "enum", values: [...values] }),
  /** A text that matches `pattern` in full and never starts with `-`. `maxLength` defaults to 256. */
  string: (options: { readonly pattern: string; readonly maxLength?: number }): Param<string> =>
    paramOf({
      type: "string",
      pattern: options.pattern,
      ...(options.maxLength === undefined ? {} : { maxLength: options.maxLength }),
    }),
};

const ACTION = Symbol("kitshn.action");
export interface Action {
  readonly [ACTION]: Readonly<Record<string, unknown>>;
}
type Slots<P> = { readonly [K in keyof P]: P[K] extends Param<infer T> ? Slot<T> : never };

type ActionCommon = Pick<RecipeAction, "title" | "level" | "hidden" | "schedule" | "notify" | "concurrency">;

/** A command Action: it runs on the machine of its card. */
export interface CommandActionOptions<P> extends ActionCommon {
  readonly kind?: "command";
  /** The Compose service that runs it (compose apps only); without it, it runs on the host of the machine. */
  readonly service?: ComposeService;
  readonly params?: P;
  readonly run: (params: Slots<P>) => readonly string[];
  /**
   * What else starts it as a Job of the deployer: `login` when the daemon of its machine starts, `wake` each time the
   * machine connects again, `webhook` a POST with the token of `actions.webhook_token`. A triggered Action takes no params.
   */
  readonly trigger?: "login" | "wake" | "webhook";
  /** Stop the program after this long (1 s to 1 day). */
  readonly timeoutMs?: number;
  /** The folder that a host Action runs in. */
  readonly cwd?: string;
  /** Store cards whose keys the process gets as variables. */
  readonly secrets?: readonly string[];
}

/**
 * An `http` Action: the Worker calls an HTTPS URL itself, so it needs no machine and fits any card. Headers and body
 * may hold `{secret:KEY}` and `{value:KEY}` of the card, which kitshn fills at each run and never logs; the URL never
 * holds one.
 */
export interface HttpActionOptions extends ActionCommon {
  readonly kind: "http";
  /** https on a public name, with no credentials and no fragment. */
  readonly url: string;
  /** Default `GET`. */
  readonly method?: "GET" | "POST" | "HEAD";
  /** Up to 16 headers, such as `{ authorization: "Bearer {secret:API_TOKEN}" }`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** POST only, at most 64 KB. */
  readonly body?: string;
  /** The status codes that pass. Default 200 to 299. */
  readonly expectStatus?: number | readonly number[];
  /** A dotted path into the JSON answer, and the value that it must hold, such as `{ path: "result.status", equals: "active" }`. */
  readonly expectJsonPath?: { readonly path: string; readonly equals: string | number | boolean };
  /** Only `webhook`: an http Action runs on no machine. */
  readonly trigger?: "webhook";
  /** End the call after this long (1 s to 30 s, default 15 s). */
  readonly timeoutMs?: number;
}

/** Copies the fields of `options` that are set, so a recipe never holds `undefined`. */
const setFields = (options: object, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const value = (options as Record<string, unknown>)[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );

/**
 * A named Action of a card, which callers run with `kitshn do` (`action.<name>`). A command Action: `run` gets a slot
 * per param and returns the argv. An `http` Action (`kind: "http"`): the Worker calls `url`. With `schedule`, kitshn
 * also runs it on that 5-field UTC cron, as the Member who deployed it.
 */
export function action(options: HttpActionOptions): Action;
export function action<const P extends { readonly [name: string]: Param<unknown> } = {}>(
  options: CommandActionOptions<P>,
): Action;
export function action(
  options: HttpActionOptions | CommandActionOptions<Record<string, Param<unknown>>>,
): Action {
  const common = setFields(options, ["title", "level", "hidden"]);
  const timing = setFields(options, ["schedule", "notify", "trigger", "concurrency", "timeoutMs"]);
  if (options.kind === "http")
    return {
      [ACTION]: {
        kind: "http",
        ...common,
        ...setFields(options, ["url", "method", "headers", "body", "expectStatus", "expectJsonPath"]),
        ...timing,
      },
    };
  const params = options.params ?? {};
  const slots = Object.fromEntries(
    Object.keys(params).map((name) => {
      const text = `{${name}}`;
      return [name, Object.freeze({ [Symbol.toPrimitive]: () => text, toString: () => text })];
    }),
  ) as unknown as Slots<Record<string, Param<unknown>>>;
  const run = options.run(slots).map((part) => String(part));
  return {
    [ACTION]: {
      ...common,
      run,
      ...setFields(options, ["service"]),
      ...timing,
      ...setFields(options, ["cwd"]),
      ...(options.secrets === undefined ? {} : { secrets: [...options.secrets] }),
      ...(Object.keys(params).length === 0
        ? {}
        : { params: Object.fromEntries(Object.entries(params).map(([name, each]) => [name, each[PARAM]])) }),
    },
  };
}

// ── Events: subscribe (docs/v3/architecture.md section 1.6) ──────────────────

/** A JSON value, as `JSON.parse` returns it. */
export type Json = null | number | boolean | string | JsonArray | JsonObject;
export interface JsonArray extends ReadonlyArray<Json> {}
export interface JsonObject {
  readonly [x: string]: Json;
}

// BEGIN generated recipe contracts
// Generated by bun packages/edge/scripts/generate-contracts.ts

export type EventPayloads = {
  readonly "place.login": { readonly placeId: string; readonly bootId: string };
  readonly "place.wake": { readonly placeId: string; readonly sleptMs: number };
  readonly "place.boot": { readonly placeId: string; readonly bootId: string };
  readonly "job.ended": {
    readonly jobId: string;
    readonly kind: string;
    readonly state: string;
    readonly exitCode: number | null;
    readonly placeId: string | null;
    readonly name?: string;
    readonly sha?: string;
    readonly tag?: string;
    readonly branch?: string;
    readonly pr?: number;
  };
  readonly "service.crashed": { readonly exitCode: number | null; readonly restarts: number };
  readonly "github.pushed": {
    readonly repo: string;
    readonly repoId: string;
    readonly ref: string;
    readonly branch: string;
    readonly sha: string;
    readonly before: string | null;
    readonly pusher: string;
  };
  readonly "github.pr_synced": {
    readonly repo: string;
    readonly repoId: string;
    readonly pr: number;
    readonly action: string;
    readonly baseRef: string;
    readonly headRef: string;
    readonly headSha: string;
    readonly fork: boolean;
    readonly author: string;
    readonly sender?: string;
    readonly trusted: boolean;
  };
  readonly "github.tagged": {
    readonly repo: string;
    readonly repoId: string;
    readonly tag: string;
    readonly sha: string;
  };
  readonly "site.submitted": { readonly collection: string; readonly rowId: string };
  readonly "site.uploaded": {
    readonly uploadId: string;
    readonly filename: string;
    readonly contentType: string;
    readonly sizeBytes: number;
  };
  readonly "app.event": {
    readonly cardId: string;
    readonly name: string;
    readonly data?: { readonly [x: string]: Json };
  };
  readonly "action.failed": {
    readonly action: string;
    readonly kind: "command" | "http";
    readonly consecutiveFailures: number;
    readonly authError: boolean;
    readonly error: string | null;
  };
  readonly "action.recovered": { readonly action: string; readonly kind: "command" | "http" };
  readonly "value.expiring": {
    readonly cardId: string;
    readonly key: string;
    readonly expiresAt: number;
    readonly daysLeft: number;
  };
  readonly "value.expired": { readonly cardId: string; readonly key: string; readonly expiresAt: number };
};

type EventFields = {
  readonly id: string;
  readonly source: string;
  readonly v: number;
  readonly subject: string;
  readonly time: number;
  readonly seq: number;
  readonly causationId: string | null;
  readonly depth: number;
};

export type Outcome =
  | { readonly _tag: "ack" }
  | { readonly _tag: "retry"; readonly delay?: number }
  | { readonly _tag: "snooze"; readonly delay: number }
  | { readonly _tag: "term"; readonly reason: string };

type RecipeAction = {
  readonly kind?: "command" | "http";
  readonly title: string;
  readonly level: "use" | "control";
  readonly hidden?: boolean;
  readonly run?: ReadonlyArray<string>;
  readonly service?: string;
  readonly params?: {
    readonly [x: string]:
      | { readonly type: "int"; readonly min: number; readonly max: number }
      | { readonly type: "enum"; readonly values: ReadonlyArray<string> }
      | { readonly type: "string"; readonly pattern: string; readonly maxLength?: number };
  };
  readonly url?: string;
  readonly method?: "GET" | "POST" | "HEAD";
  readonly headers?: { readonly [x: string]: string };
  readonly body?: string;
  readonly expectStatus?: number | ReadonlyArray<number>;
  readonly expectJsonPath?: { readonly path: string; readonly equals: string | number | boolean };
  readonly schedule?: string;
  readonly notify?: "on-fail" | "always" | "never";
  readonly trigger?: "login" | "wake" | "webhook";
  readonly concurrency?: "forbid" | "replace";
  readonly timeoutMs?: number;
  readonly cwd?: string;
  readonly secrets?: ReadonlyArray<string>;
  readonly approval?: string;
  readonly ofApp?: true;
};

type SiteConfig = {
  readonly state?: boolean;
  readonly kv?: boolean;
  readonly live?: boolean;
  readonly visitorChoices?: boolean;
  readonly hooks?: {
    readonly [x: string]: {
      readonly target:
        | {
            readonly kind: "card";
            readonly cardId: string;
            readonly path: string;
            readonly method?: "POST" | "PUT" | "PATCH";
          }
        | {
            readonly kind: "external";
            readonly urlStore: { readonly storeId: string; readonly key: string };
            readonly method?: "POST" | "PUT" | "PATCH";
          };
      readonly envelope?: "kitshn" | "raw";
      readonly delivery?: "sync" | "queue";
      readonly maxAttempts?: number;
      readonly rateLimit?: false | { readonly max: number; readonly windowSec: number };
      readonly maxBodyBytes?: number;
      readonly turnstile?:
        false | { readonly secretStore: { readonly storeId: string; readonly key: string } };
      readonly level?: "use" | "control";
    };
  };
  readonly collections?: {
    readonly [x: string]: {
      readonly shape?: {
        readonly fields: {
          readonly [x: string]: {
            readonly type: "string" | "number" | "boolean";
            readonly optional?: boolean;
            readonly nullable?: boolean;
          };
        };
        readonly allowExtra?: boolean;
      };
      readonly rules?: {
        readonly read?: "view" | "use" | "control" | "author" | "author | control" | "none";
        readonly create?: "view" | "use" | "control" | "none";
        readonly update?: "view" | "use" | "control" | "author" | "author | control" | "none";
        readonly delete?: "view" | "use" | "control" | "author" | "author | control" | "none";
      };
      readonly compoundIndexes?: ReadonlyArray<{
        readonly where: ReadonlyArray<string>;
        readonly sort: "createdAt" | "updatedAt";
      }>;
      readonly indexes?: ReadonlyArray<string>;
      readonly createRateLimit?: false | { readonly max: number; readonly windowSec: number };
      readonly maxCreateBodyBytes?: number;
    };
  };
  readonly queries?: {
    readonly [x: string]: {
      readonly level?: "view" | "use" | "control";
      readonly sql: string;
      readonly params?: ReadonlyArray<string>;
    };
  };
  readonly uploads?: {
    readonly enabled: boolean;
    readonly maxBytes?: number;
    readonly maxTotalBytes?: number;
    readonly read?: "view" | "use" | "control";
    readonly create?: "use" | "control";
    readonly delete?: "author" | "author | control" | "control";
    readonly keepLocation?: boolean;
  };
  readonly ops?: {
    readonly [x: string]: {
      readonly cardId: string;
      readonly op: string;
      readonly fixedInput?: { readonly [x: string]: Json };
      readonly allowInputKeys?: ReadonlyArray<string>;
      readonly level?: "use" | "control";
    };
  };
  readonly inbound?: {
    readonly [x: string]: {
      readonly auth: "wire" | { readonly secretStore: { readonly storeId: string; readonly key: string } };
      readonly target:
        | { readonly kind: "collection"; readonly collection: string }
        | { readonly kind: "kv"; readonly key: string; readonly mode?: "put" | "patch" };
      readonly maxBodyBytes?: number;
      readonly rateLimit?: false | { readonly max: number; readonly windowSec: number };
    };
  };
  readonly notify?: {
    readonly enabled: boolean;
    readonly recipients: ReadonlyArray<string>;
    readonly level?: "use" | "control";
    readonly rateLimit?: false | { readonly max: number; readonly windowSec: number };
  };
  readonly crons?: {
    readonly [x: string]: { readonly schedule: string; readonly hook: string; readonly payload?: Json };
  };
  readonly contact?: string;
  readonly visitorLimits?: {
    readonly perMinute?: false | number;
    readonly perDay?: false | number;
    readonly perVisitorPerDay?: false | number;
  };
};

export type RunOn = string | ReadonlyArray<string> | { readonly allOf: ReadonlyArray<string> };

export type Healthcheck = {
  readonly path?: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
};

export type DeployStrategy = "recreate" | "blue-green";

export type RecipeField =
  "compose" | "cf-app" | "site" | "file" | "ports" | "service" | "card-actions" | "plugin";
export type EventType = keyof EventPayloads;
export type LocalEventType = "place.login" | "place.wake" | "place.boot";
export type PayloadField<E extends EventType> = keyof EventPayloads[E] & string;
export interface EventEnvelope<E extends EventType = EventType> extends EventFields {
  readonly type: E;
  readonly data: EventPayloads[E];
}
const ACTIVE_KEYS = [
  "state",
  "kv",
  "live",
  "visitorChoices",
  "hooks",
  "collections",
  "queries",
  "uploads",
  "ops",
  "inbound",
  "notify",
  "crons",
  "contact",
  "visitorLimits",
] as const satisfies readonly (keyof ActiveSite)[];
// END generated recipe contracts

/**
 * How long, as a whole number and a unit: `30s`, `10m`, `2h` or `1d`. The recipe compiles it to milliseconds, so a
 * time reads the same here as `expiresIn` of a Wire, and no number hides its unit.
 */
export type Duration = `${number}${"s" | "m" | "h" | "d"}`;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const durationMs = (text: Duration, path: string): number => {
  const unit = String(text).slice(-1);
  const count = Number(String(text).slice(0, -1));
  return Object.hasOwn(UNIT_MS, unit) && Number.isInteger(count) && count > 0
    ? count * UNIT_MS[unit as keyof typeof UNIT_MS]
    : refuse(`${path} is no duration such as 30s, 10m, 2h or 1d.`);
};

/** Done. A callback that returns nothing acks too. */
export const ack = (): Extract<Outcome, { _tag: "ack" }> => ({ _tag: "ack" });
/** Run again later, which spends an attempt: after `delay`, else after the backoff of kitshn. */
export const retry = (delay?: Duration): Outcome =>
  delay === undefined ? { _tag: "retry" } : { _tag: "retry", delay: durationMs(delay, "retry") };
/** Run again after `delay` (at least 10 s) without spending an attempt. */
export const snooze = (delay: Duration): Outcome => ({ _tag: "snooze", delay: durationMs(delay, "snooze") });
/** Give up now: the delivery is dead and says `reason`. */
export const term = (reason: string): Outcome => ({ _tag: "term", reason });

/**
 * For a build: not on this machine, such as a Mac on battery. The next machine of `runOn` gets it, and after the last one
 * the `fallback`. The Events of the card and the check of the commit say why. A command says the same with exit 75.
 */
export const notHere = (why: string) => ({ _tag: "not-here", why }) as const;

/** What a callback gets besides the event. */
export interface HandlerContext {
  /** 1 for the first run of the delivery. */
  readonly attempt: number;
  /** What the last `heartbeat` of an earlier attempt kept, else null. */
  readonly checkpoint: unknown;
  /**
   * Keeps the lease alive and, with an argument, keeps a small JSON checkpoint for the next attempt. `fenced` or
   * `canceled`: stop now, because the delivery is no longer this run's.
   */
  heartbeat(checkpoint?: unknown): Promise<"ok" | "fenced" | "canceled">;
}
/** What `site.uploaded` adds: a copy of the file for this attempt. It goes when the run ends, so move it to keep it. */
export interface FileContext {
  readonly file: { readonly path: string };
}
/**
 * A callback of a recipe, which a machine of `runOn` runs from a checkout of the repo. For a GitHub event it is a build of
 * its commit: it passed when it returns, and failed when it throws. The same commit gives the same result, so it can
 * neither retry nor snooze, and keeps no checkpoint.
 */
export type Callback<E extends EventType = EventType> = (
  event: EventEnvelope<E>,
  context: E extends `github.${string}`
    ? Pick<HandlerContext, "attempt">
    : E extends "site.uploaded"
      ? HandlerContext & FileContext
      : HandlerContext,
) => Promise<CallbackEnd<E> | void> | CallbackEnd<E> | void;
type CallbackEnd<E extends EventType> = E extends `github.${string}`
  ? ReturnType<typeof ack | typeof notHere>
  : Outcome;

/** One op that kitshn runs as the subscriber, on the edge, with no machine. */
export interface OpRun {
  readonly op: string;
  readonly input?: { readonly [key: string]: unknown };
}

/** The options of `subscribe`. */
export interface SubscriptionOptions<E extends EventType> {
  readonly on: E;
  readonly where?: {
    /** A card id, or `{ room }`: every card of that Room and its Folders. Default: the card of the app. */
    readonly subject?: string | { readonly room: string };
    /**
     * Each named payload field must equal its value. In `branch`, `tag`, `baseRef` and `headRef`, `*` stands for any
     * text: `{ branch: "release/*" }`.
     */
    readonly match?: Partial<EventPayloads[E]>;
  };
  /**
   * What runs: a shell command line (the event is in `$KITSHN_EVENT_JSON`), a function of this recipe, or one op
   * `{ op, input }` that kitshn runs with no machine.
   */
  readonly run: string | Callback<E> | OpRun;
  /** The machines that may run a command or a function; an op takes none. */
  readonly runOn?: RunOn;
  /** At most `limit` (default 1) running deliveries per `key` value; a new one queues, cancels the old, or drops. */
  readonly concurrency?: {
    readonly mode: "queue" | "cancel-previous" | "drop";
    readonly limit?: number;
    readonly key?: PayloadField<E>;
    /**
     * At most this many runs of this subscription go on at once on one machine, whatever their `key`. The others wait,
     * or go to another machine of `runOn`. Without it, a machine starts up to two runs at once, of all subscriptions.
     */
    readonly perMachine?: number;
  };
  /** A new event replaces a waiting one of the same key, and runs after `period` of quiet. */
  readonly debounce?: { readonly key?: PayloadField<E>; readonly period: Duration };
  /** At most `limit` deliveries of the same key start per `period`; the rest drop. */
  readonly throttle?: { readonly key?: PayloadField<E>; readonly limit: number; readonly period: Duration };
  /** Not for a build of a commit: the same commit gives the same result. */
  readonly retry?: { readonly maxAttempts?: number };
  /**
   * When a machine drops its run: wait for it (default), let another machine take it, or fail. Not for a build of a
   * commit: there each machine gets one chance.
   */
  readonly onLost?: "wait-for-place" | "retry-elsewhere" | "fail";
  /**
   * When every machine of `runOn` is offline: `true` keeps one run for later, of the newest event, else the event is
   * skipped. A `site.submitted` or `site.uploaded` always waits, each one, unless this is `false`. A build of a
   * commit ends without a result instead, or goes to its `fallback`.
   */
  readonly catchUp?: boolean;
  /** Drop a delivery that no machine started in this time. */
  readonly startTimeout?: Duration;
  /** Stop a run of the command or function that takes longer: default 15 minutes, at most 6 hours. */
  readonly timeout?: Duration;
  /** A command of a machine event also runs while the machine is offline, and kitshn hears of it later. */
  readonly offline?: E extends LocalEventType ? boolean : never;
  /**
   * Cards whose keys the command or function gets as variables, or `true` for the keys of the app itself. A build of a
   * commit gets them only for a commit on the default branch, and a subscription to pull requests takes none.
   */
  readonly secrets?: true | readonly string[];
  /**
   * The files that go into the GitHub release of the tag after the build passed, in this order. Patterns relative to
   * the checkout, such as `["release/*.dmg", "release/latest-mac.yml"]`. One that finds nothing fails the run. It
   * only builds: it must not make the release, and it gets no GitHub token.
   */
  readonly files?: E extends "github.tagged" ? readonly string[] : never;
  /**
   * With `files`, when the tag has no release yet: `true` makes a pre-release, `false` a normal one once all files are
   * there, which becomes the latest release of the repo. Default: a pre-release if the tag has a `-`.
   */
  readonly prerelease?: E extends "github.tagged" ? boolean : never;
  /** When the subscriber hears of a delivery that ends; default `on-fail`. */
  readonly notify?: "on-fail" | "always" | "never";
  /**
   * For a build of a commit: the file in `.github/workflows` that GitHub Actions runs instead when no machine of
   * `runOn` is online, starts the run within five minutes or can run it, such as `"build.yml"`. It needs the trigger
   * `workflow_dispatch` with the inputs `sha` and `branch`, `tag` or `pr`.
   */
  readonly fallback?: E extends `github.${string}` ? string : never;
}

const SUBSCRIPTION = Symbol("kitshn.subscription");
/** A subscription made by `subscribe`. Name it in `subscriptions` of an app. */
export interface Subscription {
  readonly [SUBSCRIPTION]: object;
}

/**
 * Reacts to an event of a card or of every card of a Room. `kitshn deploy` keeps the subscriptions of a recipe in step,
 * as the Member who deploys, and each name is unique in the recipe.
 */
export const subscribe = <E extends EventType>(options: SubscriptionOptions<E>): Subscription => ({
  [SUBSCRIPTION]: { ...options },
});

/** The JSON of one subscription; a function becomes a `recipe` handler that names the subscription. */
function compileSubscription(path: string, name: string, each: Subscription): Record<string, unknown> {
  if (typeof each !== "object" || each === null || !(SUBSCRIPTION in each))
    return refuse(`${path} is not made with subscribe().`);
  const { run, where, debounce, throttle, startTimeout, timeout, ...rest } = each[
    SUBSCRIPTION
  ] as SubscriptionOptions<EventType>;
  const handler =
    typeof run === "string"
      ? { kind: "command", run }
      : typeof run === "function"
        ? { kind: "recipe", export: name }
        : typeof run === "object" && run !== null
          ? { kind: "op", op: run.op, input: run.input ?? {} }
          : refuse(`${path}.run is a command, a function or { op, input }.`);
  return {
    ...rest,
    where: { ...where },
    handler,
    ...(debounce === undefined
      ? {}
      : { debounce: { ...debounce, period: durationMs(debounce.period, `${path}.debounce.period`) } }),
    ...(throttle === undefined
      ? {}
      : { throttle: { ...throttle, period: durationMs(throttle.period, `${path}.throttle.period`) } }),
    ...(startTimeout === undefined ? {} : { startTimeout: durationMs(startTimeout, `${path}.startTimeout`) }),
    ...(timeout === undefined ? {} : { timeout: durationMs(timeout, `${path}.timeout`) }),
  };
}

/** The function of the subscription `name` among the apps, or null when its `run` is none. */
function callbackOf(specs: { readonly [key: string]: AppSpec }, name: string): Callback | null {
  const found = Object.values(specs).flatMap((spec) => {
    const subscriptions = spec[APP].options["subscriptions"] as Record<string, Subscription> | undefined;
    const each =
      subscriptions === undefined || !Object.hasOwn(subscriptions, name) ? undefined : subscriptions[name];
    return each === undefined ? [] : [(each[SUBSCRIPTION] as SubscriptionOptions<EventType>).run];
  });
  if (found.length > 1) refuse(`${found.length} apps name the subscription ${name}; each name is unique.`);
  const [run] = found;
  return typeof run === "function" ? (run as Callback) : null;
}

// ── Placement: suggest ───────────────────────────────────────────────────────

/** Who a suggested Wire is for. */
export type Who =
  | "everyone"
  | MemberName
  | { readonly email: string }
  | { readonly machine: string }
  | { readonly repo: string };

export interface SuggestedWire {
  readonly who: Who;
  readonly level: "view" | "use" | "control";
  /** Only these ops: an op name, `<plugin>.*` or `*`. */
  readonly ops?: readonly string[];
  readonly needsPasskey?: boolean;
  /** Ask this Member first. */
  readonly asks?: MemberName;
  /** Such as `15m`, `1h`, `24h` or `7d`. */
  readonly expiresIn?: string;
}

/**
 * Where the first deploy puts a new card and who reaches it. The Owner approves, changes or drops each part in the
 * Ask of the first deploy; after that the map owns placement and access.
 */
export interface Suggest {
  /**
   * The name of a Room. An approval makes none: if it does not exist, the app goes to Deployments, and the page and the
   * answer say so. Make the Room, then move the app.
   */
  readonly room?: RoomName;
  readonly wires?: readonly SuggestedWire[];
}

// ── Apps ─────────────────────────────────────────────────────────────────────

const APP = Symbol("kitshn.app");
/** One app of a recipe, made by a constructor. Pass it to `defineApp`, or to `needs` of another app. */
export interface AppSpec {
  readonly [APP]: { readonly field: RecipeField; readonly options: Readonly<Record<string, unknown>> };
}

/** A label such as `brew` becomes `brew.<zone>`; a name with a dot stays as it is. */
export type Hostname = string;

interface Previews {
  /** A label or a hostname with `{pr}`; default `<repo slug>[-<key>]-pr-{pr}.<zone>`. */
  readonly hostname?: string;
  readonly suggest?: Suggest;
  /** Swap a store card for another one in previews, or `null` to leave it out. */
  readonly stores?: { readonly [storeId: string]: string | null };
}

/** A memory size as Docker takes it: a whole number and `k`, `m` or `g`, from `16m` to `512g`. */
export type MemorySize = `${number}${"k" | "m" | "g"}`;

/**
 * K-906: one limit for all the previews of a Compose app together. Production is never limited. Set `cpus`, `memory`,
 * or both. On a machine with no writable cgroup v2, each preview gets an even share instead, and the deploy says so.
 */
export interface PreviewLimits {
  /** CPUs for all previews together, such as `1.5`; more than 0, at most 64. */
  readonly cpus?: number;
  readonly memory?: MemorySize;
}
interface ComposePreviews extends Previews {
  readonly limits?: PreviewLimits;
}

/** The gateway owner chooses listeners, certificates and upstream addresses. */
export interface Gateway {
  readonly gatewayId: string;
  /** Only anonymous LAN routes can outlive the control connection. Revocation can be delayed until reconnect. */
  readonly serveOffline?: boolean;
  /** An empty list removes this Card's routes. */
  readonly routes: readonly (
    | {
        readonly kind: "http";
        readonly hostname: string;
        readonly protocols: readonly ("http" | "https")[];
        readonly pathPrefix?: string;
        readonly stripPrefix?: boolean;
        readonly streaming?: boolean;
      }
    | { readonly kind: "tcp"; readonly port: number }
  )[];
}
/** A machine app that serves only on the LAN. */
interface Routed {
  /**
   * `"lan"`: kitshn makes no Cloudflare DNS record, Tunnel route or Access application for the card, so a full hostname
   * outside the zones of this kitshn works. The first deploy asks for it; a later deploy refuses a card it cannot verify
   * on the LAN. A LAN app has no previews.
   */
  readonly ingress?: "lan";
  /** A gateway serves only LAN workloads, so it implies `ingress: "lan"`. */
  readonly gateway?: Gateway;
}
interface AppCommon {
  /** The card id. Leave it out: kitshn then finds or creates the card of this repo and key. */
  readonly card?: string;
  /** The branch of `push` deploys; default the default branch of the repo. */
  readonly branch?: string;
  /** Apps of this recipe that deploy first (K-820). */
  readonly needs?: readonly AppSpec[];
  /** Made with `subscribe`, by a name that is unique in the recipe. */
  readonly subscriptions?: { readonly [name: string]: Subscription };
}
/** One thing that a view may do. */
export interface ViewNeed {
  /** A level (`"view"`, `"use"`, `"control"`), an operation (`"compose.restart"`), a name of the page (`"screen.open"`), or a list of names. */
  readonly may: string | readonly string[];
  /** The Room or card, by name, or `room:<id>` and `card:<id>`. Leave it out for `screen.*`. */
  readonly on?: string;
  /** `false`: kitshn does not ask the person before each change. A read never asks. */
  readonly asks?: false;
}
/** The page of an app as a view of kitshn, which everybody can put beside Map and List. */
export interface View {
  /** The name in the switch, with up to 40 characters. */
  readonly name: string;
  /**
   * What it may do. Each becomes a share with the view, and a person says yes to all of them once. Through the view nobody
   * does more than they may do anyway.
   */
  readonly needs: readonly ViewNeed[];
  /** Its page at the address of the card; default `/`. */
  readonly path?: string;
  /** The websites that the page may load from and send to; default none. */
  readonly loads?: readonly string[];
}
interface Viewed {
  /** `false`: the page is no view any more, and its shares go. */
  readonly view?: View | false;
}
interface WithEnv {
  readonly env?: Env;
  /** Every key of these store cards, besides `env`. */
  readonly stores?: readonly string[];
}
/** A `compose` or `cfApp` app that takes the keys of its own card, and of vault cards, at deploy time. */
interface CardSecrets {
  /**
   * `true`: every key (secret or value) of the app's own card. A list: the keys of these vault cards (at most 10, the
   * later wins a key), then the app's own card. The deploy reads them under its own Wires (`secrets.read.*`). A preview
   * gets only the keys that allow previews, or their preview values. `KITSHN_<KEY>` params, `stores` and `env` win a key.
   */
  readonly secrets?: boolean | readonly string[];
}
interface Placed {
  readonly suggest?: Suggest;
  /** `true`: pull request previews at the default address. */
  readonly previews?: true | Previews;
}

const app = (field: RecipeField, options: object): AppSpec => ({ [APP]: { field, options: { ...options } } });

/** A Docker Compose app on a machine of the set Deploy machines that `runsOn` names. */
export const compose = (
  options: AppCommon &
    Routed &
    WithEnv &
    CardSecrets &
    Viewed &
    Omit<Placed, "previews"> & {
      /** `true`: pull request previews at the default address. */
      readonly previews?: true | ComposePreviews;
      /** Default `compose.yaml`, else `compose.yml`. */
      readonly file?: string;
      /** Default `<repo slug>`, or `<repo slug>-<key>` for an app other than `app`. */
      readonly hostname?: Hostname | readonly Hostname[];
      /** The port that the app listens on; without it, the socket `$KITSHN_DEFAULT_SOCKET`. */
      readonly port?: number;
      readonly build?: boolean;
      /** Default: any machine of Deploy machines. */
      readonly runsOn?: RunOn;
      /**
       * `"recreate"` (default) runs `docker compose up` in place. `"blue-green"` starts the new release next to the old
       * one, waits for `healthcheck`, then switches traffic with no downtime; with `port`, listen on `${KITSHN_PORT}`.
       */
      readonly strategy?: DeployStrategy;
      /** Blue-green only. `path`: an HTTP path that answers 200 to 399; without it, kitshn waits for a connection. */
      readonly healthcheck?: Healthcheck;
      /** A dump command that runs in `service` before each backup; kitshn backs up every named volume. */
      readonly backup?: { readonly service: ComposeService; readonly dump: readonly string[] };
      readonly actions?: { readonly [name: string]: Action };
      /**
       * The proxy cards (at most 10) that the app calls on its proxy bridge (`KITSHN_MESH_URL` / `$KITSHN_MESH_SOCKET`).
       * Accepts either an array of proxy card ids or an `{ alias: cardId }` map (exposing `KITSHN_MESH_PROXY_<ALIAS>`).
       * Each deploy links the card to them, and the deployer must call each one itself (`use` with `proxy.call`).
       * A preview reaches none. Dropping a proxy unlinks it.
       */
      readonly proxies?: readonly string[] | Readonly<Record<string, string>>;
      /** Exact Compose host-access risk strings (`K-818`) that this app requests owner approval for. */
      readonly hostAccess?: readonly string[];
    } = {},
): AppSpec => app("compose", options);

interface CfAssets {
  readonly folder: string;
  readonly runWorkerFirst?: boolean | readonly string[];
}
interface CfCommon extends AppCommon, Placed, Viewed {
  /** Omitted: no address (a cron Worker). `true`: `<repo slug>[-<key>]`. */
  readonly hostname?: true | Hostname | readonly Hostname[];
  readonly build?: string;
}
/** A Worker on the Cloudflare edge, with optional static assets. */
export interface CfWorker extends CfCommon, WithEnv, CardSecrets {
  readonly main: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags?: readonly string[];
  readonly assets?: string | CfAssets;
  readonly kv?: readonly string[];
  readonly durableObjects?: { readonly [binding: string]: string };
  readonly crons?: readonly string[];
}
/** Custom Worker JS; a site of static files alone is `site`. */
export const cfApp = (options: CfWorker): AppSpec => app("cf-app", options);

// ── Active Sites ─────────────────────────────────────────────────────────────

/** A level on the site. `author` matches only the signed-in person who made the row or the file. */
export type RowRule = "view" | "use" | "control" | "author" | "author | control" | "none";
/** Calls per visitor in a window, or `false` for no limit. */
export type RateLimit = false | { readonly max: number; readonly windowSec: number };
/** A secret of a card. kitshn reads its value when it needs it, so the recipe never holds it. */
export interface SecretRef {
  readonly storeId: string;
  readonly key: string;
}

type DirectHook = NonNullable<SiteConfig["hooks"]>[string];
type SiblingHookTarget = Omit<Extract<DirectHook["target"], { kind: "card" }>, "kind" | "cardId"> & {
  readonly kind: "app";
  readonly app: AppSpec;
};
export type SiteHook = Omit<DirectHook, "target"> & {
  readonly target: DirectHook["target"] | SiblingHookTarget;
};
export type ActiveSite = Omit<SiteConfig, "hooks"> & {
  readonly hooks?: Readonly<Record<string, SiteHook>>;
};

/**
 * Every file under `output`, except dot files, to a `site` card. Any Active Site field turns on its runtime at
 * `/_kitshn/*`; `kitshn deploy` binds them all to the release, so a field that the recipe drops goes off.
 * Without `card`, kitshn finds or makes the card of this repo and key: on `place-edge`, or with `runsOn` on a machine.
 */
export const site = (
  options: AppCommon &
    Routed &
    Placed &
    Viewed &
    ActiveSite & {
      readonly output: string;
      /** A shell command that writes `output` before the deploy publishes it, such as `npm ci && npm run build`. */
      readonly build?: string;
      /** Omitted: no address of its own. `true`: `<repo slug>[-<key>]`. */
      readonly hostname?: true | Hostname | readonly Hostname[];
      /** The machines that may serve it (as for `compose`); without it, it runs on `place-edge`. */
      readonly runsOn?: RunOn;
      /** Serve index.html or a specified HTML file for document navigations that miss every file. */
      readonly spa?: boolean | { readonly fallback: string };
      /** A site on a machine: list a folder with no `index.html`. */
      readonly autoindex?: boolean;
      /** A site on a machine: headers of every answer (never `Set-Cookie` or transport headers). */
      readonly headers?: { readonly [name: string]: string };
    },
): AppSpec => app("site", options);
/** A page of one file, on a `site` card that exists. */
export const file = (options: AppCommon & { readonly path: string }): AppSpec => app("file", options);
/** A game port: DNS records, doors and a relay. */
export const ports = (
  options: AppCommon & {
    readonly hostname: Hostname;
    readonly port: number;
    readonly protocol: "tcp" | "udp";
    readonly srv?: string;
    /** One world folder, with the commands around its backup. */
    readonly backup?: {
      readonly paths: readonly [string];
      readonly dump?: readonly string[];
      readonly quiesce?: readonly string[];
      readonly resume?: readonly string[];
      readonly stop?: readonly string[];
      readonly start?: readonly string[];
    };
  },
): AppSpec => app("ports", options);

/**
 * The Actions of a card that already runs on a machine: the machine itself, or a card placed on one. `card` defaults to
 * the app key. `kitshn deploy` sends them with `actions.configure`, so an Action that the recipe drops goes.
 */
/**
 * One process that the daemon of a machine keeps running (`kitshn apply` on this machine, `kitshn deploy` on its card):
 * `command` is its argv; `restart` is `on-failure` by default; `port` and `hostname` when it serves HTTP.
 */
export const service = (
  options: AppCommon &
    Routed &
    Viewed &
    WithEnv & {
      readonly command: readonly [string, ...string[]];
      /** Deploy committed files from the recipe directory over a direct Session. */
      readonly source?: boolean;
      readonly runsOn?: RunOn;
      readonly actions?: { readonly [name: string]: Action };
      readonly cwd?: string;
      readonly restart?: "always" | "on-failure" | "never";
      readonly port?: number;
      readonly hostname?: Hostname | readonly Hostname[];
    },
): AppSpec => app("service", options);

export const cardActions = (
  options: AppCommon & { readonly actions: { readonly [name: string]: Action } },
): AppSpec => app("card-actions", options);

/** A custom plugin: kitshn passes `config` to `<kind>.deploy`. The app options go in `options`. */
export const plugin = <const K extends string>(
  kind: K,
  config: K extends keyof PluginConfigs ? PluginConfigs[K] : unknown,
  options: AppCommon &
    WithEnv & {
      readonly backup?: {
        readonly paths: readonly string[];
        readonly dump?: readonly string[];
        readonly quiesce?: readonly string[];
        readonly resume?: readonly string[];
        readonly stop?: readonly string[];
        readonly start?: readonly string[];
      };
    } = {},
): AppSpec => app("plugin", { ...options, kind, config });

// ── Recipes ──────────────────────────────────────────────────────────────────

const RECIPE = Symbol.for("kitshn.recipe");
const CALLBACK = Symbol.for("kitshn.recipe.callback");
/** The default export of `kitshn.recipe.ts`. */
export interface Recipe {
  readonly [RECIPE]: (inputs: Inputs, files: { readonly exists: (path: string) => boolean }) => unknown;
  /** The function of the subscription `name`, for the machine that runs it; null when its `run` is none. */
  readonly [CALLBACK]: (inputs: Inputs, name: string) => Callback | null;
}

/** The recipe of a repo with one app (key `app`). */
export const defineApp = (spec: AppSpec | ((inputs: Inputs) => AppSpec)): Recipe => {
  const one = (inputs: Inputs) => ({ app: typeof spec === "function" ? spec(inputs) : spec });
  return {
    [RECIPE]: (inputs, files) => compileApps(one(inputs), inputs, files, true),
    [CALLBACK]: (inputs, name) => callbackOf(one(inputs), name),
  };
};

/** The named apps of a repo. Each key starts with a lowercase letter and may contain digits and internal hyphens. */
export const defineApps = <const K extends string>(
  specs: { readonly [P in K]: AppSpec } | ((inputs: Inputs) => { readonly [P in K]: AppSpec }),
): Recipe => {
  const all = (inputs: Inputs) => (typeof specs === "function" ? specs(inputs) : specs);
  return {
    [RECIPE]: (inputs, files) => compileApps(all(inputs), inputs, files, false),
    [CALLBACK]: (inputs, name) => callbackOf(all(inputs), name),
  };
};

class RecipeFailure extends Error {
  override readonly name = "RecipeError";
}
const refuse = (text: string): never => {
  throw new RecipeFailure(text);
};

function compileApps(
  specs: { readonly [key: string]: AppSpec },
  inputs: Inputs,
  files: { readonly exists: (path: string) => boolean },
  single: boolean,
): Record<string, unknown> {
  if (typeof specs !== "object" || specs === null) return refuse("The recipe returned no apps.");
  const keys = new Map<AppSpec, string>();
  for (const [key, spec] of Object.entries(specs)) {
    if (typeof spec !== "object" || spec === null || !(APP in spec))
      refuse(`${key} is not an app: make it with compose, cfApp, site, file, ports, cardActions or plugin.`);
    if (keys.has(spec)) refuse(`${keys.get(spec)} and ${key} are the same app; make each app once.`);
    keys.set(spec, key);
  }
  const host = (label: unknown) => {
    if (typeof label !== "string") return refuse("A hostname must be a string.");
    return (label.includes(".") ? label : `${label}.${inputs.zone}`).toLowerCase();
  };
  const hosts = (value: unknown) => (Array.isArray(value) ? value.map(host) : host(value));
  const compiled: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(specs)) {
    const { field, options } = spec[APP];
    const label = key === "app" ? inputs.repo.slug : `${inputs.repo.slug}-${key}`;
    const {
      card,
      branch,
      needs,
      subscriptions,
      env,
      stores,
      secrets,
      suggest,
      previews,
      backup,
      actions,
      gateway,
      view,
      ...config
    } = options as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const dependencies = new Set<string>();
    switch (field) {
      case "compose": {
        const fileName =
          config["file"] ??
          (files.exists("compose.yaml")
            ? "compose.yaml"
            : files.exists("compose.yml")
              ? "compose.yml"
              : undefined);
        if (fileName === undefined) refuse(`${key}: the repo has no compose.yaml or compose.yml; set file.`);
        out["compose"] = {
          ...config,
          file: fileName,
          hostname: hosts(config["hostname"] ?? label),
        };
        if (backup !== undefined) out["backup"] = { paths: [], ...(backup as object) };
        break;
      }
      case "cf-app": {
        const { hostname, assets, ...rest } = config;
        out["cf-app"] = {
          ...rest,
          ...(assets === undefined
            ? {}
            : { assets: typeof assets === "string" ? { folder: assets } : assets }),
          ...(hostname === undefined ? {} : { hostname: hostname === true ? hosts(label) : hosts(hostname) }),
        };
        break;
      }
      case "service":
        out["service"] = {
          ...config,
          ...(config["hostname"] === undefined
            ? {}
            : {
                hostname: hosts(config["hostname"]),
              }),
        };
        break;
      case "ports":
        out["ports"] = { ...config, hostname: host(config["hostname"]) };
        break;
      case "site": {
        const active = Object.fromEntries(
          Object.entries(config).filter(
            ([name, each]) => each !== undefined && (ACTIVE_KEYS as readonly string[]).includes(name),
          ),
        );
        const hooks = active["hooks"] as ActiveSite["hooks"];
        if (hooks && typeof hooks === "object" && !Array.isArray(hooks))
          active["hooks"] = Object.fromEntries(
            Object.entries(hooks).map(([name, hook]) => {
              const target = hook?.target;
              if (target?.kind !== "app") return [name, hook];
              const sibling =
                keys.get(target.app) ??
                refuse(`${key}.hooks.${name} must reference an app from this recipe.`);
              if (sibling === key) refuse(`${key}.hooks.${name} cannot target its own Site.`);
              dependencies.add(sibling);
              return [name, { ...hook, target: { ...target, app: sibling } }];
            }),
          );
        const rest = Object.fromEntries(
          Object.entries(config).filter(([name]) => !(ACTIVE_KEYS as readonly string[]).includes(name)),
        );
        const { hostname, ...site } = rest;
        out["site"] = {
          ...site,
          ...(hostname === undefined ? {} : { hostname: hostname === true ? hosts(label) : hosts(hostname) }),
          ...(Object.keys(active).length === 0 ? {} : { active }),
        };
        break;
      }
      case "plugin": {
        const { kind, config: pluginConfig } = config;
        out["plugin"] = { kind, config: pluginConfig ?? null };
        break;
      }
      default:
        out[field] = config;
    }
    // Also where an app takes none, so that the check says so instead of nobody.
    if (backup !== undefined) out["backup"] ??= backup;
    if (gateway !== undefined) {
      out["gateway"] = gateway;
      // A gateway serves only LAN workloads, so the first deploy already asks for a LAN card.
      if (field === "compose" || field === "site" || field === "service")
        (out[field] as Record<string, unknown>)["ingress"] = "lan";
    }
    if (card !== undefined) out["card"] = card;
    if (branch !== undefined) out["branch"] = branch;
    if (needs !== undefined) {
      if (!Array.isArray(needs)) refuse(`${key}.needs is a list of apps.`);
      if (single && (needs as unknown[]).length > 0)
        refuse("defineApp has one app, so needs names no other app.");
      for (const other of needs as AppSpec[])
        dependencies.add(keys.get(other) ?? refuse(`${key}.needs names an app that is not in this recipe.`));
    }
    if (dependencies.size || needs !== undefined) out["needs"] = { apps: [...dependencies] };
    if (env !== undefined) {
      out["env"] = Object.fromEntries(
        Object.entries(env as Env).map(([name, each]) => [
          name,
          typeof each === "string"
            ? { kind: "literal", value: each }
            : typeof each === "object" && each !== null && ENV in each
              ? each[ENV]
              : refuse(`${key}.env.${name} is no string, secret.* or value.*.`),
        ]),
      );
    }
    if (stores !== undefined) out["stores"] = stores;
    if (secrets !== undefined && secrets !== false) out["secrets"] = secrets;
    if (view !== undefined) out["view"] = view;
    if (suggest !== undefined) out["suggest"] = compileSuggest(suggest as Suggest);
    if (previews !== undefined) {
      const options: ComposePreviews = previews === true ? {} : (previews as ComposePreviews);
      out["previews"] = {
        hostname: host(options.hostname ?? `${label}-pr-{pr}`),
        ...(options.suggest === undefined ? {} : { suggest: compileSuggest(options.suggest) }),
        ...(options.stores === undefined ? {} : { stores: options.stores }),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
      };
    }
    if (actions !== undefined)
      out["actions"] = Object.fromEntries(
        Object.entries(actions as Record<string, Action>).map(([name, each]) => [
          name,
          typeof each === "object" && each !== null && ACTION in each
            ? each[ACTION]
            : refuse(`${key}.actions.${name} is not made with action().`),
        ]),
      );
    if (subscriptions !== undefined)
      out["subscriptions"] = Object.fromEntries(
        Object.entries(subscriptions as Record<string, Subscription>).map(([name, each]) => [
          name,
          compileSubscription(`${key}.subscriptions.${name}`, name, each),
        ]),
      );
    compiled[key] = out;
  }
  return compiled;
}

function compileSuggest(suggest: Suggest): unknown {
  const who = (each: Who) =>
    each === "everyone"
      ? { kind: "everyone" }
      : typeof each === "string"
        ? { kind: "member", name: each }
        : "email" in each
          ? { kind: "email", email: each.email }
          : "repo" in each
            ? { kind: "repo", repo: each.repo }
            : { kind: "machine", name: each.machine };
  return {
    ...(suggest.room === undefined ? {} : { room: suggest.room }),
    ...(suggest.wires === undefined
      ? {}
      : { wires: suggest.wires.map((wire) => ({ ...wire, who: who(wire.who) })) }),
  };
}
