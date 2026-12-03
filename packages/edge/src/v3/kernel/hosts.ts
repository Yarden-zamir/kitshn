// The hostnames that cards hold: in their body, or as a tunnel exposure that the daemon of their place reported
// (connect.ts). Every comparison uses lowercase, as DNS does, so `App.example.com` cannot pass as a second hostname.
import type { CardId, Graph } from "@kitshn/core";
import { Schema } from "effect";
import { Service } from "../../../../daemon/src/v3/protocol.ts";
import { CardIdSchema } from "../plugins/contract.ts";

/** Capability 3: the `plugin_kv` kind of the tunnel exposures that a daemon reported. The scope key is `<placeId>`. */
export const DAEMON_EXPOSURES_KIND = "daemon-exposures";

/** A tunnel exposure that the daemon of a place reported and the Worker accepted (`acceptExposures`). */
const DaemonTunnel = Schema.Struct({
  cardId: CardIdSchema,
  hostname: Schema.String,
  service: Service,
  /** K-1105: a dev server gets the Host header `localhost`. */
  httpHostHeader: Schema.optionalKey(Schema.Literal("localhost")),
});
export type DaemonTunnel = typeof DaemonTunnel.Type;
export const decodeTunnels = Schema.decodeUnknownSync(Schema.Array(DaemonTunnel));

/**
 * The tunnel exposures that daemons reported, of the cards that still run on the place that reported them. A card
 * that went away or moved to another place loses its exposure at once, before its daemon reports again.
 */
export function daemonTunnels(
  sql: SqlStorage,
  graph: Graph,
): Array<DaemonTunnel & { readonly placeId: CardId }> {
  return sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? ORDER BY scope_key",
      DAEMON_EXPOSURES_KIND,
    )
    .toArray()
    .flatMap((row) =>
      decodeTunnels(JSON.parse(new TextDecoder().decode(row.blob)))
        .filter((tunnel) => graph.cards.get(tunnel.cardId)?.placeId === row.scope_key)
        .map((tunnel) => ({
          ...tunnel,
          hostname: tunnel.hostname.toLowerCase(),
          placeId: row.scope_key as CardId,
        })),
    );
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
export function cardHostnames(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const v2 = isRecord(body["v2"]) ? body["v2"]["addresses"] : undefined;
  const all = [body["hostname"], body["hostnames"], body["address"], v2].flatMap(texts);
  return [...new Set(all.flatMap((text) => hostOf(text) ?? []))];
}

/**
 * The hostnames that cards hold, and the card of each: every card body, then the daemon exposures of every place but
 * `exceptPlace` (whose new report replaces its old one). The first holder in that order keeps a hostname.
 */
export function claimedHostnames(
  sql: SqlStorage,
  graph: Graph,
  exceptPlace: CardId | null = null,
): Map<string, CardId> {
  const claimed = new Map<string, CardId>();
  for (const card of graph.cards.values())
    for (const hostname of cardHostnames(card.body))
      if (!claimed.has(hostname)) claimed.set(hostname, card.id);
  for (const tunnel of daemonTunnels(sql, graph))
    if (tunnel.placeId !== exceptPlace && !claimed.has(tunnel.hostname))
      claimed.set(tunnel.hostname, tunnel.cardId);
  return claimed;
}
