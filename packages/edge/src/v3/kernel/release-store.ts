import { canonicalJson, compileAccess, type CardId, type Graph, type SiteReleaseState } from "@kitshn/core";
import { routesSite, lanCardsOf, type Plan } from "../reconcile/plan.ts";

export function routeEvidence(graph: Graph, id: CardId, now: number) {
  const card = graph.cards.get(id)!;
  return canonicalJson({
    workload: card.capabilities.workload?.version,
    data: card.capabilities.data?.version,
    access: compileAccess(graph, id, now),
  });
}

/** The pointer and the command outcome change in the same transaction as the workload and data capabilities. */
export function initReleases(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS site_releases (
    revision TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    caller TEXT NOT NULL, request_id TEXT NOT NULL, manifest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('staging','activating','routing','cleanup','confirmed')),
    current INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL, files TEXT, activated TEXT, socket TEXT, routed_at INTEGER,data_ready INTEGER NOT NULL DEFAULT 0,
    UNIQUE(caller,card_id,request_id)
  )`);
  sql.exec("CREATE TABLE IF NOT EXISTS site_heads(card_id TEXT PRIMARY KEY, revision TEXT NOT NULL)");
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS site_current ON site_releases(card_id) WHERE current=1");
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

/** Snapshot before the provider call. A late observation cannot confirm another release on the same hostname. */
export function pendingSiteRoutes(sql: SqlStorage) {
  return sql
    .exec<Pick<ReleaseRow, "revision" | "card_id" | "plan" | "socket">>(
      "SELECT revision,card_id,plan,socket FROM site_releases WHERE current=1 AND data_ready=1 AND state IN ('routing','cleanup')",
    )
    .toArray();
}

export function observeSiteRoutes(
  sql: SqlStorage,
  pending: ReturnType<typeof pendingSiteRoutes>,
  graph: Graph,
  plan: Plan,
  edgeScript: string,
  now: number,
  settled: boolean,
) {
  for (const row of pending) {
    const { hostnames, retire } = JSON.parse(row.plan) as { hostnames: string[]; retire: unknown };
    const card = graph.cards.get(row.card_id);
    const local = retire === null && (!hostnames.length || lanCardsOf(graph).has(row.card_id));
    const verified =
      card && (local || (settled && routesSite(plan, row.card_id, hostnames, edgeScript, row.socket)));
    const evidence = verified ? routeEvidence(graph, row.card_id, now) : null;
    sql.exec(
      "UPDATE site_releases SET routed_at=CASE WHEN activated=? THEN ? ELSE NULL END WHERE revision=? AND current=1 AND state IN ('routing','cleanup') AND (routed_at IS NULL OR routed_at<=?)",
      evidence,
      now,
      row.revision,
      now,
    );
  }
}

// Reserve the address of a new Site without exposing legacy objects that share its card id.
export const reserveSite = (sql: SqlStorage, cardId: CardId) => {
  sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES (?, '')", cardId);
};
