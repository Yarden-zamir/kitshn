import {
  PLACE_EDGE_ID,
  canonicalJson,
  compileAccess,
  workloadIngress,
  cardTarget,
  effectiveAudience,
  type CardId,
  type Graph,
  type SiteReleaseState,
} from "@kitshn/core";
import { createHash } from "node:crypto";
import { loadGraph } from "./graph.ts";
import { ingressOf, type daemonTunnels } from "./hosts.ts";
import { routesSite, lanCardsOf, type Plan } from "../reconcile/plan.ts";

export function routeEvidence(graph: Graph, id: CardId, now: number, reviewed = false) {
  const card = graph.cards.get(id)!;
  const place = card.placeId && graph.cards.get(card.placeId);
  return canonicalJson({
    placeId: card.placeId,
    ingress: place ? workloadIngress(graph, card) : null,
    workload: card.capabilities.workload?.version,
    data: card.capabilities.data?.version,
    // A reviewed Wire can change without changing the compiled login policy.
    ...(reviewed
      ? {
          audience: createHash("sha256")
            .update(canonicalJson(effectiveAudience(graph, cardTarget(id), now)))
            .digest("hex"),
        }
      : {}),
    access: compileAccess(graph, id, now),
  });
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

export const revisionPrefix = (cardId: string, revision: string) => `site-releases/${cardId}/${revision}/`;

export const activeSiteRevision = (sql: SqlStorage, cardId: string) =>
  sql.exec<{ revision: string }>("SELECT revision FROM site_heads WHERE card_id=?", cardId).toArray()[0]
    ?.revision ?? null;

/** Only the current revision can resume its retirement. Keep it current until that work succeeds. */
export const hasPendingRetirement = (sql: SqlStorage, cardId: string) =>
  sql
    .exec(
      "SELECT 1 FROM site_releases WHERE card_id=? AND current=1 AND state!='confirmed' AND json_extract(plan, '$.retire') IS NOT NULL",
      cardId,
    )
    .toArray().length > 0;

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
) {
  let confirmed = false;
  const fresh = pending.length ? loadGraph(sql) : null;
  for (const row of pending) {
    const { hostnames, retire, tunnelId, placeId, managesData, automatic, reviewed } = JSON.parse(
      row.plan,
    ) as {
      automatic?: unknown;
      reviewed?: boolean;
      hostnames: string[];
      placeId: CardId;
      managesData: boolean;
      retire: unknown;
      tunnelId: string | null;
    };
    if (automatic && !hostnames.length) continue;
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
    const observed = verified ? routeEvidence(graph, row.card_id, now, reviewed) : null;
    const evidence =
      observed &&
      fresh?.cards.has(row.card_id) &&
      routeEvidence(fresh, row.card_id, Date.now(), reviewed) === observed
        ? observed
        : null;
    // A provider reply can arrive after a Wire edit. Never confirm the old audience.
    if (
      evidence &&
      hostnames.length &&
      !automatic &&
      !retire &&
      !managesData &&
      placeId === PLACE_EDGE_ID &&
      fresh?.cards.get(row.card_id)?.placeId === PLACE_EDGE_ID &&
      activeSiteRevision(sql, row.card_id) === row.revision
    ) {
      if (
        sql.exec(
          // A later Wire change is safe only after the current access plan was verified.
          // Keep the activation fence on workload, data, placement and ingress.
          "UPDATE site_releases SET state='confirmed',routed_at=?,activated=? WHERE revision=? AND current=1 AND state='routing' AND json_remove(activated,'$.access','$.audience')=json_remove(?,'$.access','$.audience') AND (routed_at IS NULL OR routed_at<=?)",
          now,
          evidence,
          row.revision,
          evidence,
          now,
        ).rowsWritten
      )
        confirmed = true;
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

// Reserve the address of a new Site without exposing legacy objects that share its card id.
export const reserveSite = (sql: SqlStorage, cardId: CardId) => {
  sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES (?, '')", cardId);
};
