import { placementProblem, siteFile, workloadDriver, type CardId, type Placement } from "@kitshn/core/client";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { daemonTunnels } from "./hosts.ts";
import { readFingerprint } from "./drift.ts";

// Jobs expire after 30 days. Keep the successful machine separately from editable workload config.
const DEPLOY_PLACE = "deploy-place";
export function recordDeployment(sql: SqlStorage, job: store.Job) {
  if (!job.cardId || job.state !== "succeeded" || job.summary === "site.deploy_bundle") return;
  if (job.kind !== "deploy" && job.kind !== "rollback" && job.kind !== "teardown") return;
  const card = store.getCard(sql, job.cardId);
  if (!card || workloadDriver(card) !== "compose") return;
  if (job.kind === "teardown") store.deletePluginKv(sql, DEPLOY_PLACE, job.cardId);
  else if (job.placeId)
    store.putPluginKv(sql, DEPLOY_PLACE, job.cardId, new TextEncoder().encode(job.placeId).buffer);
}

type WorkloadCard = Pick<store.Card, "id" | "capabilities" | "placeId">;

/** Read recent jobs once per snapshot, including deploys from before durable placement records. */
export function placements(sql: SqlStorage, cards: readonly WorkloadCard[]): Map<string, Placement> {
  const results = new Map<string, Placement>();
  const busy = new Set<string>();
  const latest = new Map<string, string | null>();
  if (cards.some((card) => workloadDriver(card) === "compose")) {
    for (const job of sql.exec<{ card_id: string; place_id: string | null; kind: string; state: string }>(
      `SELECT card_id,place_id,kind,state FROM jobs WHERE kind IN ('deploy','rollback','teardown')
       AND summary IS NOT 'site.deploy_bundle' AND card_id IS NOT NULL
       AND state IN ('running','queued','succeeded') ORDER BY COALESCE(ended_at,created_at) DESC,id DESC`,
    )) {
      if (job.state !== "succeeded") busy.add(job.card_id);
      else if (!latest.has(job.card_id))
        latest.set(job.card_id, job.kind === "teardown" ? null : job.place_id);
    }
  }
  for (const card of cards) {
    const driver = workloadDriver(card);
    const id = card.id;
    if (driver === "compose") {
      const saved = latest.has(id) ? null : store.getPluginKv(sql, DEPLOY_PLACE, id);
      const lastDeploy = latest.get(id) ?? (saved ? new TextDecoder().decode(saved) : null);
      const config = card.capabilities.workload?.config;
      const deployed =
        lastDeploy !== null ||
        config?.["deploy"] != null ||
        config?.["configDrift"] != null ||
        readFingerprint(sql, id as CardId) !== null;
      if (deployed || busy.has(id)) results.set(id, { lastDeploy, deployed, busy: busy.has(id) });
    } else if (driver === "site") {
      const rows = sql
        .exec<{ current: number; state: string; place: string | null }>(
          `SELECT current,state,CASE WHEN json_valid(plan) THEN json_extract(plan,'$.placeId') END AS place
        FROM site_releases WHERE card_id=? AND (current=1 OR state IN ('staging','activating'))
        AND (current=1 OR NOT json_valid(plan) OR json_extract(plan,'$.cancelled') IS NULL)`,
          id,
        )
        .toArray();
      const current = rows.find((row) => row.current);
      const deployed = !!current || siteFile(card) !== null;
      if (rows.length || deployed)
        results.set(id, {
          lastDeploy: typeof current?.place === "string" ? current.place : null,
          deployed,
          busy: rows.some((row) => row.state !== "confirmed"),
        });
    }
  }
  // A place change immediately drops accepted routes, even for legacy workloads without a release record.
  const visible = new Set(cards.map((card) => card.id));
  for (const { cardId } of daemonTunnels(sql, loadGraph(sql))) {
    if (!visible.has(cardId) || results.has(cardId)) continue;
    results.set(cardId, { lastDeploy: null, deployed: false, busy: false, tunnelReported: true });
  }
  return results;
}

export function moveProblem(sql: SqlStorage, card: WorkloadCard, target: string | null) {
  if (card.placeId === target) return null;
  if (card.capabilities.data)
    return "Copy out the Active Site data with site.export on the edge or a machine backup and remove the data before changing place.";
  const placement = placements(sql, [card]).get(card.id);
  return placement ? placementProblem(placement, target) : null;
}
