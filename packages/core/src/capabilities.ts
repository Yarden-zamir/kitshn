// The CapabilitySpec registry: each built-in capability with the schema of its config and its rules (card.ts). The
// kernel checks a config against its schema in the transaction that writes it. A plugin that owns a capability can
// decode the config more strictly when it reads it.
import { Schema } from "effect";
import { ActiveConfigSchema } from "./active-site.ts";
import { CapabilityConfig } from "./capability-config.ts";

export { CAPABILITY_CONFIG_MAX_CHARS, CapabilityConfig } from "./capability-config.ts";
import {
  BUILT_IN_CAPABILITIES,
  WORKLOAD_DRIVERS,
  externalPluginOf,
  isBuiltInCapability,
  type BuiltInCapability,
  type CapabilityKey,
  type JsonObject,
} from "./card.ts";
import { CAPABILITY_RULES, externalRules, type CapabilityRules } from "./capability-rules.ts";

const WorkloadConfig = CapabilityConfig.check(
  Schema.makeFilter(
    (config: Schema.JsonObject) =>
      typeof config["driver"] === "string" &&
      (WORKLOAD_DRIVERS as readonly string[]).includes(config["driver"]),
    { expected: `a workload with a driver of ${WORKLOAD_DRIVERS.join(", ")}` },
  ),
);

/**
 * The preview policy of the values of a card. `allowInPreviews` defaults to true: the `github` actor gate already keeps
 * untrusted pull requests out, so a trusted preview gets every key unless the owner turns the card or a key off.
 */
export const ValuesMetaConfig = Schema.Struct({
  allowInPreviews: Schema.optionalKey(Schema.Boolean),
  keys: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ allowInPreviews: Schema.Boolean }))),
});
export type ValuesMetaConfig = typeof ValuesMetaConfig.Type;

export interface CapabilitySpec extends CapabilityRules {
  readonly key: CapabilityKey;
  readonly schema: Schema.Decoder<unknown>;
}

const SCHEMAS: { readonly [K in BuiltInCapability]: Schema.Decoder<unknown> } = {
  workload: WorkloadConfig,
  place: CapabilityConfig,
  proxy: CapabilityConfig,
  repo: CapabilityConfig,
  zone: CapabilityConfig,
  values_meta: ValuesMetaConfig,
  actions: CapabilityConfig,
  data: ActiveConfigSchema,
  hooks: CapabilityConfig,
  expose: CapabilityConfig,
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
