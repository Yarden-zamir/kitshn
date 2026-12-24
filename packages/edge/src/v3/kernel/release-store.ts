import {
  PLACE_EDGE_ID,
  canonicalJson,
  compileAccess,
  workloadIngress,
  type Card,
  type CardId,
  type Graph,
  type SiteReleaseState,
} from "@kitshn/core";
import type { KvKind } from "../db/moves.ts";
import { digest } from "../identity/session.ts";
import { currentProjection, type Projection } from "./external-projection.ts";
import { loadGraph } from "./graph.ts";
import { ingressOf, type daemonTunnels } from "./hosts.ts";
import { routesSite, lanCardsOf, type Plan } from "../reconcile/plan.ts";

export function routeEvidence(graph: Graph, id: CardId, now: number, projection?: Projection) {
  const card = graph.cards.get(id)!;
  const place = card.placeId && graph.cards.get(card.placeId);
  return canonicalJson({
    placeId: card.placeId,
    ingress: place ? workloadIngress(graph, card) : null,
    workload: card.capabilities.workload?.version,
    data: card.capabilities.data?.version,
    access: projection?.access(id, now, "off") ?? compileAccess(graph, id, now),
  });
}

interface RoutePlan {
  readonly hostnames: string[];
  readonly placeId: CardId;
  readonly managesData: boolean;
  readonly retire: unknown;
  readonly finishes?: boolean;
  readonly tunnelId: string | null;
}
const routePlan = (row: Pick<ReleaseRow, "plan">) => JSON.parse(row.plan) as RoutePlan;
/** New files alone. Whoever else gets access before the address is confirmed sees the same files a moment later. */
const takesNewAccess = ({ hostnames, retire, finishes, managesData, placeId }: RoutePlan) =>
  hostnames.length > 0 && !retire && !finishes && !managesData && placeId === PLACE_EDGE_ID;

/**
 * Whether a live version still has the route that it went live on. Until its address is confirmed, somebody may share it:
 * `observeSiteRoutes` confirms it once the new access is in place.
 */
export function keepsRoute(sql: SqlStorage, graph: Graph, row: ReleaseRow, now: number) {
  const evidence = routeEvidence(graph, row.card_id, now);
  if (evidence === row.activated) return true;
  if (row.state !== "routing" || !takesNewAccess(routePlan(row))) return false;
  return (
    sql
      .exec(
        "SELECT 1 WHERE json_valid(?1) AND json_remove(?1,'$.access')=json_remove(?2,'$.access')",
        row.activated,
        evidence,
      )
      .toArray().length > 0
  );
}

export type ReleaseRow = {
  revision: string;
  card_id: CardId;
  caller: string;
  request_id: string;
  manifest: string;
  state: SiteReleaseState;
  current: number;
  plan: string;
  files: string | null;
  activated: string | null;
  socket: string | null;
  routed_at: number | null;
  data_ready: number;
};

const REVISION = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d{3})-[0-9a-f]{22}$/;
/** The time in a revision. NaN for a name that kitshn did not make. */
export const stagedAt = (revision: string) =>
  REVISION.test(revision) ? Date.parse(revision.replace(REVISION, "$1-$2-$3T$4:$5:$6.$7Z")) : NaN;
/** Until when a release that started on an approval can go live. The same call goes on until then. */
export const startEnds = (revision: string) => stagedAt(revision) + 24 * 60 * 60 * 1000;

/**
 * A move to a machine that did not finish. The Site works at Cloudflare as before. The same deploy goes on with it for a
 * day, and nothing else waits for it.
 */
export const FAILED_MOVE = `state='activating' AND current=0 AND json_extract(plan,'$.retire.kind') IS 'site'
  AND json_extract(plan,'$.until') IS NULL`;

export const revisionPrefix = (cardId: string, revision: string) => `site-releases/${cardId}/${revision}/`;

export const PRUNE_KIND = "site-prune" satisfies KvKind;
/** A Worker remembers the version of an address for five seconds. Its files stay well past that. */
export const VIEW_MS = 60 * 1000;
/** Asks for a pass over the older versions of a Site (site-prune.ts), unless an earlier one is due. */
export const pruneAt = (sql: SqlStorage, cardId: string, at: number) =>
  sql.exec(
    `INSERT INTO plugin_kv(plugin_kind,scope_key,blob) VALUES(?,?,CAST(? AS BLOB)) ON CONFLICT DO UPDATE
     SET blob=excluded.blob WHERE CAST(CAST(blob AS TEXT) AS INTEGER)>CAST(CAST(excluded.blob AS TEXT) AS INTEGER)`,
    PRUNE_KIND,
    cardId,
    String(at),
  );

export const activeSiteRevision = (sql: SqlStorage, cardId: string) =>
  sql.exec<{ revision: string }>("SELECT revision FROM site_heads WHERE card_id=?", cardId).toArray()[0]
    ?.revision ?? null;

/** What a deploy to a Site that kitshn hosts replaces. */
export const siteState = (sql: SqlStorage, card: Card) =>
  digest(
    canonicalJson([
      card.placeId,
      card.roomId,
      card.capabilities.workload ?? null,
      card.capabilities.data ?? null,
      activeSiteRevision(sql, card.id),
    ]),
  );

/**
 * The moves of a Card whose app from before is still there, also when a newer version is live. Each names what its own
 * approval covers. A machine that left the map took its app along.
 */
export const openMoves = (sql: SqlStorage, cardId: string) =>
  sql
    .exec<ReleaseRow>(
      `SELECT * FROM site_releases WHERE card_id=? AND state IN ('routing','cleanup')
        AND json_extract(plan,'$.retire') IS NOT NULL
        AND ifnull(json_extract(plan,'$.retire.placeId') IN (SELECT id FROM cards), 1) ORDER BY revision`,
      cardId,
    )
    .toArray();
export const hasPendingRetirement = (sql: SqlStorage, cardId: string) => openMoves(sql, cardId).length > 0;

/** Snapshot before the provider call. A late observation cannot confirm another release on the same hostname. */
export function pendingSiteRoutes(sql: SqlStorage) {
  return sql
    .exec<Pick<ReleaseRow, "revision" | "card_id" | "plan" | "socket">>(
      "SELECT revision,card_id,plan,socket FROM site_releases WHERE current=1 AND data_ready=1 AND state IN ('routing','cleanup')",
    )
    .toArray();
}

/** All addresses must reach the same Site socket through the daemon's access gate. */
export function siteIngress(
  reports: ReturnType<typeof daemonTunnels>,
  cardId: CardId,
  socket: string,
  hostnames: readonly string[],
) {
  const own = reports.filter((item) => item.cardId === cardId);
  const first = own[0];
  if (!first) return null;
  const endpoint = ingressOf(first.service);
  return hostnames.every((host) => {
    const route = own.find((item) => item.hostname === host) ?? first;
    return (
      route.service.kind === "port" && route.siteSocket === socket && ingressOf(route.service) === endpoint
    );
  })
    ? endpoint
    : null;
}

export function observeSiteRoutes(
  sql: SqlStorage,
  pending: ReturnType<typeof pendingSiteRoutes>,
  reports: ReturnType<typeof daemonTunnels>,
  graph: Graph,
  plan: Plan,
  edgeScript: string,
  now: number,
  settled: (hosts: readonly string[]) => boolean,
  projection?: Projection,
) {
  let confirmed = false;
  if (!pending.length) return false;
  const current = currentProjection(sql);
  const fresh = current?.facts ?? loadGraph(sql);
  for (const row of pending) {
    const own = routePlan(row);
    const { hostnames, retire, tunnelId } = own;
    const card = graph.cards.get(row.card_id);
    const local = retire === null && (!hostnames.length || lanCardsOf(graph).has(row.card_id));
    // routesSite checks the socket and DNS agree. The matching tunnel must also be the approved one.
    const approvedTunnel =
      row.socket === null ||
      (tunnelId !== null &&
        hostnames.every((host) =>
          plan.objects.some(
            (item) =>
              item.kind === "dns" &&
              item.key === host &&
              item.body.content === tunnelId + ".cfargotunnel.com",
          ),
        ));
    const endpoint = row.socket === null ? null : siteIngress(reports, row.card_id, row.socket, hostnames);
    const verified =
      card &&
      !plan.heldCards.has(row.card_id) &&
      (local ||
        (settled(hostnames) &&
          approvedTunnel &&
          (row.socket === null || endpoint !== null) &&
          routesSite(plan, row.card_id, hostnames, edgeScript, endpoint)));
    const observed = verified ? routeEvidence(graph, row.card_id, now, projection) : null;
    const evidence =
      observed &&
      fresh.cards.has(row.card_id) &&
      routeEvidence(fresh, row.card_id, Date.now(), current) === observed
        ? observed
        : null;
    // A provider reply can arrive after a Wire edit. Never confirm the old audience.
    if (
      evidence &&
      takesNewAccess(own) &&
      fresh.cards.get(row.card_id)?.placeId === PLACE_EDGE_ID &&
      activeSiteRevision(sql, row.card_id) === row.revision
    ) {
      if (
        sql.exec(
          // A later Wire change is safe only after the current access plan was verified.
          // Keep the activation fence on workload, data, placement and ingress.
          "UPDATE site_releases SET state='confirmed',routed_at=?,activated=? WHERE revision=? AND current=1 AND state='routing' AND json_remove(activated,'$.access')=json_remove(?,'$.access') AND (routed_at IS NULL OR routed_at<=?)",
          now,
          evidence,
          row.revision,
          evidence,
          now,
        ).rowsWritten
      ) {
        confirmed = true;
        pruneAt(sql, row.card_id, now + VIEW_MS);
      }
      continue;
    }
    sql.exec(
      "UPDATE site_releases SET plan=json_set(plan, '$.routedService', ?), routed_at=CASE WHEN activated=? THEN ? ELSE NULL END WHERE revision=? AND current=1 AND state IN ('routing','cleanup') AND (routed_at IS NULL OR routed_at<=?)",
      endpoint,
      evidence,
      now,
      row.revision,
      now,
    );
  }
  return confirmed;
}

/** `''` in `site_heads` means that no file arrived yet. The first release ends it. */
export const isEmptySite = (sql: SqlStorage, cardId: string) => activeSiteRevision(sql, cardId) === "";

/** The live version of each Site, `''` for one without a file. A rollback on a machine changes nothing here. */
export const siteHeads = (sql: SqlStorage): ReadonlyMap<string, string> =>
  new Map(
    sql
      .exec<{ card_id: string; revision: string }>("SELECT card_id,revision FROM site_heads")
      .toArray()
      .map((row) => [row.card_id, row.revision]),
  );

// Reserve the address of a new Site without exposing legacy objects that share its card id.
export const reserveSite = (sql: SqlStorage, cardId: CardId) => {
  sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES (?, '')", cardId);
};
