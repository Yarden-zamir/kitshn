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
  previewOf,
  siteFile,
  workloadDriver,
  type CapabilityKey,
  type CardCapability,
  type CardLink,
  type ExternalCapability,
  type HasCapabilities,
  type JsonObject,
  type WorkloadDriver,
  isRecord,
} from "./card.ts";

/**
 * What the map shows for a card, from its capabilities in this order: `place`, the `workload` driver (`file` for a site
 * in single-file mode), `proxy`, `repo`, `zone`, `values_meta` (a vault), `actions`, `screen`, an external plugin, else
 * `plain`.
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
  | "screen"
  | ExternalCapability
  | "plain";

export function cardLook(card: HasCapabilities): CardLook {
  if (hasCapability(card, "place")) return "place";
  const driver = workloadDriver(card);
  if (driver === "site" && siteFile(card) !== null) return "file";
  if (driver !== null && driver !== "unknown") return driver;
  if (hasCapability(card, "proxy")) return "proxy";
  if (hasCapability(card, "repo")) return "repo";
  if (hasCapability(card, "zone")) return "zone";
  if (hasCapability(card, "values_meta")) return "vault";
  if (hasCapability(card, "actions")) return "actions";
  if (hasCapability(card, "screen")) return "screen";
  const external = capabilityKeys(card).find((key) => externalPluginOf(key) !== null);
  return external === undefined ? "plain" : (external as ExternalCapability);
}

/** The configs that may name the hostnames and address of a card: its workload, then its external capabilities. */
export const addressCapabilities = (card: HasCapabilities) =>
  (["workload", ...externalPluginsOf(card).map(externalCapability)] as const).flatMap((key) => {
    const config = capabilityConfig(card, key);
    return config === null ? [] : [{ key, config }];
  });

export const addressConfigs = (card: HasCapabilities): JsonObject[] =>
  addressCapabilities(card).map(({ config }) => config);

/** The first entry of a list, or the value itself, as trimmed text. */
const firstText = (value: unknown): string | null => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() !== "" ? first.trim() : null;
};
/** The web address that one of `addressConfigs` names: `address`, `url`, `hostname`, then `hostnames[0]`. */
export const configAddress = (config: JsonObject): string | null =>
  firstText(config["address"]) ??
  firstText(config["url"]) ??
  firstText(config["hostname"]) ??
  firstText(config["hostnames"]);

const texts = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.filter((each): each is string => typeof each === "string")
      : [];

/** The lowercase host of one address: the host of a URL, else the text itself. null for an empty text or a bad URL. */
export function hostOf(text: string): string | null {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed.includes("://")) return trimmed === "" ? null : trimmed;
  return URL.canParse(trimmed) ? new URL(trimmed).hostname : null;
}

/** The hostnames that a card holds in the configs of its workload and external capabilities (`addressConfigs`). */
export const cardHostnames = (card: HasCapabilities): string[] => [
  ...new Set(addressConfigs(card).flatMap(configHostnames)),
];

/** The hostnames that one config names: `hostname`, `hostnames` and `address`. */
export function configHostnames(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const all = [body["hostname"], body["hostnames"], body["address"]].flatMap(texts);
  return [...new Set(all.flatMap((text) => hostOf(text) ?? []))];
}

/**
 * What a new config of one capability changes about the addresses of its card. `elsewhere`: the ones that another
 * capability of the card holds, so they stay. `first`: another one of them comes first now, or null.
 */
export function addressChange(before: unknown, after: unknown, elsewhere: readonly string[]) {
  const [old, next] = [configHostnames(before), configHostnames(after)];
  return {
    added: next.filter((host) => !old.includes(host)),
    gone: old.filter((host) => !next.includes(host) && !elsewhere.includes(host)),
    first: next[0] !== undefined && old.includes(next[0]) && old[0] !== next[0] ? next[0] : null,
  };
}
/** The addresses that a card holds outside of one capability, as an import from kitshn 2 does. */
export const hostnamesElsewhere = (card: HasCapabilities, capability: string): string[] =>
  addressCapabilities(card).flatMap(({ key, config }) => (key === capability ? [] : configHostnames(config)));

/**
 * The config after a deploy that names the addresses of its card: it holds exactly `hostnames`, the first one as its
 * `address`. A deploy that names none keeps the config as it is and never calls this.
 */
export function withHostnames(config: JsonObject, hostnames: readonly string[]): JsonObject {
  // The keys keep their order, so the same deploy again writes nothing.
  const next: Record<string, JsonObject[string]> = { ...config, hostnames: [...hostnames] };
  delete next["hostname"];
  if (hostnames[0] === undefined) delete next["address"];
  else next["address"] = hostnames[0];
  return next;
}

/**
 * The config of what runs the card: its workload, else its first external capability; null for neither. Deploys keep
 * their release state here (`deploy`, `repoId`, `appKey`).
 */
export const runtimeConfig = (card: HasCapabilities): JsonObject | null => addressConfigs(card)[0] ?? null;

type RepoCard = HasCapabilities & { readonly links: readonly CardLink[] };
const text = (value: unknown) => (typeof value === "string" ? value : null);
/** The GitHub number of the repository that deploys this card, or null. A preview holds the number of its app too. */
export const deployingRepo = (card: RepoCard): string | null =>
  previewOf(card) === null ? text(runtimeConfig(card)?.["repoId"]) : null;
/** The number of the one repository that GitHub operations on this card use: its link (`repo`), else its deployer. */
export const repoIdOf = (card: RepoCard): string | null => {
  const link = capabilityConfig(card, "repo");
  return link === null ? deployingRepo(card) : text(link["repoId"]);
};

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
