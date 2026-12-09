// The card of schema 8 and before (`kind` and an opaque `body`) as a card of capabilities, links and tags. Schema 9
// converts every stored card and every card in History with it, and the kitshn 2 importer uses it for the cards that
// it makes. A kind has no source of truth besides this table: it is the list of kinds that kitshn served.
import {
  SECRETS_READ_ALL,
  VALUES_READ_ALL,
  atLeast,
  externalCapability,
  isJsonObject,
  opPatternCovers,
  type CapabilityKey,
  type Level,
  type CardParts,
  type JsonObject,
  type LinkRelation,
  type WorkloadDriver,
} from "@kitshn/core/client";
import { KITSHN2_PLUGIN } from "@kitshn/core/plugin-names";

/** The kinds of schema 8 whose card became a `workload`, with its driver. */
const WORKLOAD_KINDS: Readonly<Record<string, WorkloadDriver>> = {
  "compose-app": "compose",
  "cf-app": "cf-worker",
  site: "site",
  // A `file` card is a `site` in single-file mode (`siteFile`): its `name` becomes `file`.
  file: "site",
  "local-port": "local-port",
  port: "port",
};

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

/** The plugin of a card kind: the longest known plugin whose name is the kind or its prefix with `-` or `.`. */
export function pluginOfKind(kind: string, plugins: readonly string[]): string {
  const owners = [...DEFAULT_PLUGINS, ...plugins].filter(
    (name) => kind === name || kind.startsWith(`${name}-`) || kind.startsWith(`${name}.`),
  );
  return owners.sort((a, b) => b.length - a.length)[0] ?? kind;
}

const isKnownPluginKind = (kind: string, plugins: readonly string[]) =>
  [...DEFAULT_PLUGINS, ...plugins].some(
    (name) => kind === name || kind.startsWith(`${name}-`) || kind.startsWith(`${name}.`),
  );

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
  if (row.kind === "file") {
    const { name: file, ...site } = rest;
    add("workload", { ...site, ...(typeof file === "string" ? { file } : {}), driver: "site" });
  } else if (driver !== undefined) add("workload", { ...rest, driver });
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
  } else if (isKnownPluginKind(row.kind, plugins)) {
    const plugin = pluginOfKind(row.kind, plugins);
    add(externalCapability(plugin), plugin === row.kind ? rest : { ...rest, type: row.kind });
  } else if (row.kind.includes(".") || row.kind === "admin" || row.kind === "page") {
    // A kind of kitshn 2 that the importer of an earlier v3 kept, such as `site.static`, `page`, or `admin` (`kitshn.admin`).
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

/** The key ops of the stores of schema 8. They acted on store cards only, so they leave the Wire that held them. */
const STORE_KEY_OPS: ReadonlySet<string> = new Set([
  "stores.read",
  "stores.inject",
  "stores.list",
  "stores.set",
  "stores.delete",
]);

/**
 * The ops of a Wire of schema 8 that stay on it: `endpoint` became `proxy`, and the key ops of the stores leave it
 * for Wires on the store cards themselves (`legacyStoreOps`). `stores.*` stays for the env ops of the apps.
 */
export function convertLegacyOps(ops: readonly string[]): string[] {
  const out = ops.flatMap((op): string[] => {
    if (STORE_KEY_OPS.has(op)) return [];
    if (op === "endpoint.proxy") return ["proxy.call"];
    return op.startsWith("endpoint.") ? [`proxy.${op.slice("endpoint.".length)}`] : [op];
  });
  return [...new Set(out)];
}

/**
 * What a Wire of schema 8 let its holder do with the keys of one store card, as the ops of a `control` Wire of schema
 * 9 on that card; empty for nothing beyond what the Wire still gives. Schema 8 read keys at `use` (`stores.read`,
 * `stores.inject`), listed key names (and the values of a value store) at `view` (`stores.list`), and wrote them at
 * `control`. A full `control` Wire keeps all of it.
 */
export function legacyStoreOps(level: Level, ops: readonly string[] | null, storeKind: string): string[] {
  if (level === "control" && ops === null) return [];
  const covers = (op: string) => ops === null || ops.some((pattern) => opPatternCovers(pattern, op));
  const secret = storeKind === "secret-store";
  const out: string[] = [];
  if (atLeast(level, "use") && (covers("stores.read") || covers("stores.inject")))
    out.push(secret ? SECRETS_READ_ALL : VALUES_READ_ALL);
  if (covers("stores.list")) out.push(secret ? "secrets.list" : VALUES_READ_ALL);
  if (level === "control" && covers("stores.set")) out.push(secret ? "secrets.set" : "values.set");
  if (level === "control" && covers("stores.delete")) out.push(secret ? "secrets.delete" : "values.delete");
  return [...new Set(out)];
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
