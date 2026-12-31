// The parts of a Card besides its Room, place and Wires: its capabilities, its links to other cards and its tags
// (pure capabilities: a card has no kind). Pure and free of `effect`, so the UI imports it through `@kitshn/core/client`.
// The rules of each capability are in capability-rules.ts, the look of a card in card-look.ts, and the config schema of
// each capability in capabilities.ts.

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
export type JsonObject = { readonly [key: string]: JsonValue };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** `isRecord` for a value that came out of JSON. */
export const isJsonObject = (value: unknown): value is JsonObject => isRecord(value);

/** The capabilities that kitshn itself serves. A plugin of a machine adds `external:<plugin>`. */
export const BUILT_IN_CAPABILITIES = [
  "workload",
  "place",
  "repo",
  "zone",
  "values_meta",
  "actions",
  "data",
  "hooks",
  "expose",
  "screen",
  "view",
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
  /** The Member whose grants the capability spends (an Action), or null. */
  readonly grantedBy: string | null;
}
export type CardCapabilities = { readonly [K in CapabilityKey]?: CardCapability };

/**
 * The runtimes of the `workload` capability: one per card, so two runtimes never own the root of one card. `site` serves
 * static files (or one file: `siteFile`) on the edge or on a machine, `cf-worker` runs custom Worker JS on the edge,
 * `compose` runs on a machine under its daemon.
 */
export const WORKLOAD_DRIVERS = ["compose", "cf-worker", "site", "local-port", "port"] as const;
export type WorkloadDriver = (typeof WORKLOAD_DRIVERS)[number];

/** The drivers that run only on the edge (`place-edge`). `site` runs on either. */
export const EDGE_ONLY_DRIVERS: readonly WorkloadDriver[] = ["cf-worker"];
/** The drivers that run only on a machine. */
export const MACHINE_ONLY_DRIVERS: readonly WorkloadDriver[] = ["compose", "local-port", "port"];

/** Empty state markers. They never decide access: public access is always a Wire of `everyone`. */
export const CARD_TAGS = ["disabled", "archived"] as const;
export type CardTag = (typeof CARD_TAGS)[number];

/** Typed references between cards. `uses`: what a card linked to while kitshn had proxies. `preview_of`: a preview and its app. */
export const LINK_RELATIONS = ["uses", "deploys", "preview_of"] as const;
export type LinkRelation = (typeof LINK_RELATIONS)[number];
export interface CardLink {
  readonly relation: LinkRelation;
  readonly toCardId: string;
  readonly config: JsonObject;
}

export const CARD_ICON_SYMBOLS = [
  "bolt",
  "globe",
  "cloud",
  "bot",
  "game",
  "sun",
  "stack",
  "database",
  "machine",
  "branch",
  "key",
  "box",
] as const;
export const CARD_ICON_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const CARD_ICON_COLORS = ["yellow", "green", "blue", "pink", "orange", "violet"] as const;

export const CARD_ICON_MAX_BYTES = 100_000;
export const isCardEmoji = (value: string) => value.length <= 64 && /^\p{RGI_Emoji}$/v.test(value);

/** Decode the stored choice once for the picker, map and op schema. The Worker checks image ownership. */
export function parseCardIcon(value: string | null) {
  if (value === null) return { kind: "auto" } as const;
  if (value === "builtin" || value === "favicon") return { kind: value } as const;
  if (value.startsWith("image:")) return { kind: "image", id: value.slice(6) } as const;
  if (value.startsWith("cap:")) {
    const key = value.slice(4);
    return isCapabilityKey(key) ? ({ kind: "cap", key } as const) : null;
  }
  if (value.startsWith("emoji:")) {
    const text = value.slice(6);
    return isCardEmoji(text) ? ({ kind: "emoji", text } as const) : null;
  }
  const [kind, name, tone, extra] = value.split(":", 4);
  if (kind !== "symbol" || extra !== undefined) return null;
  const symbol = CARD_ICON_SYMBOLS.find((item) => item === name);
  const color = CARD_ICON_COLORS.find((item) => item === tone);
  return symbol && color ? ({ kind, symbol, color } as const) : null;
}

export function suppliedIcon(card: HasCapabilities, key: CapabilityKey) {
  const icon = card.capabilities[key]?.config.icon;
  return typeof icon === "string" && icon.trim() ? icon : null;
}

/** What a card holds besides its Room and place. `Card` of model.ts adds its id, Room and place. */
export interface CardParts {
  readonly name: string;
  /** The icon choice, or null for Automatic. A custom image uses its card-scoped ID. */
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

/**
 * The driver of the card's `workload`, or null for a card with no workload. `unknown`: a row of a later version. It never
 * throws, because whoever reads all cards must not stop at one. It is not null, because something may run there.
 */
export function workloadDriver(card: HasCapabilities): WorkloadDriver | "unknown" | null {
  const config = capabilityConfig(card, "workload");
  if (config === null) return null;
  return isWorkloadDriver(config["driver"]) ? config["driver"] : "unknown";
}

/**
 * The one object name of a `site` in single-file mode (an older file card, before pages): it serves that object at every path.
 * Null for a site of many files and for a card that is no site.
 */
export function siteFile(card: HasCapabilities): string | null {
  const config = capabilityConfig(card, "workload");
  if (config === null || config["driver"] !== "site") return null;
  return typeof config["file"] === "string" ? config["file"] : null;
}

/** The longest name of a card. */
export const CARD_NAME_MAX = 120;

export const isPlaceCard = (card: HasCapabilities) => hasCapability(card, "place");

/** What a place is: a machine with a daemon, or the built-in edge (`PLACE_EDGE_ID`). */
export const PLACE_KINDS = ["machine", "edge"] as const;

/**
 * The cards that were on a machine when it was only on its local network, before 3.0. Nothing adds one any more. An
 * update wrote the list from `ingress` of the place, which only an older Worker still reads.
 */
export const lanCardsOfMachine = (place: HasCapabilities | undefined): readonly string[] => {
  const cards = place && capabilityConfig(place, "place")?.["lanCards"];
  return Array.isArray(cards) ? cards.filter((id) => typeof id === "string") : [];
};

const LAN_BEFORE = "This app was only on the local network.";
const LAN_WAY_OUT = "deploy it to a new card.";
/** What a card from then says, and why it cannot move to the edge. Both name the only way to an address. */
export const LAN_NO_ADDRESS = `No address. ${LAN_BEFORE} To give it one, ${LAN_WAY_OUT}`;
export const LAN_STAYS_ON_MACHINE = `${LAN_BEFORE} It cannot move to Cloudflare. To give it an address, ${LAN_WAY_OUT}`;

/**
 * The own ingress of a workload (`workload.ingress`). Only `lan` exists, on cards from before 3.0: a LAN workload gets no
 * Cloudflare object. `workloadIngress` (compile.ts) combines it with `lanCardsOfMachine`.
 */
export const WORKLOAD_INGRESSES = ["lan"] as const;
export type WorkloadIngress = (typeof WORKLOAD_INGRESSES)[number];

/** The ingress of the card's own workload, or null for an ordinary one. */
export function ownWorkloadIngress(card: HasCapabilities): WorkloadIngress | null {
  return capabilityConfig(card, "workload")?.["ingress"] === "lan" ? "lan" : null;
}

/**
 * Whether writing workload config `after` over `before` drops a LAN ingress, which would expose the workload through
 * Cloudflare. Removing the workload (`after` null) drops none.
 */
export const dropsWorkloadLan = (
  before: JsonObject | null | undefined,
  after: JsonObject | null | undefined,
): boolean => before?.["ingress"] === "lan" && after != null && after["ingress"] !== "lan";

/**
 * Whether a machine's loopback mesh listener (`K-701`) is on (`loopback`, the default for existing machines) or `off`.
 * Local `KITSHN_MESH_PORT=off` always wins (fail closed).
 */
export const PLACE_MESH_MODES = ["loopback", "off"] as const;
export type PlaceMeshMode = (typeof PLACE_MESH_MODES)[number];

/** The desired loopback mesh mode of a place card; `loopback` when its config names none. */
export function placeMesh(place: HasCapabilities): PlaceMeshMode {
  const mesh = capabilityConfig(place, "place")?.["mesh"];
  return mesh === "off" ? "off" : "loopback";
}

/** Whether a Session may go straight to the machine on its local network (`direct`), or always through the tunnel (`off`). */
export const LOCAL_NETWORK_MODES = ["direct", "off"] as const;
export type LocalNetworkMode = (typeof LOCAL_NETWORK_MODES)[number];
export const localNetworkOf = (place: HasCapabilities): LocalNetworkMode =>
  capabilityConfig(place, "place")?.["localNetwork"] === "off" ? "off" : "direct";

/** How many GB (10^9 bytes) of build cache of Docker a machine keeps at most. `off`: kitshn removes none. */
export type BuildCache = number | "off";
export const BUILD_CACHE_GB = { min: 1, max: 10_000, default: 10 } as const;
export const isBuildCache = (value: unknown): value is BuildCache =>
  value === "off" ||
  (Number.isInteger(value) &&
    (value as number) >= BUILD_CACHE_GB.min &&
    (value as number) <= BUILD_CACHE_GB.max);
/** What somebody set on the card of a machine. Null: nobody did, so `buildCacheFor` starts it by its Docker. */
export function buildCacheOf(place: HasCapabilities): BuildCache | null {
  const value = capabilityConfig(place, "place")?.["buildCache"];
  return isBuildCache(value) ? value : null;
}
/** The config of a place with this setting. `default` takes the value away, so the machine starts by its Docker again. */
export function withPlaceSetting(config: JsonObject, setting: JsonObject): JsonObject {
  const { buildCache, ...rest } = { ...config, ...setting };
  return buildCache === undefined || buildCache === "default" ? rest : { ...rest, buildCache };
}
/**
 * Whose Docker a machine has: `own` runs without root and keeps its data in the home of the user of the daemon, `shared`
 * can be of others too (one of the whole computer, Docker Desktop), and `none` does not answer.
 */
export const MACHINE_DOCKERS = ["own", "shared", "none"] as const;
export type MachineDocker = (typeof MACHINE_DOCKERS)[number];
/** What a machine does: what the card says, else 10 GB, and `off` on a Docker that others may use. */
export const buildCacheFor = (set: BuildCache | null, docker: MachineDocker): BuildCache =>
  set ?? (docker === "own" ? BUILD_CACHE_GB.default : "off");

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

/**
 * One entry of a Wire `ops` list: a namespaced op name `<plugin>.<op>`, `<plugin>.*` for every op of that plugin, or
 * `*` for every op (`opPatternCovers`). A third segment narrows an op to one key, such as `secrets.read.API_KEY`
 * (an environment variable name) or `secrets.read.*` for every key. An event takes `event:<plugin>.<name>`,
 * `event:<plugin>.*` or `event:*` (events.ts), which no op pattern but `*` covers.
 */
export const OP_PATTERN =
  /^(?:\*|event:(?:\*|[a-z][a-z0-9-]*\.(?:\*|[a-z][a-z0-9_]*))|[a-z][a-z0-9-]*\.(?:\*|[a-z][a-z0-9_]*(?:\.(?:\*|[A-Za-z_][A-Za-z0-9_]{0,127}))?))$/;

/** A secret key, a plain value key and the per-key ops that narrow `control` on a card's values. */
/** The name of an Action of a card, and of each of its params, as a recipe declares them. */
export const ACTION_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** The fields of an Action that only kitshn writes. What a caller sends in them counts for nothing. */
export const ACTION_STAMPS = ["grantedBy", "webhookNonce", "approval", "ofApp"] as const;
type ActionStamp = (typeof ACTION_STAMPS)[number];
/** An Action as somebody wrote it. */
export const withoutStamps = <A extends object>(action: A): Omit<A, ActionStamp> =>
  Object.fromEntries(
    Object.entries(action).filter(([field]) => !ACTION_STAMPS.includes(field as ActionStamp)),
  ) as Omit<A, ActionStamp>;

export const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const secretReadOp = (key: string) => `secrets.read.${key}`;
export const valueReadOp = (key: string) => `values.read.${key}`;
/** The op that reads every key of a card at once (`stores` bags, `inject` with no keys). */
export const SECRETS_READ_ALL = "secrets.read.*";
export const VALUES_READ_ALL = "values.read.*";
/** A per-key read op (`secrets.read.<KEY>`, `values.read.*`, ...): it reads values, it never controls the card. */
export const isValueReadOp = (op: string | null | undefined) =>
  typeof op === "string" && (op.startsWith("secrets.read.") || op.startsWith("values.read."));

/**
 * Accounts (#909) and proxies left kitshn. No plugin takes these names, so a Wire, a copy or a History line from before
 * can never give a right to something new.
 */
export const GONE: readonly string[] = ["accounts", "proxy"];
export const isGoneOp = (op: string) => /^(?:event:)?(?:accounts|proxy)\./.test(op);
/** Why a new Wire with these rights is refused, or null: each of them is one to something that is gone. */
export const goneWireProblem = (ops: readonly string[] | null): string | null =>
  ops !== null && ops.length > 0 && ops.every(isGoneOp)
    ? "kitshn has no accounts and no proxies any more, so this Wire would give nothing. Name another right."
    : null;

/** The most exact host-access risk strings that a Compose workload may hold (`K-818`). */
export const COMPOSE_HOST_ACCESS_MAX = 64;

/** A card that names only `cards`, in "Out of date" and `lanCards`, for a reader who does not see the others. */
export function withoutHiddenCards<T extends { readonly capabilities: CardCapabilities }>(
  card: T,
  cards: ReadonlySet<string>,
): T {
  const { workload, place } = card.capabilities;
  if (place !== undefined && lanCardsOfMachine(card).length > 0) {
    const lanCards = lanCardsOfMachine(card).filter((id) => cards.has(id));
    return {
      ...card,
      capabilities: { ...card.capabilities, place: { ...place, config: { ...place.config, lanCards } } },
    };
  }
  const drift = workload?.config["configDrift"];
  if (!workload || !isJsonObject(drift) || !Array.isArray(drift["stores"])) return card;
  const stores = drift["stores"].filter((id) => typeof id === "string" && cards.has(id));
  if (stores.length === drift["stores"].length) return card;
  const config = { ...workload.config, configDrift: { ...drift, stores } };
  return { ...card, capabilities: { ...card.capabilities, workload: { ...workload, config } } };
}
