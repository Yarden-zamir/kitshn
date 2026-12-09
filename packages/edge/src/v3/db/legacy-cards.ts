// The card of schema 8 and before (`kind` and an opaque `body`) as a card of capabilities, links and tags. Schema 9
// converts every stored card and every card in History with it, and the kitshn 2 importer uses it for the cards that
// it makes. A kind has no source of truth besides this table: it is the list of kinds that kitshn served.
import {
  externalCapability,
  isJsonObject,
  type CapabilityKey,
  type CardParts,
  type JsonObject,
  type LinkRelation,
  type WorkloadDriver,
} from "@kitshn/core/client";

/** The kinds of schema 8 whose card became a `workload`, with its driver. */
const WORKLOAD_KINDS: Readonly<Record<string, WorkloadDriver>> = {
  "compose-app": "compose",
  "cf-app": "cf-worker",
  site: "site",
  file: "file",
  "local-port": "local-port",
  port: "port",
};

/** The external capability of the imported kitshn 2 cards that v3 serves with no plugin (migrate/import.ts). */
export const KITSHN2_PLUGIN = "kitshn2";

/** The external plugins that kitshn allows by default; a kind of one of them, or of `<plugin>-<name>`, is its own. */
const DEFAULT_PLUGINS = ["t3", "claude-proxy"];

export interface LegacyCardRow {
  readonly id: string;
  readonly kind: string;
  readonly placeId: string | null;
  readonly roomId: string;
  readonly body: unknown;
}

export interface ConvertedCard {
  readonly id: string;
  readonly roomId: string;
  readonly placeId: string | null;
  readonly name: string;
  readonly capabilities: ReadonlyArray<{
    readonly capability: CapabilityKey;
    readonly config: JsonObject;
    readonly grantedBy: string | null;
  }>;
  readonly links: ReadonlyArray<{
    readonly relation: LinkRelation;
    readonly toCardId: string;
    readonly config: JsonObject;
  }>;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;
const NAME_MAX = 120;

/** The plugin of a card kind: the longest known plugin whose name is the kind or its prefix with a dash. */
export function pluginOfKind(kind: string, plugins: readonly string[]): string {
  const owners = [...DEFAULT_PLUGINS, ...plugins].filter(
    (name) => kind === name || kind.startsWith(`${name}-`),
  );
  return owners.sort((a, b) => b.length - a.length)[0] ?? kind;
}

const without = (body: JsonObject, keys: readonly string[]): JsonObject =>
  Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key)));

/**
 * One card of schema 8 as capabilities. `title` (else `name`, else the id) becomes the name; `actions` the `actions`
 * capability; `active` the `data` capability; `previewOf` with `pr` and `headRef` a `preview_of` link. The rest of the
 * body becomes the config of the capability of its kind. `plugins`: the names of external plugins seen on this map.
 */
export function convertLegacyCard(row: LegacyCardRow, plugins: readonly string[] = []): ConvertedCard {
  const body: JsonObject = isJsonObject(row.body) ? row.body : {};
  const name = (text(body["title"]) ?? text(body["name"]) ?? row.id).slice(0, NAME_MAX);
  const capabilities: Array<ConvertedCard["capabilities"][number]> = [];
  const links: Array<ConvertedCard["links"][number]> = [];
  const add = (capability: CapabilityKey, config: JsonObject, grantedBy: string | null = null) =>
    capabilities.push({ capability, config, grantedBy });

  const previewOf = text(body["previewOf"]);
  if (previewOf !== null)
    links.push({
      relation: "preview_of",
      toCardId: previewOf,
      config: {
        ...(typeof body["pr"] === "number" ? { pr: body["pr"] } : {}),
        ...(text(body["headRef"]) === null ? {} : { headRef: body["headRef"] as string }),
      },
    });
  if (isJsonObject(body["actions"])) add("actions", body["actions"]);
  if (isJsonObject(body["active"])) add("data", body["active"]);
  const rest = without(body, ["title", "previewOf", "pr", "headRef", "actions", "active"]);

  const driver = WORKLOAD_KINDS[row.kind];
  if (driver !== undefined) add("workload", { ...rest, driver });
  else if (row.kind === "place") add("place", without(rest, ["name"]));
  else if (row.kind === "zone") add("zone", without(rest, ["name"]));
  else if (row.kind === "repo") add("repo", rest);
  else if (row.kind === "secret-store" || row.kind === "value-store")
    add("values_meta", {
      ...(typeof rest["allowInPreviews"] === "boolean" ? { allowInPreviews: rest["allowInPreviews"] } : {}),
      ...(isJsonObject(rest["keys"]) ? { keys: rest["keys"] } : {}),
    });
  else if (row.kind === "endpoint") {
    // The store of the key becomes a `uses` link (none when the card held its own key), and `grantedBy` a column.
    const { grantedBy, ...config } = isJsonObject(rest["endpoint"]) ? rest["endpoint"] : {};
    const auth = isJsonObject(config["auth"]) ? config["auth"] : null;
    const { storeId, ...ownAuth } = auth ?? {};
    const vault = text(storeId);
    if (vault !== null && vault !== row.id) links.push({ relation: "uses", toCardId: vault, config: {} });
    add("proxy", auth === null ? config : { ...config, auth: ownAuth }, text(grantedBy));
  } else if (row.kind.includes(".") || row.kind === "admin") {
    // A kind of kitshn 2 that the importer of an earlier v3 kept, such as `site.static` or `admin` (`kitshn.admin`).
    add(externalCapability(KITSHN2_PLUGIN), {
      ...rest,
      type: row.kind === "admin" ? "kitshn.admin" : row.kind,
    });
  } else {
    const plugin = pluginOfKind(row.kind, plugins);
    add(externalCapability(plugin), plugin === row.kind ? rest : { ...rest, type: row.kind });
  }
  return { id: row.id, roomId: row.roomId, placeId: row.placeId, name, capabilities, links };
}

/** What a store card of schema 8 held: its values keep their own encryption, so only the kind name is left to map. */
export const LEGACY_STORE_KINDS: readonly string[] = ["secret-store", "value-store"];

/**
 * The new entries of a Wire `ops` list of schema 8. The store ops became `secrets.*` and `values.*`, whose reads need
 * `control` (`readsOnly`: the list held reads only, so the Wire can become a narrow `control` Wire), and `endpoint`
 * became `proxy`.
 */
export function convertLegacyOps(ops: readonly string[]): {
  readonly ops: string[];
  readonly readsOnly: boolean;
} {
  const reads = ["secrets.read.*", "values.read.*"];
  const out = ops.flatMap((op): string[] => {
    switch (op) {
      case "stores.read":
      case "stores.inject":
        return reads;
      case "stores.list":
        return ["secrets.list"];
      case "stores.set":
        return ["secrets.set", "values.set"];
      case "stores.delete":
        return ["secrets.delete", "values.delete"];
      case "stores.*":
        return ["stores.*", "secrets.*", "values.*"];
      default:
        if (op === "endpoint.proxy") return ["proxy.call"];
        return op.startsWith("endpoint.") ? [`proxy.${op.slice("endpoint.".length)}`] : [op];
    }
  });
  const readsOnly = ops.length > 0 && ops.every((op) => op === "stores.read" || op === "stores.inject");
  return { ops: [...new Set(out)], readsOnly };
}

/** A card of schema 8 as the whole state that `putCard` of store.ts writes, every capability at version 1. */
export function legacyStoreCard(
  row: LegacyCardRow,
  plugins: readonly string[] = [],
): CardParts & { readonly id: string; readonly roomId: string; readonly placeId: string | null } {
  const converted = convertLegacyCard(row, plugins);
  return {
    id: converted.id,
    placeId: converted.placeId,
    roomId: converted.roomId,
    name: converted.name,
    icon: null,
    notes: "",
    capabilities: Object.fromEntries(
      converted.capabilities.map(({ capability, config, grantedBy }) => [
        capability,
        { version: 1, config, grantedBy },
      ]),
    ),
    links: converted.links,
    tags: [],
  };
}
