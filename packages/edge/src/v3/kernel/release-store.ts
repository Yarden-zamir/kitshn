import {
  PLACE_EDGE_ID,
  canonicalJson,
  compileAccess,
  isRecord,
  workloadDriver,
  workloadIngress,
  type AddressWait,
  type Card,
  type CardId,
  type Graph,
  type SiteReleaseState,
} from "@kitshn/core";
import type { KvKind } from "../db/moves.ts";
import { OLD_MACHINE_STAYS } from "../db/schema.ts";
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
  /** false: kitshn does not know this plan in full, so the alarm leaves its version alone and the card says so. */
  readonly readable: boolean;
  readonly hostnames: readonly string[];
  readonly placeId: CardId | null;
  readonly roomId: string | null;
  readonly liveAt: number | undefined;
  /** Since when its data cannot be set up. */
  readonly dataFailed: number | undefined;
  readonly managesData: boolean;
  readonly retire: unknown;
  readonly finishes: boolean;
  readonly tunnelId: string | null;
}
const objectOf = (json: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : null;
  } catch {
    return null;
  }
};
/** A stored plan. One that nobody can read has no fields, so it stops only its own version. */
export const storedPlan = (row: Pick<ReleaseRow, "plan">) => objectOf(row.plan) ?? {};
/** The same in SQL: `json_extract` stops the whole statement at text that is no JSON, also for the other Sites. */
export const PLAN_JSON = "CASE WHEN json_valid(plan) THEN plan END";
const timeOf = (value: unknown) => (Number.isFinite(value) ? (value as number) : undefined);
/** The one place that decides whether kitshn knows a plan well enough to go on with its version. */
function routePlan(row: Pick<ReleaseRow, "plan">): RoutePlan {
  const plan = storedPlan(row);
  const { hostnames, placeId, roomId, managesData, retire, tunnelId, finishes } = plan;
  const times = { liveAt: timeOf(plan["liveAt"]), dataFailed: timeOf(plan["dataFailed"]) };
  if (
    Array.isArray(hostnames) &&
    hostnames.every((host) => typeof host === "string") &&
    typeof placeId === "string" &&
    typeof roomId === "string" &&
    typeof managesData === "boolean" &&
    typeof retire === "object" &&
    (tunnelId === null || typeof tunnelId === "string")
  )
    return {
      readable: true,
      hostnames,
      placeId: placeId as CardId,
      roomId,
      managesData,
      retire,
      tunnelId,
      finishes: finishes === true,
      ...times,
    };
  // No place and an old app that waits: nothing goes on with it by itself.
  return {
    readable: false,
    hostnames: [],
    placeId: null,
    roomId: null,
    managesData: true,
    retire: {},
    tunnelId: null,
    finishes: true,
    ...times,
  };
}
/**
 * `deploys/finished-by-kitshn`: a live version at Cloudflare that replaces no other app. The alarm finishes it, also when
 * somebody shares it before its address is confirmed: that is a decision of its own and changes nothing in the version.
 * Any other one waits for its deployer: an old app goes only on their approval, and only they ask a machine what it serves.
 */
function finishesItself(sql: SqlStorage, row: Pick<ReleaseRow, "card_id" | "plan">) {
  const { retire, finishes, placeId } = routePlan(row);
  // The old app can be gone by now, so the answer is not the one of the switch.
  return placeId === PLACE_EDGE_ID && (!(retire || finishes) || openMoves(sql, row.card_id).length === 0);
}
/** With visitor data, another Room stops the version. That is a check of its own, whoever can open the app there. */
const inItsRoom = ({ managesData, roomId }: RoutePlan, card: Pick<Card, "roomId"> | undefined) =>
  !managesData || card?.roomId === roomId;

/**
 * Whether a live version still has the route that it went live on. Until its address is confirmed, somebody may share it:
 * `observeSiteRoutes` confirms it once the new access is in place.
 */
export function keepsRoute(
  sql: SqlStorage,
  graph: Graph,
  row: Pick<ReleaseRow, "card_id" | "plan" | "state" | "activated">,
  now: number,
) {
  const evidence = routeEvidence(graph, row.card_id, now);
  if (evidence === row.activated) return true;
  if (row.state !== "routing" || !finishesItself(sql, row)) return false;
  return (
    sql
      .exec(
        "SELECT 1 WHERE CASE WHEN json_valid(?1) THEN json_remove(?1,'$.access')=json_remove(?2,'$.access') END",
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
export const FAILED_MOVE = `state='activating' AND current=0 AND json_extract(${PLAN_JSON},'$.retire.kind') IS 'site'
  AND json_extract(${PLAN_JSON},'$.until') IS NULL`;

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
        AND json_extract(${PLAN_JSON},'$.retire') IS NOT NULL
        AND ${OLD_MACHINE_STAYS} ORDER BY revision`,
      cardId,
    )
    .toArray();
/**
 * Why a card cannot go or lose its app yet, and what to do: the app from before a move is still there, and only a deploy
 * removes it. null: nothing waits. `called`: the name of a machine for this reader, or null when they may not see it.
 */
export function unfinishedMove(
  sql: SqlStorage,
  cardId: string,
  called: (machine: CardId) => string | null = () => null,
): string | null {
  const [move] = openMoves(sql, cardId);
  if (!move) return null;
  const { retire } = storedPlan(move);
  const placeId = isRecord(retire) ? retire["placeId"] : undefined;
  if (typeof placeId !== "string")
    return "the move of its app is not finished, and the app from before is still there. Deploy it again, which removes that one";
  const machine = called(placeId as CardId) ?? "its old machine";
  return `its app from before is still on ${machine}. Wait until ${machine} is connected and deploy the app again, which removes the one from before. If ${machine} never comes back, an owner can remove that machine from kitshn`;
}

interface Unconfirmed extends Pick<
  ReleaseRow,
  "revision" | "card_id" | "plan" | "state" | "activated" | "data_ready" | "socket"
> {
  /** The alarm finishes it (`finishesItself`). Never one whose plan it cannot read (`routePlan`). */
  readonly itself: boolean;
}
/** The live versions whose address nobody confirmed yet. */
export const unconfirmed = (sql: SqlStorage) =>
  sql
    .exec<Omit<Unconfirmed, "itself">>(
      `SELECT revision,card_id,plan,state,activated,data_ready,socket FROM site_releases
        WHERE current=1 AND state IN ('routing','cleanup')`,
    )
    .toArray()
    .map((row): Unconfirmed => ({ ...row, itself: finishesItself(sql, row) }));

/** The first look of the alarm at such a version. Each next one waits twice as long as the one before. */
export const FIRST_LOOK_MS = 30_000;
/** One of these looks. From then on the card says why the address is not confirmed. */
export const SAYS_WHY_MS = 8 * FIRST_LOOK_MS;
const liveSince = (row: Pick<ReleaseRow, "plan" | "revision">) =>
  routePlan(row).liveAt ?? (stagedAt(row.revision) || 0);
/** When the alarm looks next after `since`, or null when no version waits for it. */
export function nextLook(rows: readonly Unconfirmed[], since: number): number | null {
  const times = rows.flatMap((row) => {
    const at = liveSince(row);
    // Only its deployer can finish this one, so one look tells the open maps why it waits.
    if (!row.itself) return at + SAYS_WHY_MS > since ? [at + SAYS_WHY_MS] : [];
    // However old the version is, its data failed only then.
    const failed = row.data_ready === 0 ? routePlan(row).dataFailed : undefined;
    const [from, first] = failed === undefined ? [at, FIRST_LOOK_MS] : [failed, 2 * FIRST_LOOK_MS];
    const past = Math.max(0, Math.floor(Math.log2((since - from) / first)) + 1 || 0);
    return [from + first * 2 ** past];
  });
  return times.length === 0 ? null : Math.min(...times);
}
/** Notes the first time that the data of a live version could not be set up. `nextLook` counts from there. */
export const setUpFailed = (sql: SqlStorage, revision: string, now: number) =>
  void sql.exec(
    `UPDATE site_releases SET plan=json_set(plan,'$.dataFailed',?)
      WHERE revision=? AND current=1 AND json_extract(plan,'$.dataFailed') IS NULL`,
    now,
    revision,
  );
/** Whether a card starts to say now why its address is not confirmed, so that every open map reads it. */
export const saysWhyNow = (rows: readonly Unconfirmed[], now: number) =>
  rows.some((row) => {
    const late = now - liveSince(row) - SAYS_WHY_MS;
    return late >= 0 && late < 60_000;
  });

/** The card of a live version that is still as its deploy left it, whoever may open it now. The alarm goes on with it. */
export function asDeployed(sql: SqlStorage, row: Unconfirmed, now: number): Card | null {
  const plan = routePlan(row);
  const graph = loadGraph(sql);
  const card = graph.cards.get(row.card_id);
  return card?.placeId === plan.placeId &&
    inItsRoom(plan, card) &&
    workloadDriver(card) === "site" &&
    activeSiteRevision(sql, card.id) === row.revision &&
    keepsRoute(sql, graph, row, now)
    ? card
    : null;
}

/** What an application from before a copy came back does to a card (`reconcile/leftovers.ts`). */
export const LEFTOVER_STANDS =
  "An old Access application still stands at its address, and kitshn could not close it yet.";
const LEFTOVER_NEXT = "It tries again by itself. An owner finds the reason in Health.";
export const LEFTOVER_WAITS = `${LEFTOVER_STANDS} ${LEFTOVER_NEXT}`;
/** kitshn could not read the list, or one of them has a `*`. */
const LEFTOVER_UNSURE = `An old Access application may still stand at its address. kitshn could not rule that out yet. ${LEFTOVER_NEXT}`;

/**
 * Why these live versions are not finished for some minutes, by card. No words of Cloudflare. `old`: the hosts that an
 * application from before the copy may still open. null: it can be any of them.
 */
export function unconfirmedWaits(
  sql: SqlStorage,
  graph: Graph,
  now: number,
  paused: boolean,
  old: readonly string[] | null = [],
): Map<CardId, AddressWait> {
  const waits = new Map<CardId, AddressWait>();
  /** Read once, because no index finds them. */
  let failed: readonly string[] | undefined;
  const refused = (id: CardId, { hostnames }: RoutePlan) => {
    failed ??= sql
      .exec<{ key: string }>("SELECT key FROM cf_objects WHERE error IS NOT NULL")
      .toArray()
      .map(({ key }) => key);
    return failed.some((key) => hostnames.includes(key) || key.startsWith(`${id}:`));
  };
  // Nobody can deploy during a Pause.
  const later = paused ? " after Resume" : "";
  for (const row of unconfirmed(sql)) {
    const card = graph.cards.get(row.card_id);
    if (now < liveSince(row) + SAYS_WHY_MS || !card) continue;
    const plan = routePlan(row);
    if (!plan.readable) {
      waits.set(card.id, {
        text: `Its new version is live, but kitshn cannot read how it was deployed. Deploy it again${later}.`,
      });
      continue;
    }
    const [done, finish] =
      plan.hostnames.length > 0
        ? ["confirmed its address", "confirms its address"]
        : ["finished it", "finishes it"];
    const why = () => {
      if (row.state === "cleanup")
        return `The app from before is still there, and only a deploy may remove it. Deploy it again${later}.`;
      if (
        !keepsRoute(sql, graph, row, now) ||
        !inItsRoom(plan, card) ||
        (!row.itself && card.roomId !== plan.roomId)
      )
        // A share that ended by itself changed it too, so this names nobody.
        return `${row.itself ? "Its settings or its Room" : "The app, its Room or who can open it"} changed before kitshn ${done}. Deploy it again${later}.`;
      if (!row.itself)
        return plan.placeId === PLACE_EDGE_ID
          ? `The app from before is still there, and only a deploy may remove it. Run the same deploy again${later}.`
          : `kitshn ${finish} when the same deploy runs again${later}.`;
      if (paused) return `kitshn ${finish} after Resume.`;
      if (row.data_ready === 0) return "kitshn could not set up its data yet. It tries again by itself.";
      if (plan.hostnames.length === 0) return "kitshn did not finish it yet. It looks again by itself.";
      if (old === null) return LEFTOVER_UNSURE;
      if (plan.hostnames.some((host) => old.includes(host.toLowerCase()))) return LEFTOVER_WAITS;
      return refused(card.id, plan)
        ? "Cloudflare does not take all of its address yet. kitshn tries again by itself. An owner finds the reason in Health."
        : "kitshn does not see its address at Cloudflare yet. It looks again by itself.";
    };
    waits.set(card.id, { text: `Its new version is live. ${why()}` });
  }
  return waits;
}

/**
 * The ones whose address can be confirmed. Read them before the provider call. A late observation cannot confirm another
 * release on the same hostname.
 */
export const pendingSiteRoutes = (sql: SqlStorage, live = unconfirmed(sql)) =>
  live.filter(
    (row) =>
      row.data_ready === 1 && routePlan(row).readable && (row.activated === null || objectOf(row.activated)),
  );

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
      finishesItself(sql, row) &&
      fresh.cards.get(row.card_id)?.placeId === PLACE_EDGE_ID &&
      inItsRoom(own, fresh.cards.get(row.card_id)) &&
      // An app without an address asks Cloudflare nothing, but a Pause counts for it too.
      settled(hostnames) &&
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
