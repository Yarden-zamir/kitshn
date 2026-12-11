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
/** A Room name of this kitshn; any other name asks the Owner to create that Room. */
export type RoomName = Fact<"rooms", never> | (string & {});
/** A named Member of this kitshn; an unknown name is skipped on the first deploy. */
export type MemberName = Fact<"members", never> | (string & {});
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
  /** A store card that gives the key, instead of the stores that the map binds to the app. */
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
const valueEntry = (type: string, options: object, extra: Record<string, unknown> = {}) => {
  const { default: fallback, preview, ...rest } = options as { default?: unknown; preview?: unknown };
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

/** What every Action takes, whatever it runs. */
interface ActionCommon {
  readonly title: string;
  readonly level: "use" | "control";
  /** No button on the card; callers still run it by name, and its schedule and Jobs still show. */
  readonly hidden?: boolean;
  /** A 5-field cron in UTC, such as `0 3 * * *`. A scheduled Action takes no params. */
  readonly schedule?: string;
  /** When a run pushes its caller (a scheduled run: the deployer). Default `never`; a failed Job always shows in the bell. */
  readonly notify?: "on-fail" | "always" | "never";
  /** While its last scheduled or triggered run still runs: `forbid` (the default) skips, `replace` stops that run. */
  readonly concurrency?: "forbid" | "replace";
}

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
  /** POST only, at most 64 KiB. */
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

/**
 * The payload of each built-in event: thin ids and metadata, never a secret. A copy of `BUILT_IN_EVENTS` of
 * `@kitshn/core`, because this module imports nothing; `subscribe.test.ts` proves that the two stay equal.
 */
export interface EventPayloads {
  readonly "place.login": { readonly placeId: string; readonly bootId: string };
  readonly "place.wake": { readonly placeId: string; readonly sleptMs: number };
  readonly "place.boot": { readonly placeId: string; readonly bootId: string };
  readonly "job.ended": {
    readonly jobId: string;
    readonly kind: string;
    readonly state: string;
    readonly exitCode: number | null;
    readonly placeId: string | null;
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
    /** The head branch lives in another repo. */
    readonly fork: boolean;
    readonly author: string;
    /** The author passes the trust rules of the repo card. */
    readonly trusted: boolean;
  };
  readonly "github.tagged": {
    readonly repo: string;
    readonly repoId: string;
    readonly tag: string;
    readonly sha: string;
  };
  readonly "site.submitted": { readonly collection: string; readonly rowId: string };
  /** The app of a Compose card sent a named signal on its own mesh socket (`POST /_kitshn/event`). */
  readonly "app.event": {
    /** The card whose app sent it, stamped by kitshn: an app never names another card. */
    readonly cardId: string;
    readonly name: string;
    readonly data?: JsonObject;
  };
  readonly "action.failed": {
    readonly action: string;
    readonly kind: "command" | "http";
    readonly consecutiveFailures: number;
    /** The `http` Action got 401 or 403. */
    readonly authError: boolean;
    /** Why the last run failed, without any secret of the card; null when none. */
    readonly error: string | null;
  };
  readonly "action.recovered": { readonly action: string; readonly kind: "command" | "http" };
  /** A key with an `expiresAt` entered its warning time, or has 24 hours left. */
  readonly "value.expiring": {
    readonly cardId: string;
    readonly key: string;
    readonly expiresAt: number;
    readonly daysLeft: number;
  };
  /** A key reached its `expiresAt`. */
  readonly "value.expired": { readonly cardId: string; readonly key: string; readonly expiresAt: number };
}
export type EventType = keyof EventPayloads;
/** The events that a machine fires on its own, also while it is offline: only they take `offline`. */
export type LocalEventType = "place.login" | "place.wake" | "place.boot";
/** A top-level payload field of an event, which `match` and a `key` name. */
export type PayloadField<E extends EventType> = keyof EventPayloads[E] & string;

/** One event as a handler gets it, in the shape of a CloudEvent. */
export interface EventEnvelope<E extends EventType = EventType> {
  readonly id: string;
  /** `kitshn`, or `place:<placeId>` for an event of a machine. */
  readonly source: string;
  readonly type: E;
  readonly v: number;
  /** The card that the event is about. */
  readonly subject: string;
  readonly time: number;
  readonly seq: number;
  readonly causationId: string | null;
  readonly depth: number;
  readonly data: EventPayloads[E];
}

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

/** What a callback reports at its end. `retry` spends an attempt; `snooze` waits without one; `term` dead-letters. */
export type Outcome =
  | { readonly _tag: "ack" }
  | { readonly _tag: "retry"; readonly delay?: number }
  | { readonly _tag: "snooze"; readonly delay: number }
  | { readonly _tag: "term"; readonly reason: string };
/** Done. A callback that returns nothing acks too. */
export const ack = (): Outcome => ({ _tag: "ack" });
/** Run again later, which spends an attempt: after `delay`, else after the backoff of kitshn. */
export const retry = (delay?: Duration): Outcome =>
  delay === undefined ? { _tag: "retry" } : { _tag: "retry", delay: durationMs(delay, "retry") };
/** Run again after `delay` (at least 10 s) without spending an attempt. */
export const snooze = (delay: Duration): Outcome => ({ _tag: "snooze", delay: durationMs(delay, "snooze") });
/** Give up now: the delivery is dead and says `reason`. */
export const term = (reason: string): Outcome => ({ _tag: "term", reason });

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
/** A callback of a recipe, which a machine of `runOn` runs from a checkout of the repo. */
export type Callback<E extends EventType = EventType> = (
  event: EventEnvelope<E>,
  context: HandlerContext,
) => Promise<Outcome | void> | Outcome | void;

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
    /** Each named payload field must equal its value. */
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
  };
  /** A new event replaces a waiting one of the same key, and runs after `period` of quiet. */
  readonly debounce?: { readonly key?: PayloadField<E>; readonly period: Duration };
  /** At most `limit` deliveries of the same key start per `period`; the rest drop. */
  readonly throttle?: { readonly key?: PayloadField<E>; readonly limit: number; readonly period: Duration };
  readonly retry?: { readonly maxAttempts?: number };
  /** When a machine drops its run: wait for it (default), let another machine take it, or fail. */
  readonly onLost?: "wait-for-place" | "retry-elsewhere" | "fail";
  /** When every machine of `runOn` is offline: `true` keeps one run for later, else the event is skipped. */
  readonly catchUp?: boolean;
  /** Drop a delivery that no machine started in this time. */
  readonly startTimeout?: Duration;
  /** Kill a run of the command or function that takes longer, and retry it: default 15 minutes, at most 1 hour. */
  readonly timeout?: Duration;
  /** A command of a machine event also runs while the machine is offline, and kitshn hears of it later. */
  readonly offline?: E extends LocalEventType ? boolean : never;
  /** Vault cards whose keys the command or function gets as variables. */
  readonly secrets?: readonly string[];
  /** When the subscriber hears of a delivery that ends; default `on-fail`. */
  readonly notify?: "on-fail" | "always" | "never";
  /**
   * For `github.pr_synced`: skip a pull request whose author the repo card does not trust (default `true`). Only an op
   * may say `false`: the code of an untrusted pull request never runs on a machine.
   */
  readonly trustedAuthorsOnly?: E extends "github.pr_synced" ? boolean : never;
  /**
   * One op that kitshn runs instead, with no machine: `all-offline` when every machine of `runOn` is offline,
   * `untrusted-fork` for a pull request whose author the repo card does not trust. Such as
   * `{ when: "all-offline", op: "github.dispatch", input: { cardId: "repo-1", workflow: "ci.yml", ref: "main" } }`.
   */
  readonly fallback?: OpRun & {
    readonly when: E extends "github.pr_synced" ? "all-offline" | "untrusted-fork" : "all-offline";
  };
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
  const { run, where, debounce, throttle, startTimeout, timeout, fallback, ...rest } = each[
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
    ...(fallback === undefined
      ? {}
      : { fallback: { when: fallback.when, op: fallback.op, input: fallback.input ?? {} } }),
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
  /** A Room that does not exist yet becomes the Owner's default choice to create. */
  readonly room?: RoomName;
  readonly wires?: readonly SuggestedWire[];
}

// ── Apps ─────────────────────────────────────────────────────────────────────

const APP = Symbol("kitshn.app");
/** One app of a recipe, made by a constructor. Pass it to `defineApp`, or to `needs` of another app. */
export interface AppSpec {
  readonly [APP]: { readonly field: string; readonly options: Readonly<Record<string, unknown>> };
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
 * K-906: one cap for all the previews of a Compose app together. Production is never limited. Set `cpus`, `memory`,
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

const app = (field: string, options: object): AppSpec => ({ [APP]: { field, options: { ...options } } });

/**
 * Where a new card runs: a Member by name or id (a machine, or a set such as `"Docker"` or `"place:arch-arm64"`), an
 * ordered priority list (the first with an online machine wins), or the machines in every Member of `allOf`. kitshn
 * picks only machines of the set Deploy machines (K-610).
 */
export type RunOn = string | readonly string[] | { readonly allOf: readonly string[] };

/** A Docker Compose app on a machine of the set Deploy machines that `runsOn` names. */
export const compose = (
  options: AppCommon &
    WithEnv &
    CardSecrets &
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
      readonly strategy?: "recreate" | "blue-green";
      /** Blue-green only. `path`: an HTTP path that answers 200 to 399; without it, kitshn waits for a connection. */
      readonly healthcheck?: {
        readonly path?: string;
        readonly timeoutMs?: number;
        readonly intervalMs?: number;
      };
      /** A dump command that runs in `service` before each backup; kitshn backs up every named volume. */
      readonly backup?: { readonly service: ComposeService; readonly dump: readonly string[] };
      readonly actions?: { readonly [name: string]: Action };
      /**
       * The proxy cards (at most 10, by card id) that the app calls on its own mesh socket `$KITSHN_MESH_SOCKET`, as
       * `http://unix/<proxy slug or card id>/...`. Each deploy links the card to them, and the deployer must call each
       * one itself (`use` with `proxy.call`). A preview reaches none. Dropping a proxy from the list unlinks it.
       */
      readonly proxies?: readonly string[];
    } = {},
): AppSpec => app("compose", options);

interface CfAssets {
  readonly folder: string;
  readonly runWorkerFirst?: boolean | readonly string[];
}
interface CfCommon extends AppCommon, Placed {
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

/** An outgoing hook at `/_kitshn/hook/<name>`. */
export interface SiteHook {
  /** `card`: a path on a kitshn card, called with its own Access token. `external`: an https URL kept in a store. */
  readonly target:
    | {
        readonly kind: "card";
        readonly cardId: string;
        readonly path: string;
        readonly method?: "POST" | "PUT" | "PATCH";
      }
    | { readonly kind: "external"; readonly urlStore: SecretRef; readonly method?: "POST" | "PUT" | "PATCH" };
  /** `kitshn` (default) wraps the body with who sent it; `raw` sends the body as it came. */
  readonly envelope?: "kitshn" | "raw";
  /** `sync` (default) answers with the target's answer; `queue` stores the call and retries it, also offline. */
  readonly delivery?: "sync" | "queue";
  readonly maxAttempts?: number;
  readonly rateLimit?: RateLimit;
  readonly maxBodyBytes?: number;
  readonly turnstile?: false | { readonly secretStore: SecretRef };
  /** Default `use`. */
  readonly level?: "use" | "control";
}

/** The Active Site features of a `site` app. `kitshn deploy` sends them with `site.configure` after the files. */
export interface ActiveSite {
  /** One shared JSON document at `/_kitshn/state`. */
  readonly state?: boolean;
  /** Shared keys at `/_kitshn/kv/<key>` and per-person keys at `/_kitshn/kv/me/<key>`. */
  readonly kv?: boolean;
  /** The WebSocket at `/_kitshn/live`: changes, presence and hook deliveries. */
  readonly live?: boolean;
  /** Row collections at `/_kitshn/data/<name>`. Default rules: read view, create use, update and delete author | control. */
  readonly collections?: {
    readonly [name: string]: {
      readonly rules?: {
        readonly read?: RowRule;
        readonly create?: "view" | "use" | "control" | "none";
        readonly update?: RowRule;
        readonly delete?: RowRule;
      };
      /** JSON fields that get an index, for `where` filters and `data.<field>` sorts. */
      readonly indexes?: readonly string[];
    };
  };
  /** Named read-only SQL over the tables `rows`, `kv` and `uploads` at `/_kitshn/query/<name>`; `:me` is the caller. */
  readonly queries?: {
    readonly [name: string]: {
      readonly level?: "view" | "use" | "control";
      readonly sql: string;
      readonly params?: readonly string[];
    };
  };
  /** Files at `/_kitshn/uploads`, served with a sandbox CSP. */
  readonly uploads?: {
    readonly enabled: boolean;
    readonly maxBytes?: number;
    readonly maxTotalBytes?: number;
    readonly read?: "view" | "use" | "control";
    readonly create?: "use" | "control";
    readonly delete?: "author" | "author | control" | "control";
  };
  readonly hooks?: { readonly [name: string]: SiteHook };
  /** Op buttons at `/_kitshn/op/<name>`: one op on one card, run under the caller's own Wires. */
  readonly ops?: {
    readonly [name: string]: {
      readonly cardId: string;
      readonly op: string;
      /** Input that the browser can never change. */
      readonly fixedInput?: { readonly [key: string]: unknown };
      /** The only input keys that the browser may send. */
      readonly allowInputKeys?: readonly string[];
      readonly level?: "use" | "control";
    };
  };
  /** Inbound webhooks at `/_kitshn/in/<name>`, which write a row or a shared KV key. */
  readonly inbound?: {
    readonly [name: string]: {
      /** `wire`: a signed-in kitshn caller with use. A store: a shared secret sent as a bearer token. */
      readonly auth: "wire" | { readonly secretStore: SecretRef };
      readonly target:
        | { readonly kind: "collection"; readonly collection: string }
        | { readonly kind: "kv"; readonly key: string; readonly mode?: "put" | "patch" };
      readonly maxBodyBytes?: number;
      readonly rateLimit?: RateLimit;
    };
  };
  /** Web Push to fixed Members at `/_kitshn/notify`. */
  readonly notify?: {
    readonly enabled: boolean;
    /** Member ids (not names): a notification reaches only them; a page never names a recipient. */
    readonly recipients: readonly string[];
    readonly level?: "use" | "control";
    readonly rateLimit?: RateLimit;
  };
  /** Scheduled calls of a hook of this site: a 5-field cron in UTC. */
  readonly crons?: {
    readonly [name: string]: { readonly schedule: string; readonly hook: string; readonly payload?: unknown };
  };
}
/** The keys of `ActiveSite`, so `site()` can split them from the app options. */
const ACTIVE_KEYS = [
  "state",
  "kv",
  "live",
  "collections",
  "queries",
  "uploads",
  "hooks",
  "ops",
  "inbound",
  "notify",
  "crons",
] as const satisfies readonly (keyof ActiveSite)[];

/**
 * Every file under `output`, except dot files, to a `site` card. Any Active Site field turns on its runtime at
 * `/_kitshn/*`; `kitshn deploy` sends them all with `site.configure`, so a field that the recipe drops goes off.
 * Without `card`, kitshn finds or makes the card of this repo and key: on `place-edge`, or with `runsOn` on a machine.
 */
export const site = (
  options: AppCommon &
    Placed &
    ActiveSite & {
      readonly output: string;
      /** A shell command that writes `output` before the deploy publishes it, such as `npm ci && npm run build`. */
      readonly build?: string;
      /** Omitted: no address of its own. `true`: `<repo slug>[-<key>]`. */
      readonly hostname?: true | Hostname | readonly Hostname[];
      /** The machines that may serve it (as for `compose`); without it, it runs on `place-edge`. */
      readonly runsOn?: RunOn;
      /** A site on a machine: answer `index.html` for a path with no file. */
      readonly spa?: boolean;
      /** A site on a machine: list a folder with no `index.html`. */
      readonly autoindex?: boolean;
      /** A site on a machine: headers of every answer (never `Set-Cookie` or transport headers). */
      readonly headers?: { readonly [name: string]: string };
    },
): AppSpec => app("site", options);
/** One file to a `file` card. */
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
    WithEnv & {
      readonly command: readonly [string, ...string[]];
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

/** The recipe of a repo with up to 10 apps, by key (a lowercase letter, then lowercase letters or digits). */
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
  const host = (label: string) => (label.includes(".") ? label : `${label}.${inputs.zone}`).toLowerCase();
  const hosts = (value: unknown) =>
    Array.isArray(value) ? value.map((each) => host(String(each))) : host(String(value));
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
      ...config
    } = options as Record<string, unknown>;
    const out: Record<string, unknown> = {};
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
                hostname: Array.isArray(config["hostname"])
                  ? (config["hostname"] as string[]).map(host)
                  : host(String(config["hostname"])),
              }),
        };
        break;
      case "ports":
        out["ports"] = { ...config, hostname: host(String(config["hostname"])) };
        if (backup !== undefined) out["backup"] = backup;
        break;
      case "site": {
        const active = Object.fromEntries(
          Object.entries(config).filter(
            ([name, each]) => each !== undefined && (ACTIVE_KEYS as readonly string[]).includes(name),
          ),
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
        if (backup !== undefined) out["backup"] = backup;
        break;
      }
      default:
        out[field] = config;
    }
    if (card !== undefined) out["card"] = card;
    if (branch !== undefined) out["branch"] = branch;
    if (needs !== undefined) {
      if (!Array.isArray(needs)) refuse(`${key}.needs is a list of apps.`);
      if (single && (needs as unknown[]).length > 0)
        refuse("defineApp has one app, so needs names no other app.");
      out["needs"] = {
        apps: (needs as AppSpec[]).map(
          (other) => keys.get(other) ?? refuse(`${key}.needs names an app that is not in this recipe.`),
        ),
      };
    }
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
