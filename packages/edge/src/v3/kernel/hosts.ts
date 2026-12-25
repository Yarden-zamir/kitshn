// The hostnames that cards hold: in their body, or as a tunnel exposure that the daemon of their place reported
// (connect.ts). Every comparison uses lowercase, as DNS does, so `App.example.com` cannot pass as a second hostname.
import { workloadDriver, cardHostnames, isIncluded, runsOn, type CardId, type Graph } from "@kitshn/core";
import { Schema } from "effect";
import { Service } from "../../../../daemon/src/v3/protocol.ts";
import { CardIdSchema } from "../plugins/contract.ts";
import { openLooks } from "./looks.ts";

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

/** The domain that Cloudflare gives the account: from the address of the map, else as long as a page has an address in it. */
export function includedZone(sql: SqlStorage, fromMap: string | null): Zone[] {
  const page = () =>
    sql.exec<{ key: string }>("SELECT key FROM cf_objects WHERE kind='page_worker' LIMIT 1").toArray()[0]
      ?.key;
  const name = fromMap ?? page()?.replace(/^[^.]+\./, "");
  // It has no zone at Cloudflare, so no call ever sends this id.
  return name === undefined ? [] : [{ name, id: "included" }];
}

/** Why nothing can have this address in the included domain, or null. `edge`: it is for a page that kitshn serves itself. */
export function includedRefusal(host: string, edge: boolean): string | null {
  if (!isIncluded(host)) return null;
  const domain = host.split(".").slice(-3).join(".");
  if (!edge)
    return `Only a page can have an address in ${domain}. An app, a Worker of your own or anything on a machine needs a domain of yours.`;
  // kitshn names its own Workers so.
  if (/^kitshn(?:-|\.)/.test(host)) return `${host} is a name of kitshn itself. Choose another one.`;
  return host.split(".").length === 4 ? null : `Use one name before ${domain}, such as report.${domain}.`;
}

export const exposureScopeKey = (placeId: CardId, plugin: string): string => `${placeId}/${plugin}`;

/** A tunnel exposure that the daemon of a place reported and the Worker accepted (`acceptExposures`). */
const DaemonTunnel = Schema.Struct({
  cardId: CardIdSchema,
  hostname: Schema.String,
  service: Service,
  siteSocket: Schema.optionalKey(Schema.String),
  approved: Schema.optionalKey(Schema.String),
});
export type DaemonTunnel = typeof DaemonTunnel.Type;
export const ingressOf = (service: Service) =>
  service.kind === "port" ? "http://localhost:" + service.port : "unix:" + service.path;

export const decodeTunnels = Schema.decodeUnknownSync(Schema.Array(DaemonTunnel));

/**
 * Reads all stored daemon exposure rows for live placed cards, by place and then by plugin.
 */
function rawDaemonTunnels(
  sql: SqlStorage,
  graph: Graph,
): Array<DaemonTunnel & { readonly placeId: CardId; readonly plugin: string }> {
  const rows = sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? ORDER BY scope_key",
      DAEMON_EXPOSURES_KIND,
    )
    .toArray()
    .map(({ scope_key: key, blob }) => {
      const slash = key.indexOf("/");
      return { placeId: key.slice(0, slash) as CardId, plugin: key.slice(slash + 1), blob };
    })
    .sort((a, b) =>
      a.placeId !== b.placeId ? (a.placeId < b.placeId ? -1 : 1) : a.plugin.localeCompare(b.plugin),
    );
  let open: ReadonlySet<string> | undefined;
  // Its approvals are over, or nobody knows them any more. A machine that comes back opens nothing with it.
  const over = (approved: string) =>
    !(open ??= new Set(openLooks(sql, Date.now()).map(({ id }) => id))).has(approved);
  return rows.flatMap(({ placeId, plugin, blob }) =>
    decodeTunnels(JSON.parse(new TextDecoder().decode(blob)))
      .filter((tunnel) => {
        if (tunnel.approved !== undefined && over(tunnel.approved)) return false;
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
 * that went away or moved to another place loses its exposure at once, before its daemon reports again.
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

export { cardHostnames, configHostnames } from "@kitshn/core";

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
  return claimsOf(
    graph,
    rawDaemonTunnels(sql, graph).filter(
      (tunnel) =>
        exceptPlace === null ||
        tunnel.placeId !== exceptPlace ||
        (exceptPlugin !== undefined && tunnel.plugin !== exceptPlugin),
    ),
  );
}

/** Use the same exposure snapshot as reach when no plugin is being replaced. */
export function claimsOf(graph: Graph, tunnels: readonly DaemonTunnel[]) {
  const claimed = new Map<string, CardId>();
  for (const card of graph.cards.values())
    for (const hostname of cardHostnames(card)) if (!claimed.has(hostname)) claimed.set(hostname, card.id);
  for (const tunnel of tunnels) {
    if (!claimed.has(tunnel.hostname)) claimed.set(tunnel.hostname, tunnel.cardId);
  }
  return claimed;
}
