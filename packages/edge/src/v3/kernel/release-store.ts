import {
  PLACE_EDGE_ID,
  canonicalJson,
  compileAccess,
  workloadDriver,
  workloadIngress,
  type AddressWait,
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
  readonly roomId?: string;
  readonly liveAt?: number;
  readonly managesData: boolean;
  readonly retire: unknown;
  readonly finishes?: boolean;
  readonly tunnelId: string | null;
}
const routePlan = (row: Pick<ReleaseRow, "plan">) => JSON.parse(row.plan) as RoutePlan;
/**
 * `deploys/finished-by-kitshn`: a live version at Cloudflare that replaces no other app. The alarm finishes it. Any other
 * one waits for its deployer: an old app goes only on their approval, and only they ask a machine what it serves.
 */
const finishesItself = ({ retire, finishes, placeId }: RoutePlan) =>
  !retire && !finishes && placeId === PLACE_EDGE_ID;
/** New files alone. Whoever else gets access before the address is confirmed sees the same files a moment later. */
const takesNewAccess = (plan: RoutePlan) =>
  finishesItself(plan) && plan.hostnames.length > 0 && !plan.managesData;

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

type Unconfirmed = Pick<
  ReleaseRow,
  "revision" | "card_id" | "plan" | "state" | "activated" | "data_ready" | "socket"
>;
/** The live versions whose address nobody confirmed yet. A plan that nobody can read must not stop the others. */
export const unconfirmed = (sql: SqlStorage) =>
  sql
    .exec<Unconfirmed>(
      `SELECT revision,card_id,plan,state,activated,data_ready,socket FROM site_releases
        WHERE current=1 AND state IN ('routing','cleanup') AND json_valid(plan)`,
    )
    .toArray();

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
    if (!finishesItself(routePlan(row))) return at + SAYS_WHY_MS > since ? [at + SAYS_WHY_MS] : [];
    const past = Math.max(0, Math.floor(Math.log2((since - at) / FIRST_LOOK_MS)) + 1 || 0);
    return [at + FIRST_LOOK_MS * 2 ** past];
  });
  return times.length === 0 ? null : Math.min(...times);
}
/** Whether a card starts to say now why its address is not confirmed, so that every open map reads it. */
export const saysWhyNow = (rows: readonly Unconfirmed[], now: number) =>
  rows.some((row) => {
    const late = now - liveSince(row) - SAYS_WHY_MS;
    return late >= 0 && late < 60_000;
  });

/** The card of a live version while all is as its deploy left it: what the alarm needs to go on with it. */
export function asDeployed(sql: SqlStorage, row: Unconfirmed, now: number): Card | null {
  const { placeId, roomId } = routePlan(row);
  const graph = loadGraph(sql);
  const card = graph.cards.get(row.card_id);
  return card?.placeId === placeId &&
    card.roomId === roomId &&
    workloadDriver(card) === "site" &&
    activeSiteRevision(sql, card.id) === row.revision &&
    routeEvidence(graph, card.id, now) === row.activated
    ? card
    : null;
}

/** Why the addresses of these live versions are not confirmed for some minutes, by card. No words of Cloudflare. */
export function unconfirmedWaits(sql: SqlStorage, graph: Graph, now: number): Map<CardId, AddressWait> {
  const waits = new Map<CardId, AddressWait>();
  for (const row of unconfirmed(sql)) {
    if (now < liveSince(row) + SAYS_WHY_MS || !graph.cards.has(row.card_id)) continue;
    const plan = routePlan(row);
    const refused = () =>
      sql
        .exec(
          `SELECT 1 FROM cf_objects WHERE error IS NOT NULL
            AND (key IN (SELECT value FROM json_each(?1)) OR substr(key,1,length(?2)+1)=?2||':') LIMIT 1`,
          JSON.stringify(plan.hostnames),
          row.card_id,
        )
        .toArray().length > 0;
    const changed =
      !keepsRoute(sql, graph, row, now) ||
      (!takesNewAccess(plan) && graph.cards.get(row.card_id)!.roomId !== plan.roomId);
    const why = changed
      ? "Its new version is live. Somebody changed the app, its Room or who can open it before kitshn confirmed the address, so this version stays unconfirmed. Deploy it again."
      : plan.retire || plan.finishes
        ? "Its new version is live. The app from before is still there, and only a deploy may remove it. Run the same deploy again."
        : plan.placeId !== PLACE_EDGE_ID
          ? "Its new version is live. kitshn confirms the address when the same deploy runs again."
          : row.data_ready === 0
            ? "Its new version is live, but kitshn could not set up its data yet. It tries again by itself."
            : refused()
              ? "Its new version is live, but Cloudflare does not take all of its address yet. kitshn tries again by itself. An owner finds the reason in Health."
              : "Its new version is live, but kitshn does not see its address at Cloudflare yet. It looks again by itself.";
    waits.set(row.card_id, { text: why });
  }
  return waits;
}

/**
 * The ones whose address can be confirmed. Read them before the provider call. A late observation cannot confirm another
 * release on the same hostname.
 */
export const pendingSiteRoutes = (sql: SqlStorage, live = unconfirmed(sql)) =>
  live.filter(({ data_ready }) => data_ready === 1);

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
    const strict = !takesNewAccess(own);
    const live = fresh.cards.get(row.card_id);
    // A provider reply can arrive after a Wire edit. Never confirm the old audience.
    if (
      evidence &&
      finishesItself(own) &&
      live?.placeId === PLACE_EDGE_ID &&
      // As its deployer would find it. An app without an address asks Cloudflare nothing, but a Pause counts for it too.
      (!strict || (live.roomId === own.roomId && settled(hostnames))) &&
      activeSiteRevision(sql, row.card_id) === row.revision
    ) {
      if (
        sql.exec(
          // A later Wire change is safe only after the current access plan was verified.
          // Keep the activation fence on workload, data, placement and ingress.
          "UPDATE site_releases SET state='confirmed',routed_at=?,activated=? WHERE revision=? AND current=1 AND state='routing' AND CASE WHEN ? THEN activated=? ELSE json_remove(activated,'$.access')=json_remove(?,'$.access') END AND (routed_at IS NULL OR routed_at<=?)",
          now,
          evidence,
          row.revision,
          strict ? 1 : 0,
          evidence,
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
