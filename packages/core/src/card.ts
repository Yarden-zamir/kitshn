// The parts of a Card besides its Room, place and Wires: its capabilities, its links to other cards and its tags
// (pure capabilities: a card has no kind). Pure and free of `effect`, so the UI imports it through `@kitshn/core/client`.
// The rules of each capability are in capability-rules.ts, the look of a card in card-look.ts, and the config schema of
// each capability in capabilities.ts.

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
export type JsonObject = { readonly [key: string]: JsonValue };

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The capabilities that kitshn itself serves. A plugin of a machine adds `external:<plugin>`. */
export const BUILT_IN_CAPABILITIES = [
  "workload",
  "place",
  "proxy",
  "repo",
  "zone",
  "values_meta",
  "actions",
  "data",
  "hooks",
  "expose",
] as const;
export type BuiltInCapability = (typeof BUILT_IN_CAPABILITIES)[number];

export const EXTERNAL_PREFIX = "external:";
export type ExternalCapability = `${typeof EXTERNAL_PREFIX}${string}`;
export type CapabilityKey = BuiltInCapability | ExternalCapability;

export const isBuiltInCapability = (key: string): key is BuiltInCapability =>
  (BUILT_IN_CAPABILITIES as readonly string[]).includes(key);

/** The capability of an external plugin: `external:<plugin>`. Only that plugin writes it. */
export const externalCapability = (plugin: string): ExternalCapability => `${EXTERNAL_PREFIX}${plugin}`;

/** The plugin of an `external:<plugin>` capability, or null for a built-in one. */
export const externalPluginOf = (key: string): string | null =>
  key.startsWith(EXTERNAL_PREFIX) && key.length > EXTERNAL_PREFIX.length
    ? key.slice(EXTERNAL_PREFIX.length)
    : null;

export const isCapabilityKey = (key: string): key is CapabilityKey =>
  isBuiltInCapability(key) || externalPluginOf(key) !== null;

/** One capability of a card. `version` grows on each change, so `capability_sync` can tell what is applied. */
export interface CardCapability {
  readonly version: number;
  readonly config: JsonObject;
  /** The Member whose grants the capability spends (an Action, a proxy key), or null. */
  readonly grantedBy: string | null;
}
export type CardCapabilities = { readonly [K in CapabilityKey]?: CardCapability };

/**
 * The runtimes of the `workload` capability: one per card, so two runtimes never own the root of one card.
 * Known limit: `file` stays apart from `site` until a site serves a single file; revisit with the unified `site`.
 */
export const WORKLOAD_DRIVERS = ["compose", "cf-worker", "site", "file", "local-port", "port"] as const;
export type WorkloadDriver = (typeof WORKLOAD_DRIVERS)[number];

/** Empty state markers. They never decide access: public access is always a Wire of `everyone`. */
export const CARD_TAGS = ["disabled", "archived"] as const;
export type CardTag = (typeof CARD_TAGS)[number];

/** Typed references between cards. `uses`: a vault or proxy that the card reads. `preview_of`: a preview and its app. */
export const LINK_RELATIONS = ["uses", "deploys", "preview_of"] as const;
export type LinkRelation = (typeof LINK_RELATIONS)[number];
export interface CardLink {
  readonly relation: LinkRelation;
  readonly toCardId: string;
  readonly config: JsonObject;
}

/** What a card holds besides its Room and place. `Card` of model.ts adds its id, Room and place. */
export interface CardParts {
  readonly name: string;
  /** A `blobs` id, or null. */
  readonly icon: string | null;
  readonly notes: string;
  readonly capabilities: CardCapabilities;
  readonly links: readonly CardLink[];
  readonly tags: readonly CardTag[];
}

export type HasCapabilities = { readonly capabilities: CardCapabilities };

export const hasCapability = (card: HasCapabilities, key: CapabilityKey): boolean =>
  card.capabilities[key] !== undefined;

/** The config of one capability of the card, or null when the card has none. */
export const capabilityConfig = (card: HasCapabilities, key: CapabilityKey): JsonObject | null =>
  card.capabilities[key]?.config ?? null;

/** The capability keys of a card, sorted. */
export const capabilityKeys = (card: HasCapabilities): CapabilityKey[] =>
  (Object.keys(card.capabilities) as CapabilityKey[]).sort();

const isWorkloadDriver = (value: unknown): value is WorkloadDriver =>
  typeof value === "string" && (WORKLOAD_DRIVERS as readonly string[]).includes(value);

/** The driver of the card's `workload`, or null for a card with no workload. A bad stored driver throws. */
export function workloadDriver(card: HasCapabilities): WorkloadDriver | null {
  const config = capabilityConfig(card, "workload");
  if (config === null) return null;
  if (!isWorkloadDriver(config["driver"]))
    throw new Error(`A workload has the unknown driver ${String(config["driver"])}.`);
  return config["driver"];
}

export const isPlaceCard = (card: HasCapabilities) => hasCapability(card, "place");
export const isZoneCard = (card: HasCapabilities) => hasCapability(card, "zone");

/** The external plugins whose capability the card holds. */
export const externalPluginsOf = (card: HasCapabilities): string[] =>
  capabilityKeys(card).flatMap((key) => externalPluginOf(key) ?? []);

/** The links of one relation. */
export const linksOf = (card: { readonly links: readonly CardLink[] }, relation: LinkRelation): CardLink[] =>
  card.links.filter((link) => link.relation === relation);

/** The app card of a preview card (its `preview_of` link), or null. */
export const previewOf = (card: { readonly links: readonly CardLink[] }): string | null =>
  linksOf(card, "preview_of")[0]?.toCardId ?? null;

/** A secret key, a plain value key and the per-key ops that narrow `control` on a card's values. */
export const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const secretReadOp = (key: string) => `secrets.read.${key}`;
export const valueReadOp = (key: string) => `values.read.${key}`;
/** The op that reads every key of a card at once (`stores` bags, `inject` with no keys). */
export const SECRETS_READ_ALL = "secrets.read.*";
export const VALUES_READ_ALL = "values.read.*";
/** A per-key read op (`secrets.read.<KEY>`, `values.read.*`, ...): it reads values, it never controls the card. */
export const isValueReadOp = (op: string | null | undefined) =>
  typeof op === "string" && (op.startsWith("secrets.read.") || op.startsWith("values.read."));
