import {
  PLACE_EDGE_ID,
  placementProblem,
  siteFile,
  workloadDriver,
  type CardId,
  type Placement,
} from "@kitshn/core/client";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { daemonTunnels } from "./hosts.ts";
import { readFingerprint } from "./drift.ts";

// Jobs expire after 30 days. Keep the successful machine separately from editable workload config.
const DEPLOY_PLACE = "deploy-place";

/** A successful remove on a different machine says nothing about the deployed release. */
export function teardownProblem(
  sql: SqlStorage,
  id: string,
  place: string | null,
  completing?: string,
  removedRelease?: unknown,
) {
  const card = store.getCard(sql, id);
  if (!card || workloadDriver(card) !== "compose") return null;
  const evidence = placements(sql, [card], completing).get(id);
  // Older deployments can predate the durable record and outlive Job retention. Allow an
  // authorized removal at the configured place, but a no-op there cannot erase unknown evidence.
  if (evidence?.deployed && !evidence.lastDeploy) {
    if (!place || place !== card.placeId) return "Cleanup must run at the configured place.";
    if (completing === undefined) return null;
    const deploy = card.capabilities.workload?.config["deploy"];
    if (
      typeof removedRelease === "string" &&
      removedRelease.length > 0 &&
      deploy &&
      typeof deploy === "object" &&
      "activeRelease" in deploy &&
      deploy.activeRelease === removedRelease
    )
      return null;
    return "Cleanup ran on the configured machine, but Kitshn could not match the release. The deployment record remains. Verify the original machine before redeploying and removing the app again.";
  }
  if (evidence?.deployed && (!place || evidence.lastDeploy !== place))
    return "Cannot verify a Compose deployment on this machine. Restore the recorded place before removing it.";
  return null;
}

export function recordDeployment(sql: SqlStorage, job: store.Job) {
  if (!job.cardId || job.state !== "succeeded" || job.summary === "site.deploy_bundle") return;
  if (job.kind !== "deploy" && job.kind !== "rollback" && job.kind !== "teardown") return;
  const card = store.getCard(sql, job.cardId);
  if (!card || workloadDriver(card) !== "compose") return;
  if (job.kind === "teardown") {
    const progress = job.progress;
    const removed =
      progress && typeof progress === "object" && "removedRelease" in progress
        ? progress.removedRelease
        : null;
    if (teardownProblem(sql, job.cardId, job.placeId, job.id, removed)) return false;
    store.deletePluginKv(sql, DEPLOY_PLACE, job.cardId);
  } else if (job.placeId)
    store.putPluginKv(sql, DEPLOY_PLACE, job.cardId, new TextEncoder().encode(job.placeId).buffer);
}

type WorkloadCard = Pick<store.Card, "id" | "capabilities" | "placeId">;

/** Read recent jobs once per snapshot, including deploys from before durable placement records. */
export function placements(
  sql: SqlStorage,
  cards: readonly WorkloadCard[],
  excludeJob?: string,
): Map<string, Placement> {
  const results = new Map<string, Placement>();
  const busy = new Set<string>();
  const latest = new Map<string, string | null>();
  if (cards.some((card) => workloadDriver(card) === "compose")) {
    for (const job of sql.exec<{
      id: string;
      card_id: string;
      place_id: string | null;
      kind: string;
      state: string;
    }>(
      `SELECT id,card_id,place_id,kind,state FROM jobs WHERE kind IN ('deploy','rollback','teardown')
       AND summary IS NOT 'site.deploy_bundle' AND card_id IS NOT NULL
       AND state IN ('running','queued','succeeded') ORDER BY COALESCE(ended_at,created_at) ASC,rowid ASC`,
    )) {
      if (job.id === excludeJob) continue;
      if (job.state !== "succeeded") busy.add(job.card_id);
      else if (job.kind !== "teardown") latest.set(job.card_id, job.place_id);
      else if (job.place_id && latest.get(job.card_id) === job.place_id) latest.delete(job.card_id);
    }
  }
  for (const card of cards) {
    const driver = workloadDriver(card);
    const id = card.id;
    if (driver === "compose") {
      const saved = store.getPluginKv(sql, DEPLOY_PLACE, id);
      const lastDeploy = saved ? new TextDecoder().decode(saved) : (latest.get(id) ?? null);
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
        FROM site_releases WHERE card_id=? AND (current=1 OR state='activating')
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

export type CheckSiteFiles = (id: CardId) => Promise<() => boolean>;

// Legacy files.publish Sites have no SQLite inventory. List before the rule and
// validate the result after authorization, in the same turn as the place write.
export async function checkSiteMoves(
  sql: SqlStorage,
  check: CheckSiteFiles | undefined,
  moves: readonly [string, string | null][],
) {
  const checks = await Promise.all(
    moves.map(async ([id, target]) => {
      const needsCheck = () => {
        if (target === PLACE_EDGE_ID) return false;
        const card = store.getCard(sql, id);
        return (
          card?.placeId === PLACE_EDGE_ID &&
          workloadDriver(card) === "site" &&
          siteFile(card) === null &&
          !card.capabilities.data &&
          !sql.exec("SELECT 1 FROM site_releases WHERE card_id=? AND current=1", id).toArray().length
        );
      };
      const empty = needsCheck() ? await check?.(id as CardId) : null;
      return () => !needsCheck() || empty?.();
    }),
  );
  return () =>
    checks.every((valid) => valid())
      ? null
      : "Changing place cannot transfer published Site files. Verify that the edge folder is empty before changing place.";
}

export function moveProblem(sql: SqlStorage, card: WorkloadCard, target: string | null) {
  if (card.placeId === target) return null;
  if (card.capabilities.data)
    return "An Active Site cannot change or restore place. Back up its data with site.export on the edge or a machine backup.";
  const placement = placements(sql, [card]).get(card.id);
  return placement ? placementProblem(placement, target) : null;
}
