import {
  PLACE_EDGE_ID,
  ownWorkloadIngress,
  placementProblem,
  siteFile,
  workloadDriver,
  type CardId,
  type Placement,
} from "@kitshn/core/client";
import { PLACEMENT_JOBS, RUNNING_SERVICE } from "../db/schema.ts";
import type { Graph, SiteReleaseState } from "@kitshn/core";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { operationReference, type Projection } from "./operation-references.ts";
import { FAILED_MOVE } from "./release-store.ts";
import { cardHostnames, daemonTunnels, includedRefusal } from "./hosts.ts";
import { readFingerprint, removed } from "./drift.ts";

// Jobs expire after 30 days. Keep the successful machine separately from editable workload config.
const DEPLOY_PLACE = "deploy-place";
// A supervised service keeps its own record, so a driver change never mixes it with a Compose release.
const SERVICE_PLACE = "service-place";
// A missed acknowledgement pins cleanup to its original machine without claiming a successful deployment.
const UNCONFIRMED_SERVICE = "service-unconfirmed";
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
      (each.deployed || each.unconfirmed || each.tunnelReported) &&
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

function unconfirmedPlace(sql: SqlStorage, id: string) {
  const value = store.getPluginKv(sql, UNCONFIRMED_SERVICE, id);
  if (!value) return null;
  const place = new TextDecoder().decode(value);
  const missing = store.getPluginKv(sql, MISSING_APP, id);
  // A service of a computer that is gone needs no check there.
  return missing && new TextDecoder().decode(missing) === place ? null : place;
}

export function holdServicePlace(sql: SqlStorage, id: string, place: string) {
  const card = store.getCard(sql, id);
  if (!card || workloadDriver(card) !== "service" || card.placeId !== place) return;
  // The service can run on the new computer now.
  foundApps(sql, [id], place);
  if (store.getPluginKv(sql, SERVICE_PLACE, id)) return;
  store.putPluginKv(sql, UNCONFIRMED_SERVICE, id, new TextEncoder().encode(place).buffer);
}

// These synchronous RPCs belong to the previous object instance. No pending response can reach this one.
// Sessions have their own durable completion reporting and must remain live across object restarts.
export function recoverServiceCalls(sql: SqlStorage, now: number) {
  for (const { id } of sql.exec<{ id: string }>(`SELECT id FROM jobs WHERE ${RUNNING_SERVICE}`).toArray()) {
    const job = store.getJob(sql, id);
    if (!job) continue;
    if (job.cardId && job.placeId && job.kind === "deploy") holdServicePlace(sql, job.cardId, job.placeId);
    store.putJob(sql, { ...job, state: "lost", endedAt: now });
  }
}
/** The Session op that uploads and starts a service. Its Job keeps kind `session`, so a daemon restart ends it. */
export const SERVICE_PUBLISH_OP = "service.publish";
/** The call that replaces a service in place. It records a `deploy` Job. */
export const SERVICE_APPLY_OP = "service.apply";
/** What starts a service. As for a deploy, a newer one of the same app takes the place of the older request. */
export const SERVICE_STARTS: readonly string[] = [SERVICE_PUBLISH_OP, SERVICE_APPLY_OP];

/** The placement record of a driver that keeps one. */
const recordKind = (card: Pick<store.Card, "capabilities">) => {
  const driver = workloadDriver(card);
  return driver === "compose" ? DEPLOY_PLACE : driver === "service" ? SERVICE_PLACE : null;
};

/** What a finished Job did to a service: a verified apply or publish, a removal, or nothing. */
function serviceOutcome(job: Pick<store.Job, "kind" | "summary">) {
  if (job.kind === "deploy" || (job.kind === "session" && job.summary === SERVICE_PUBLISH_OP))
    return "deploy";
  return job.kind === "teardown" ? "teardown" : null;
}

/**
 * A service op runs on the machine that its Job pinned. Refuse it when the configured place changed after the caller's
 * graph was read, or when a verified deployment sits on another machine: a deploy there would hide the original and a
 * removal there proves nothing about it.
 */
export function serviceProblem(sql: SqlStorage, id: string, place: string): string | null {
  const card = store.getCard(sql, id);
  if (!card || workloadDriver(card) !== "service") return null;
  if (card.placeId !== place) return "The configured place changed. Retry on the configured machine.";
  const pending = unconfirmedPlace(sql, id);
  if (pending && pending !== place) return "The unconfirmed service must be checked on its original machine.";
  const evidence = placements(sql, [card]).get(id);
  if (evidence?.deployed && evidence.lastDeploy !== place)
    return "Cannot verify the service on this machine. Restore the recorded place before deploying or removing it.";
  return null;
}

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
  if (workloadDriver(card) === "service") {
    const pending = unconfirmedPlace(sql, id);
    if (pending && pending !== place) return "Cleanup must run where the service was started.";
  }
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
    return `Cannot verify a ${workloadDriver(card) === "service" ? "service" : "Compose deployment"} on this machine. Restore the recorded place before removing it.`;
  return null;
}

export function recordDeployment(sql: SqlStorage, job: store.Job) {
  if (!job.cardId) return;
  if (job.summary === "site.deploy_bundle") {
    if (job.state === "succeeded") store.deletePluginKv(sql, MISSING_APP, job.cardId);
    return;
  }
  if (job.state === "lost" && job.kind === "session" && job.summary === SERVICE_PUBLISH_OP && job.placeId)
    holdServicePlace(sql, job.cardId, job.placeId);
  if (job.state !== "succeeded") return;
  const card = store.getCard(sql, job.cardId);
  const kind = card && recordKind(card);
  if (!kind) return;
  const outcome =
    kind === SERVICE_PLACE
      ? serviceOutcome(job)
      : job.kind === "deploy" || job.kind === "rollback"
        ? "deploy"
        : job.kind === "teardown"
          ? "teardown"
          : null;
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
  if (kind === SERVICE_PLACE && outcome && job.placeId && unconfirmedPlace(sql, job.cardId) === job.placeId)
    store.deletePluginKv(sql, UNCONFIRMED_SERVICE, job.cardId);
}

const SERVICE_STOPPED = "service-stopped";
/** Whoever stops a service wants it off, so no approval from before starts it again (`serviceVersion`). */
export const serviceStops = (sql: SqlStorage, id: string) =>
  store.putPluginKv(sql, SERVICE_STOPPED, id, new TextEncoder().encode(crypto.randomUUID()).buffer);
/** What the approvals of a service count for: the last deploy or removal that ended well, and the last stop. */
export function serviceVersion(sql: SqlStorage, id: string): string {
  const [last] = sql
    .exec<{ id: string }>(
      `SELECT id FROM jobs WHERE card_id=? AND ${PLACEMENT_JOBS} AND state='succeeded'
        ORDER BY COALESCE(ended_at,created_at) DESC, rowid DESC LIMIT 1`,
      id,
    )
    .toArray();
  const stopped = store.getPluginKv(sql, SERVICE_STOPPED, id);
  return `${last?.id ?? "none"}.${stopped ? new TextDecoder().decode(stopped) : "none"}`;
}

/** Whether the approvals of a `service.publish` were for another version than the one that its files would replace now. */
export function otherVersion(
  sql: SqlStorage,
  request: string,
  { op, cardId }: { readonly op: string; readonly cardId: string | null },
): boolean {
  if (op !== SERVICE_PUBLISH_OP || cardId === null) return false;
  const values = operationReference(sql, request)?.values;
  return values !== undefined && !values.startsWith(serviceVersion(sql, cardId) + ".");
}
/** Whether somebody stopped the service since its files began to come in on these approvals. */
export function stoppedSince(
  sql: SqlStorage,
  { review, values }: Pick<Projection, "review" | "values">,
): boolean {
  const [first] = review.spec.requirements;
  if (review.op !== SERVICE_PUBLISH_OP || values === undefined || !first) return false;
  return values.split(".")[1] !== serviceVersion(sql, first.targetId).split(".")[1];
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
  const services = new Set(cards.filter((card) => recordKind(card) === SERVICE_PLACE).map((card) => card.id));
  if (cards.some((card) => recordKind(card) !== null)) {
    // Service publish Sessions predate the durable record, so recent ones count as evidence too.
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
      if (job.id === excludeJob || (job.kind === "session" && !services.has(job.card_id))) continue;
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
      const unconfirmed = kind === SERVICE_PLACE && !deployed && !!unconfirmedPlace(sql, id);
      if (deployed || busy.has(id) || unconfirmed)
        results.set(id, {
          lastDeploy,
          deployed,
          busy: busy.has(id),
          ...(unconfirmed ? { unconfirmed: true } : {}),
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

export function moveProblem(sql: SqlStorage, card: WorkloadCard, target: string | null) {
  if (card.placeId === target) return null;
  if (workloadDriver(card) === "unknown")
    return "This version of kitshn does not know what runs here, so it cannot move it. Update kitshn first.";
  const edge = (target ?? PLACE_EDGE_ID) === PLACE_EDGE_ID;
  if (edge !== ((card.placeId ?? PLACE_EDGE_ID) === PLACE_EDGE_ID))
    for (const host of cardHostnames(card)) {
      const refusal = includedRefusal(host.toLowerCase(), edge && workloadDriver(card) === "site");
      if (refusal !== null) return refusal;
    }
  if (ownWorkloadIngress(card) === "lan" && (target === null || target === PLACE_EDGE_ID))
    return "A LAN workload runs only on a machine. Choose a machine.";
  if (card.capabilities.data)
    return "An Active Site cannot change or restore place. Back up its data with site.export on the edge or a machine backup.";
  const placement = placements(sql, [card]).get(card.id);
  return placement ? placementProblem(placement, target) : null;
}
