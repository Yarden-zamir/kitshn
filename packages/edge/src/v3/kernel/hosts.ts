// The hostnames that cards hold: in their body, or as a tunnel exposure that the daemon of their place reported
// (connect.ts). Every comparison uses lowercase, as DNS does, so `App.example.com` cannot pass as a second hostname.
import {
  workloadDriver,
  addressConfigs,
  runsOn,
  type CardCapabilities,
  type CardId,
  type Graph,
} from "@kitshn/core";
import { Schema } from "effect";
import { Service } from "../../../../daemon/src/v3/protocol.ts";
import { CardIdSchema } from "../plugins/contract.ts";

/** Capability 3: the `plugin_kv` kind of the tunnel exposures that a daemon reported. Scope key: `<placeId>/<plugin>`. */
export const DAEMON_EXPOSURES_KIND = "daemon-exposures";

/** One Cloudflare DNS zone that kitshn publishes on (K-1111, K-817). */
export interface Zone {
  readonly name: string;
  readonly id: string;
}

/**
 * K-1111, K-817: parses `KITSHN_ZONES` JSON (`{"extra.com":"zone-id"}`), excluding the primary zone. A broken value
 * logs and returns an empty list so the primary zone keeps working.
 */
export function parseExtraZones(primaryZone: string, extraJson: string | undefined): Zone[] {
  if (!extraJson) return [];
  const main = primaryZone.trim().toLowerCase();
  try {
    const parsed: unknown = JSON.parse(extraJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("KITSHN_ZONES is not a JSON object");
    const zones: Zone[] = [];
    for (const [rawName, rawId] of Object.entries(parsed)) {
      const name = rawName.trim().toLowerCase();
      if (typeof rawId !== "string" || rawId === "" || name === "")
        throw new Error(`KITSHN_ZONES has an invalid entry for ${rawName}`);
      if (name !== main) zones.push({ name, id: rawId });
    }
    return zones;
  } catch (error) {
    console.error(`v3 cannot read KITSHN_ZONES (K-1111): ${String(error)}`);
    return [];
  }
}

/** Returns the Cloudflare zone id for `hostname`, matching the longest extra zone first or falling back to `primaryZoneId`. */
export function zoneIdForHost(
  hostname: string,
  primaryZoneId: string,
  extraZones: readonly Zone[] = [],
): string {
  const host = hostname.toLowerCase();
  for (const zone of [...extraZones].sort((a, b) => b.name.length - a.name.length)) {
    const name = zone.name.toLowerCase();
    if (host === name || host.endsWith(`.${name}`)) return zone.id;
  }
  return primaryZoneId;
}

export const exposureScopeKey = (placeId: CardId, plugin: string): string => `${placeId}/${plugin}`;

/**
 * The place and plugin of a scope key, or null for a flat `<placeId>` row that a daemon from before per-plugin buckets
 * (#355) wrote: no daemon that connects now reports one, so its hostnames are free.
 */
function scopePlace(scopeKey: string): { readonly placeId: CardId; readonly plugin: string } | null {
  const slash = scopeKey.indexOf("/");
  return slash < 0
    ? null
    : { placeId: scopeKey.slice(0, slash) as CardId, plugin: scopeKey.slice(slash + 1) };
}

/** A tunnel exposure that the daemon of a place reported and the Worker accepted (`acceptExposures`). */
const DaemonTunnel = Schema.Struct({
  cardId: CardIdSchema,
  hostname: Schema.String,
  service: Service,
  siteSocket: Schema.optionalKey(Schema.String),
  /** K-1105: a dev server gets the Host header `localhost`. */
  httpHostHeader: Schema.optionalKey(Schema.Literal("localhost")),
});
export type DaemonTunnel = typeof DaemonTunnel.Type;
export const ingressOf = (service: Service) =>
  service.kind === "port" ? "http://localhost:" + service.port : "unix:" + service.path;

export const decodeTunnels = Schema.decodeUnknownSync(Schema.Array(DaemonTunnel));

/**
 * Reads all stored daemon exposure rows for live placed cards, sorted so named plugin buckets come before `"legacy"`.
 */
function rawDaemonTunnels(
  sql: SqlStorage,
  graph: Graph,
): Array<DaemonTunnel & { readonly placeId: CardId; readonly plugin: string }> {
  const rank = (plugin: string) => (plugin === "legacy" ? 1 : 0);
  const rows = sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? ORDER BY scope_key",
      DAEMON_EXPOSURES_KIND,
    )
    .toArray()
    .flatMap((row) => {
      const scope = scopePlace(row.scope_key);
      return scope === null ? [] : [{ ...scope, blob: row.blob }];
    })
    .sort((a, b) =>
      a.placeId !== b.placeId
        ? a.placeId < b.placeId
          ? -1
          : 1
        : rank(a.plugin) - rank(b.plugin) || a.plugin.localeCompare(b.plugin),
    );
  return rows.flatMap(({ placeId, plugin, blob }) =>
    decodeTunnels(JSON.parse(new TextDecoder().decode(blob)))
      .filter((tunnel) => {
        if (!runsOn(graph, tunnel.cardId, placeId)) return false;
        // During a move both plugins can report the same card. Only its current driver owns this route.
        const card = graph.cards.get(tunnel.cardId);
        const driver = card && workloadDriver(card);
        return !(plugin === "compose" && driver === "site") && !(plugin === "site" && driver === "compose");
      })
      .map((tunnel) => ({
        ...tunnel,
        hostname: tunnel.hostname.toLowerCase(),
        placeId,
        plugin,
      })),
  );
}

export function pluginOwnsTunnel(
  sql: SqlStorage,
  graph: Graph,
  hostname: string,
  cardId: CardId,
  placeId: CardId,
  plugin: string,
) {
  const tunnel = rawDaemonTunnels(sql, graph).find((row) => row.hostname === hostname);
  return tunnel?.cardId === cardId && tunnel.placeId === placeId && tunnel.plugin === plugin;
}

/**
 * The tunnel exposures that daemons reported, of the cards that still run on the place that reported them. A card
 * that went away or moved to another place loses its exposure at once, before its daemon reports again. Per-plugin
 * buckets take precedence over `"legacy"` when hostnames overlap.
 */
export function daemonTunnels(
  sql: SqlStorage,
  graph: Graph,
): Array<DaemonTunnel & { readonly placeId: CardId }> {
  const seen = new Set<string>();
  const result: Array<DaemonTunnel & { readonly placeId: CardId }> = [];
  for (const { plugin: _, ...tunnel } of rawDaemonTunnels(sql, graph)) {
    if (seen.has(tunnel.hostname)) continue;
    seen.add(tunnel.hostname);
    result.push(tunnel);
  }
  return result;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const texts = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.filter((each): each is string => typeof each === "string")
      : [];

/** The lowercase host of one address: the host of a URL, else the text itself. null for an empty text or a bad URL. */
function hostOf(text: string): string | null {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed.includes("://")) return trimmed === "" ? null : trimmed;
  return URL.canParse(trimmed) ? new URL(trimmed).hostname : null;
}

/** Every hostname that a card body names: `hostname`, `hostnames`, `address` and the v2 `addresses`, in lowercase. */
/** The hostnames that a card holds in the configs of its workload and external capabilities (`addressConfigs`). */
export const cardHostnames = (card: { readonly capabilities: CardCapabilities }): string[] => [
  ...new Set(addressConfigs(card).flatMap(configHostnames)),
];

/** The hostnames that one config names: `hostname`, `hostnames`, `address` and the kitshn 2 copy `v2.addresses`. */
export function configHostnames(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const v2 = isRecord(body["v2"]) ? body["v2"]["addresses"] : undefined;
  const all = [body["hostname"], body["hostnames"], body["address"], v2].flatMap(texts);
  return [...new Set(all.flatMap((text) => hostOf(text) ?? []))];
}

/**
 * The hostnames that cards hold, and the card of each: every card body, then the daemon exposures of every bucket
 * except `(exceptPlace, exceptPlugin)`, whose new report replaces its old one. The first holder keeps a hostname.
 */
export function claimedHostnames(
  sql: SqlStorage,
  graph: Graph,
  exceptPlace: CardId | null = null,
  exceptPlugin?: string,
): Map<string, CardId> {
  const claimed = new Map<string, CardId>();
  for (const card of graph.cards.values())
    for (const hostname of cardHostnames(card)) if (!claimed.has(hostname)) claimed.set(hostname, card.id);
  for (const tunnel of rawDaemonTunnels(sql, graph)) {
    const excluded =
      exceptPlace !== null &&
      tunnel.placeId === exceptPlace &&
      (exceptPlugin === undefined || tunnel.plugin === exceptPlugin);
    if (!excluded && !claimed.has(tunnel.hostname)) claimed.set(tunnel.hostname, tunnel.cardId);
  }
  return claimed;
}
