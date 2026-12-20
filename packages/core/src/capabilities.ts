// The CapabilitySpec registry: each built-in capability with the schema of its config and its rules (card.ts). The
// kernel checks a config against its schema in the transaction that writes it. A plugin that owns a capability can
// decode the config more strictly when it reads it.
import { AUTOMATIC_SITE_SCRIPT } from "./deploys.ts";
import { Schema } from "effect";
import { ActiveConfigSchema } from "./active-site.ts";
import { CapabilityConfig } from "./capability-config.ts";

export { CAPABILITY_CONFIG_MAX_CHARS, CapabilityConfig } from "./capability-config.ts";
import {
  ACCOUNT_SLOT_ID,
  BUILT_IN_CAPABILITIES,
  COMPOSE_HOST_ACCESS_MAX,
  PLACE_INGRESSES,
  PLACE_KINDS,
  PLACE_MESH_MODES,
  WORKLOAD_DRIVERS,
  externalPluginOf,
  isBuiltInCapability,
  type BuiltInCapability,
  type CapabilityKey,
  type JsonObject,
  ACTION_NAME,
  SECRET_KEY_PATTERN,
} from "./card.ts";
import { CAPABILITY_RULES, externalRules, type CapabilityRules } from "./capability-rules.ts";
import { KEY_DESCRIPTION_MAX, MAX_WARN_BEFORE_DAYS, rotateUrlProblem } from "./key-meta.ts";

/** A port that a LAN door opens on every address of the machine (section 2.6). */
const isLanPort = (port: unknown) =>
  typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535;

/** A Worker script name that Cloudflare accepts. It holds no `/`, `.`, `?` or `#`, so it cannot leave its API path. */
export const WORKER_SCRIPT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The script of the kitshn Worker itself (`SCRIPT` of the bootstrap): no card may name it. */
export const KITSHN_WORKER_SCRIPT = "kitshn";

/** Why `script` cannot be the Worker script of a card, or null. Who else claims it is the edge's check. */
export function workerScriptProblem(script: unknown): string | null {
  if (typeof script !== "string" || !WORKER_SCRIPT_PATTERN.test(script))
    return `The Worker script ${JSON.stringify(script)} is not a valid name: use 1 to 63 lowercase letters, digits and dashes.`;
  if (AUTOMATIC_SITE_SCRIPT.test(script)) return "This Worker name is reserved for automatic Site addresses.";
  if (script === KITSHN_WORKER_SCRIPT) return `The Worker script ${script} is the kitshn Worker itself.`;
  return null;
}

const isHostAccessList = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length <= COMPOSE_HOST_ACCESS_MAX &&
  value.every(
    (item) => typeof item === "string" && item.length >= 1 && item.length <= 512 && !/\p{Cc}/u.test(item),
  ) &&
  new Set(value).size === value.length;

const WorkloadConfig = CapabilityConfig.check(
  Schema.makeFilter(
    (config: Schema.JsonObject) =>
      typeof config["driver"] === "string" &&
      (WORKLOAD_DRIVERS as readonly string[]).includes(config["driver"]) &&
      (config["lanPort"] === undefined || isLanPort(config["lanPort"])) &&
      (config["hostAccess"] === undefined || isHostAccessList(config["hostAccess"])) &&
      (config["ingress"] === undefined ||
        (config["ingress"] === "lan" && config["driver"] !== "cf-worker")) &&
      (config["driver"] !== "cf-worker" ||
        config["script"] === undefined ||
        workerScriptProblem(config["script"]) === null),
    {
      expected: `a workload with a driver of ${WORKLOAD_DRIVERS.join(", ")}, a lanPort (if any) from 1 to 65535, a hostAccess list (if any) of up to ${COMPOSE_HOST_ACCESS_MAX} unique strings, an ingress (if any) of lan on a driver other than cf-worker, and a cf-worker script (if any) of 1 to 63 lowercase letters, digits and dashes that is not ${KITSHN_WORKER_SCRIPT}`,
    },
  ),
);

/**
 * The config of a place. `machine` (its keys and tunnel) belongs to the join flow, which decodes it more strictly; the
 * kernel only fixes what every reader of a place relies on: its kind, ingress and mesh mode.
 */
export const PlaceConfig = CapabilityConfig.check(
  Schema.makeFilter(
    (config: Schema.JsonObject) =>
      (config["kind"] === undefined || (PLACE_KINDS as readonly unknown[]).includes(config["kind"])) &&
      (config["ingress"] === undefined ||
        (PLACE_INGRESSES as readonly unknown[]).includes(config["ingress"])) &&
      (config["mesh"] === undefined || (PLACE_MESH_MODES as readonly unknown[]).includes(config["mesh"])),
    {
      expected: `a place with a kind of ${PLACE_KINDS.join(", ")}, an ingress of ${PLACE_INGRESSES.join(", ")} and a mesh mode of ${PLACE_MESH_MODES.join(", ")}`,
    },
  ),
);

/** Strict `https://<host>` origin (no path, query, hash, credentials or trailing slash) for guided remote logins. */
export function authOriginProblem(text: string): string | null {
  if (text.length < 1 || text.length > 256 || !URL.canParse(text)) return "an https origin URL";
  const url = new URL(text);
  if (url.protocol !== "https:") return "an https origin URL";
  if (url.username !== "" || url.password !== "") return "an origin with no credentials";
  if (url.origin !== text) return "a bare https origin with no path, query or trailing slash";
  return null;
}

export const AccountSlotSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(ACCOUNT_SLOT_ID)),
  provider: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  required: Schema.Boolean,
  staleAfterDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))),
});
export type AccountSlotConfig = typeof AccountSlotSchema.Type;

export const ACCOUNTS_MAX_SLOTS = 32;
export const ACCOUNTS_MAX_AUTH_ORIGINS = 16;

export const AccountsConfigSchema = Schema.Struct({
  slots: Schema.Array(AccountSlotSchema).check(
    Schema.isMaxLength(ACCOUNTS_MAX_SLOTS),
    Schema.makeFilter(
      (slots: readonly AccountSlotConfig[]) =>
        new Set(slots.map((slot) => slot.id)).size === slots.length || "account slot ids must be unique",
    ),
  ),
  loginOp: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/))),
  authOrigins: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.makeFilter((text: string) => authOriginProblem(text) ?? undefined, {
          expected: "an https origin such as https://claude.ai",
        }),
      ),
    ).check(Schema.isMaxLength(ACCOUNTS_MAX_AUTH_ORIGINS), Schema.isUnique()),
  ),
});
export type AccountsConfig = typeof AccountsConfigSchema.Type;

/** The name of an Action of the same card, as `ACTION_NAME` takes it. */
const ActionName = Schema.String.check(Schema.isPattern(ACTION_NAME));

/**
 * The metadata of one key (`KeyMeta` of key-meta.ts): its preview rule, what it is for, when it expires, where to
 * rotate it, and the Actions of the card that test and rotate it. A key of `{ allowInPreviews }` alone stays valid.
 */
export const KeyMetaSchema = Schema.Struct({
  allowInPreviews: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(KEY_DESCRIPTION_MAX))),
  expiresAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  warnBeforeDays: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_WARN_BEFORE_DAYS })),
  ),
  rotateUrl: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text: string) => rotateUrlProblem(text) ?? undefined, {
        expected: "an https URL with no credentials",
      }),
    ),
  ),
  rotateAction: Schema.optionalKey(ActionName),
  testAction: Schema.optionalKey(ActionName),
});
export type KeyMetaConfig = typeof KeyMetaSchema.Type;

/**
 * The preview policy of the values of a card. `allowInPreviews` defaults to true: the `github` actor gate already keeps
 * untrusted pull requests out, so a trusted preview gets every key unless the owner turns the card or a key off.
 */
export const ValuesMetaConfig = Schema.Struct({
  allowInPreviews: Schema.optionalKey(Schema.Boolean),
  /**
   * By key name, which `SECRET_KEY_PATTERN` checks, so no entry names a preview row (`preview:<KEY>`). A filter, not a
   * checked key schema: a `Record` drops a key that fails its key schema without a word.
   */
  keys: Schema.optionalKey(
    Schema.Record(Schema.String, KeyMetaSchema).check(
      Schema.makeFilter(
        (keys: Readonly<Record<string, unknown>>) => {
          const bad = Object.keys(keys).find((key) => !SECRET_KEY_PATTERN.test(key));
          return bad === undefined ? undefined : `${bad} is no key name`;
        },
        { expected: "key names of letters, digits and _" },
      ),
    ),
  ),
  /**
   * Opt-in: how long `kitshn vault` may keep the values of this card in the OS keychain of a machine, to read them while
   * kitshn is unreachable, such as `24h` (`<n>m`, `<n>h` or `<n>d`, at most 30 days). Missing: no cache. Online, a
   * read always goes to kitshn, so a revoked Wire or a rotated value applies at once.
   */
  offlineCacheTtl: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^[1-9][0-9]{0,3}[mhd]$/),
      Schema.makeFilter((text: string) => durationMs(text) <= MAX_OFFLINE_CACHE_TTL_MS, {
        expected: "a time of at most 30 days",
      }),
    ),
  ),
});
export type ValuesMetaConfig = typeof ValuesMetaConfig.Type;

/** The longest `offlineCacheTtl`. */
export const MAX_OFFLINE_CACHE_TTL_MS = 30 * 24 * 60 * 60_000;
const UNIT_MS = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 } as const;
/** The milliseconds of a `<n>m`, `<n>h` or `<n>d` time that the schema took. */
function durationMs(text: string): number {
  const unit = text.slice(-1) as keyof typeof UNIT_MS;
  return Number(text.slice(0, -1)) * UNIT_MS[unit];
}
/** The `offlineCacheTtl` of a `values_meta` config in milliseconds, or null when the card keeps no cache. */
export const offlineCacheTtlMs = (config: ValuesMetaConfig | undefined): number | null =>
  config?.offlineCacheTtl === undefined ? null : durationMs(config.offlineCacheTtl);

export interface CapabilitySpec extends CapabilityRules {
  readonly key: CapabilityKey;
  readonly schema: Schema.Decoder<unknown>;
}

const SCHEMAS: { readonly [K in BuiltInCapability]: Schema.Decoder<unknown> } = {
  workload: WorkloadConfig,
  place: PlaceConfig,
  proxy: CapabilityConfig,
  repo: CapabilityConfig,
  zone: CapabilityConfig,
  values_meta: ValuesMetaConfig,
  actions: CapabilityConfig,
  data: ActiveConfigSchema,
  hooks: CapabilityConfig,
  expose: CapabilityConfig,
  accounts: AccountsConfigSchema,
};

export const CAPABILITY_SPECS: ReadonlyMap<BuiltInCapability, CapabilitySpec> = new Map(
  BUILT_IN_CAPABILITIES.map((key) => [key, { key, schema: SCHEMAS[key], ...CAPABILITY_RULES[key] }]),
);

/** What an external plugin declares for its `external:<plugin>` capability (`PluginReport`). */
export interface ExternalDeclaration {
  readonly requires?: readonly CapabilityKey[];
  readonly conflictsWith?: readonly (CapabilityKey | "placeId")[];
}

/** The spec of a key. An external capability takes the rules that its plugin declared, or none. */
export function capabilitySpec(key: CapabilityKey, declared: ExternalDeclaration = {}): CapabilitySpec {
  if (isBuiltInCapability(key)) {
    const spec = CAPABILITY_SPECS.get(key);
    if (spec === undefined) throw new Error(`No spec for the capability ${key}.`);
    return spec;
  }
  if (externalPluginOf(key) === null) throw new Error(`${key} is no capability.`);
  return { key, schema: CapabilityConfig, ...externalRules(declared) };
}

/** Why `config` is not a valid config of `key`, or null. */
export function capabilityConfigProblem(spec: CapabilitySpec, config: unknown): string | null {
  try {
    Schema.decodeUnknownSync(CapabilityConfig)(config);
    Schema.decodeUnknownSync(spec.schema)(config);
    return null;
  } catch (error) {
    return `The ${spec.key} config is not valid: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export type { JsonObject };
