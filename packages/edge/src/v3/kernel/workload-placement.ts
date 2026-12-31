import {
  PLACE_EDGE_ID,
  LAN_STAYS_ON_MACHINE,
  lanCardsOfMachine,
  ownWorkloadIngress,
  placementProblem,
  siteFile,
  workloadDriver,
  type CardId,
  type Placement,
} from "@kitshn/core/client";
import { PLACEMENT_JOBS } from "../db/schema.ts";
import type { Graph, SiteReleaseState } from "@kitshn/core";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { FAILED_MOVE } from "./release-store.ts";
import { cardHostnames, daemonTunnels, includedRefusal } from "./hosts.ts";
import { readFingerprint, removed } from "./drift.ts";

// Jobs expire after 30 days. Keep the successful machine separately from editable workload config.
const DEPLOY_PLACE = "deploy-place";
// The value is the machine that another computer took over: what this app had there is gone, also after the card moved.
// A deploy ends it, and so does a removal or a report of the app from this machine.
const MISSING_APP = "missing-app";

/**
 * Marks each app that ran on the computer that the place had before. Its releases stayed there, so Redeploy builds the app and
 * no value is old. Returns whether there was one.
 */
export function markMissing(sql: SqlStorage, placeId: CardId, now: number): boolean {
  const { cards } = loadGraph(sql);
  const gone = [...placements(sql, [...cards.values()])].filter(
    ([id, each]) =>
      (each.deployed || each.tunnelReported) &&
      (each.lastDeploy ?? cards.get(id as CardId)?.placeId) === placeId,
  );
  for (const [id] of gone) {
    store.putPluginKv(sql, MISSING_APP, id, new TextEncoder().encode(placeId).buffer);
    removed({ sql, stores: null, now: () => now, changed: () => {} }, id as CardId);
  }
  return gone.length > 0;
}

/** The machine on which each marked app is missing. */
const missingApps = (sql: SqlStorage) =>
  new Map(
    sql
      .exec<{ scope_key: string; blob: ArrayBuffer }>(
        "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind=?",
        MISSING_APP,
      )
      .toArray()
      .map((row) => [row.scope_key, new TextDecoder().decode(row.blob)]),
  );

/** The apps are on this machine. Returns whether one of them was missing there. */
export function foundApps(sql: SqlStorage, ids: readonly string[], placeId: string | null): boolean {
  const found = [...missingApps(sql)].filter(([id, machine]) => ids.includes(id) && machine === placeId);
  for (const [id] of found) store.deletePluginKv(sql, MISSING_APP, id);
  return found.length > 0;
}

/** The placement record of a driver that keeps one. */
const recordKind = (card: Pick<store.Card, "capabilities">) => {
  return workloadDriver(card) === "compose" ? DEPLOY_PLACE : null;
};

/** A successful remove on a different machine says nothing about the deployed release. */
export function teardownProblem(
  sql: SqlStorage,
  id: string,
  place: string | null,
  completing?: string,
  removedRelease?: unknown,
) {
  const card = store.getCard(sql, id);
  if (!card || recordKind(card) === null) return null;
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
  if (!job.cardId) return;
  if (job.summary === "site.deploy_bundle") {
    if (job.state === "succeeded") store.deletePluginKv(sql, MISSING_APP, job.cardId);
    return;
  }
  if (job.state !== "succeeded") return;
  const card = store.getCard(sql, job.cardId);
  const kind = card && recordKind(card);
  if (!kind) return;
  const outcome =
    job.kind === "deploy" || job.kind === "rollback" ? "deploy" : job.kind === "teardown" ? "teardown" : null;
  if (outcome === "teardown") {
    const progress = job.progress;
    const removed =
      progress && typeof progress === "object" && "removedRelease" in progress
        ? progress.removedRelease
        : null;
    if (teardownProblem(sql, job.cardId, job.placeId, job.id, removed)) return false;
    store.deletePluginKv(sql, kind, job.cardId);
  } else if (outcome === "deploy" && job.placeId)
    store.putPluginKv(sql, kind, job.cardId, new TextEncoder().encode(job.placeId).buffer);
  if (outcome === "deploy") store.deletePluginKv(sql, MISSING_APP, job.cardId);
  else if (outcome === "teardown") foundApps(sql, [job.cardId], job.placeId);
}

type WorkloadCard = Pick<store.Card, "id" | "capabilities" | "placeId">;

/** Share the site_visible scan between placement and progress. Never expose the release plan. */
export function releaseRows(sql: SqlStorage) {
  return Map.groupBy(
    sql.exec<{
      card_id: CardId;
      revision: string;
      state: SiteReleaseState;
      active: string | null;
      current: number;
      place: string | null;
      page: number;
      known: number;
    }>(`SELECT r.card_id,r.revision,r.state,r.current,NULLIF(h.revision,'') AS active,
      CASE WHEN json_valid(r.plan) THEN json_extract(r.plan,'$.placeId') END AS place,
      CASE WHEN json_valid(r.plan) THEN json_extract(r.plan,'$.page') IS NOT NULL ELSE 0 END
        OR r.card_id IN (SELECT card_id FROM site_drops WHERE card_id IS NOT NULL) AS page,
      -- Somebody can have given the card another address since.
      CASE WHEN json_valid(r.plan) THEN json_extract(r.plan,'$.known') IS 1 AND json_extract(r.plan,'$.hostnames') IS
        (SELECT json_extract(c.config,'$.hostnames') FROM card_capabilities c
          WHERE c.card_id=r.card_id AND c.capability='workload') ELSE 0 END AS known
      FROM site_releases r LEFT JOIN site_heads h ON h.card_id=r.card_id
      WHERE (r.current=1 OR r.state IN ('staging','activating'))
        AND (r.current=1 OR NOT json_valid(r.plan) OR json_extract(r.plan,'$.cancelled') IS NULL)
        AND NOT (json_valid(r.plan) AND ${FAILED_MOVE})
      ORDER BY r.card_id,(r.current=1 AND r.state='routing') DESC,r.revision DESC`),
    (row) => row.card_id,
  );
}

/** Read recent jobs once per snapshot, including deploys from before durable placement records. */
export function placements(
  sql: SqlStorage,
  cards: readonly WorkloadCard[],
  excludeJob?: string,
  graph: Graph = loadGraph(sql),
  releases?: ReturnType<typeof releaseRows>,
): Map<string, Placement> {
  const results = new Map<string, Placement>();
  const busy = new Set<string>();
  const latest = new Map<string, string | null>();
  if (cards.some((card) => recordKind(card) !== null)) {
    for (const job of sql.exec<{
      id: string;
      card_id: string;
      place_id: string | null;
      kind: string;
      state: string;
    }>(
      `SELECT id,card_id,place_id,kind,state FROM jobs WHERE ${PLACEMENT_JOBS}
       AND card_id IN (SELECT value FROM json_each(?))
       ORDER BY card_id,COALESCE(ended_at,created_at),rowid`,
      JSON.stringify(cards.filter((card) => recordKind(card) !== null).map((card) => card.id)),
    )) {
      if (job.id === excludeJob || job.kind === "session") continue;
      if (job.state !== "succeeded") busy.add(job.card_id);
      else if (job.kind !== "teardown") latest.set(job.card_id, job.place_id);
      else if (job.place_id && latest.get(job.card_id) === job.place_id) latest.delete(job.card_id);
    }
  }
  for (const card of cards) {
    const driver = workloadDriver(card);
    const id = card.id;
    const kind = recordKind(card);
    if (kind !== null) {
      const saved = store.getPluginKv(sql, kind, id);
      const lastDeploy = saved ? new TextDecoder().decode(saved) : (latest.get(id) ?? null);
      const config = card.capabilities.workload?.config;
      const deployed =
        lastDeploy !== null ||
        (driver === "compose" &&
          (config?.["deploy"] != null ||
            config?.["configDrift"] != null ||
            readFingerprint(sql, id as CardId) !== null));
      if (deployed || busy.has(id))
        results.set(id, {
          lastDeploy,
          deployed,
          busy: busy.has(id),
        });
    } else if (driver === "site") {
      const rows = ((releases ??= releaseRows(sql)).get(id as CardId) ?? []).filter(
        (row) => row.current || row.state === "activating",
      );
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
  for (const { cardId } of daemonTunnels(sql, graph)) {
    if (!visible.has(cardId) || results.has(cardId)) continue;
    results.set(cardId, { lastDeploy: null, deployed: false, busy: false, tunnelReported: true });
  }
  // What ran on the computer before is gone for kitshn: a new deploy, a move or a removal needs no cleanup there.
  const missing = missingApps(sql);
  if (missing.size > 0)
    for (const { id, placeId } of cards) {
      const machine = missing.get(id);
      if (machine === undefined) continue;
      const here = placeId === machine;
      const found = results.get(id);
      if (found !== undefined && (found.lastDeploy ?? placeId) !== machine) continue;
      const busy = found?.busy ?? false;
      if (here || busy)
        results.set(id, { lastDeploy: null, deployed: false, busy, ...(here ? { missing: true } : {}) });
      else results.delete(id);
    }
  return results;
}

/** Whether R2 confirms that no file of the card is below `files/<card>/`. */
export type CheckSiteFiles = (id: CardId) => Promise<boolean>;

// A Site from before releases has no SQLite inventory. List before the rule and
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
      const empty = needsCheck() && (await check?.(id as CardId)) === true;
      return () => !needsCheck() || empty;
    }),
  );
  return () =>
    checks.every((valid) => valid())
      ? null
      : "Changing place cannot transfer published Site files. Verify that the edge folder is empty before changing place.";
}

const onLanMachine = (sql: SqlStorage, { id, placeId }: WorkloadCard) =>
  placeId !== null && lanCardsOfMachine(store.getCard(sql, placeId) ?? undefined).includes(id);

export function moveProblem(sql: SqlStorage, card: WorkloadCard, target: string | null) {
  if (card.placeId === target) return null;
  if (card.capabilities.workload?.config["driver"] === "service")
    return "This app is from before kitshn 3.0 and runs without Docker, so it stays where it is. Deploy it with Compose to a card of its own.";
  if (workloadDriver(card) === "unknown")
    return "This version of kitshn does not know what runs here, so it cannot move it. Update kitshn first.";
  const edge = (target ?? PLACE_EDGE_ID) === PLACE_EDGE_ID;
  if (edge !== ((card.placeId ?? PLACE_EDGE_ID) === PLACE_EDGE_ID))
    for (const host of cardHostnames(card)) {
      const refusal = includedRefusal(host.toLowerCase(), edge && workloadDriver(card) === "site");
      if (refusal !== null) return refusal;
    }
  if (edge && (ownWorkloadIngress(card) === "lan" || onLanMachine(sql, card))) return LAN_STAYS_ON_MACHINE;
  if (card.capabilities.data)
    return "An Active Site cannot change or restore place. Back up its data with site.export on the edge or a machine backup.";
  const placement = placements(sql, [card]).get(card.id);
  return placement ? placementProblem(placement, target) : null;
}
