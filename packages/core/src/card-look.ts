// What a card shows and runs, derived from its capabilities: its look, the configs that name its address, its runtime
// config and its preview link. Pure and free of `effect`; apart from card.ts so the `/ask` page never carries it.
import {
  WORKLOAD_DRIVERS,
  capabilityConfig,
  capabilityKeys,
  externalCapability,
  externalPluginOf,
  externalPluginsOf,
  hasCapability,
  linksOf,
  siteFile,
  workloadDriver,
  type CapabilityKey,
  type CardCapability,
  type CardLink,
  type ExternalCapability,
  type HasCapabilities,
  type JsonObject,
  type WorkloadDriver,
} from "./card.ts";

/**
 * What the map shows for a card, from its capabilities in this order: `place`, the `workload` driver (`file` for a site
 * in single-file mode), `proxy`, `repo`, `zone`, `values_meta` (a vault), `actions`, an external plugin, else `plain`.
 */
export type CardLook =
  | "place"
  | WorkloadDriver
  | "file"
  | "proxy"
  | "repo"
  | "zone"
  | "vault"
  | "actions"
  | ExternalCapability
  | "plain";

export function cardLook(card: HasCapabilities): CardLook {
  if (hasCapability(card, "place")) return "place";
  const driver = workloadDriver(card);
  if (driver === "site" && siteFile(card) !== null) return "file";
  if (driver !== null) return driver;
  if (hasCapability(card, "proxy")) return "proxy";
  if (hasCapability(card, "repo")) return "repo";
  if (hasCapability(card, "zone")) return "zone";
  if (hasCapability(card, "values_meta")) return "vault";
  if (hasCapability(card, "actions")) return "actions";
  const external = capabilityKeys(card).find((key) => externalPluginOf(key) !== null);
  return external === undefined ? "plain" : (external as ExternalCapability);
}

/** The text form of a look, for a badge: the plugin name of an external capability. */
export const lookLabel = (look: CardLook): string => externalPluginOf(look) ?? look;

/** The configs that may name the hostnames and address of a card: its workload, then its external capabilities. */
export const addressCapabilities = (card: HasCapabilities) =>
  (["workload", ...externalPluginsOf(card).map(externalCapability)] as const).flatMap((key) => {
    const config = capabilityConfig(card, key);
    return config === null ? [] : [{ key, config }];
  });

export const addressConfigs = (card: HasCapabilities): JsonObject[] =>
  addressCapabilities(card).map(({ config }) => config);

/**
 * The config of what runs the card: its workload, else its first external capability; null for neither. Deploys keep
 * their release state here (`deploy`, `repoId`, `appKey`).
 */
export const runtimeConfig = (card: HasCapabilities): JsonObject | null => addressConfigs(card)[0] ?? null;

/** The key of the capability that `runtimeConfig` reads, or null. */
export const runtimeCapability = (card: HasCapabilities): CapabilityKey | null =>
  hasCapability(card, "workload")
    ? "workload"
    : (capabilityKeys(card).find((key) => externalPluginOf(key) !== null) ?? null);

/** The capabilities of a card as a plain record of the keys that it holds. */
export const capabilityRecord = (card: HasCapabilities): Record<string, CardCapability> =>
  Object.fromEntries(
    Object.entries(card.capabilities).filter(
      (entry): entry is [string, CardCapability] => entry[1] !== undefined,
    ),
  );

/** The `preview_of` link of a preview card (its config holds `pr` and `headRef`), or null. */
export const previewLink = (card: { readonly links: readonly CardLink[] }): CardLink | null =>
  linksOf(card, "preview_of")[0] ?? null;

/** The capability that gives a card its look (`cardLook`), or null for a plain card. */
export function lookCapability(card: HasCapabilities): CapabilityKey | null {
  const look = cardLook(card);
  if (look === "plain") return null;
  if (look === "file" || (WORKLOAD_DRIVERS as readonly string[]).includes(look)) return "workload";
  if (look === "vault") return "values_meta";
  return look as CapabilityKey;
}

/** The config of the capability that gives a card its look; an empty object for a plain card. */
export const lookConfig = (card: HasCapabilities): JsonObject => {
  const key = lookCapability(card);
  return (key === null ? null : capabilityConfig(card, key)) ?? {};
};
