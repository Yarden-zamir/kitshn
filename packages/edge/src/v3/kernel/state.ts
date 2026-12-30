// The read snapshot of the map UI (`GET /api/state`) and its layout write (`PUT /api/layout`).
import { identitySnapshot } from "../db/identity-store.ts";
import { policyMap } from "../sharing/map.ts";
import { loadGraph, readingGraph, wholeGraph } from "./graph.ts";
import { identitySwitchedOn } from "./identity-on.ts";
import { placements, releaseRows } from "./workload-placement.ts";
import {
  AT_PAGE,
  KERNEL_SETS,
  type CardHealth,
  type CardIssue,
  type SiteReleaseState,
  askedMember,
  callerLeaves,
  childrenOf,
  cardTarget,
  covers,
  effectiveAudience,
  fillKeyRefs,
  grantsOn,
  HIDDEN_KEY,
  hasFullControl,
  isJsonObject,
  withoutHiddenStores,
  isMachineCard,
  isOwnView,
  isView,
  leavesOf,
  opPatternCovers,
  secretReadOp,
  valueReadOp,
  viewOfCard,
  cardOfView,
  roomTarget,
  targetKey,
  type Card,
  type CardAlerts,
  type CardId,
  type OpenLook,
  type Grant,
  type Graph,
  type Member,
  type MemberId,
  type PauseMode,
  type PlaceLive,
  type Room,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
  type WireRequirement,
  decodeTiles,
  tilesSeen,
  viewRights,
  type ViewRight,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Schema } from "effect";
import type { PolicyMap } from "../sharing/map.ts";
import type { SiteMeta } from "../shared/reads.ts";
import * as store from "../db/store.ts";
import { answerableAsks } from "./ask-state.ts";
import { READ_MAP, holdsTopRoom } from "./top-room.ts";
import { shownMembers } from "./shown-members.ts";
import { pageStatus } from "./public-pages.ts";
import { pauseModeOf } from "./op.ts";
import { linkedRepos, showsRepos, type RepoDefaults } from "./repo-settings.ts";
import { digest } from "../identity/session.ts";
import { passiveEnvInputs } from "../plugins/stores.ts";
import { envStoreIds } from "../shared/store-env.ts";
import { recipeMap } from "./recipes.ts";
import { cachedMetas } from "./site-meta.ts";
import { siteHeads } from "./release-store.ts";
import { openLooks } from "./looks.ts";
import { cardAlertsOf } from "./expiry.ts";
import { screensOf, type ScreenView } from "./screens.ts";
import { cardHealthOf, cardIssuesOf } from "./stats.ts";

/**
 * What the map draws for one viewer: the whole graph for a reader of the whole map, else the part that the viewer reaches. It never
 * holds a store value: those stay in `values` and leave only through the `stores` ops.
 */
export interface V3State {
  /** Available to map viewers without disclosing provider inventory. */
  readonly siteStorageBound?: boolean;
  /** kitshn came back from a copy: it `waits` for Resume, or an owner still has work `left` (`copies.returned`). */
  readonly returned?: import("@kitshn/core/client").ReturnedState;
  /** The Sites without a file. */
  readonly emptySites: readonly CardId[];
  readonly placements: Readonly<Record<string, import("@kitshn/core/client").Placement>>;
  readonly siteReleases: Readonly<
    /**
     * `page`: files that a person or `kitshn publish` put there, not a recipe. `known`: the live version kept the
     * confirmed address of the one before.
     */
    Record<
      string,
      { revision: string; state: SiteReleaseState; active: string | null; page: boolean; known?: true }
    >
  >;
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly members: readonly Member[];
  readonly memberEdges: readonly { readonly setId: MemberId; readonly memberId: MemberId }[];
  readonly wires: readonly Wire[];
  /** Each `ui_layout` scope with its body. */
  readonly uiLayout: Readonly<Record<string, store.Json>>;
  readonly pauseMode: PauseMode;
  /** Who approves a Wire that needs several, as `Wire.asks` names only the first. */
  readonly approvers?: Readonly<Record<string, readonly MemberId[]>>;
  /** The open looks inside (`card.look`) of the viewer, and those into the cards that they control. */
  readonly looks?: readonly OpenLook[];
  readonly pageClosures?: ReturnType<typeof pageStatus>;
  /** The Screens, the first one first. */
  readonly screens: readonly ScreenView[];
  /** What each view may do here (`access/view`), by its Member. */
  readonly views?: Readonly<Record<string, ViewSays>>;
  /** The leaf Member of the viewer, so the UI can run the one rule for them before a call. */
  readonly viewer: MemberId;
  /** The viewer reads the whole map (`READ_MAP` on the top Room), so nothing is left out here. */
  readonly admin: boolean;
  /** The pending Asks that this viewer can answer. */
  readonly pendingAsksCount: number;
  /** Warm cached site metadata for cards in `cards`, keyed by card id. Cold cards still load through `/meta`. */
  readonly siteMeta: Readonly<Record<string, SiteMeta>>;
  /** Cards with a stored recipe, including previews. Limited to visible cards that permit passive checks. */
  readonly recipeCards?: readonly CardId[];
  readonly storesRevision: string;
  /** The recipe `needs` between cards in `cards` (app card → the cards that it needs), for the Links lens. */
  readonly recipeNeeds: Readonly<Record<string, readonly string[]>>;
  /** The Compose cards in `cards` with a health problem (stats.ts). A card that is missing is healthy. */
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  /**
   * The cards in `cards` with an active issue that a plugin of their machine reported (`card-issue`, stats.ts), such as
   * a full disk of its service. A missing card has none. Optional: a Worker before protocol 4.6 sends none.
   */
  readonly cardIssues?: Readonly<Record<string, readonly CardIssue[]>>;
  /**
   * The live states of the online machines in `cards`, from the connected daemon sockets (no SQLite read). Optional: a
   * Worker before protocol 4.6 sends none.
   */
  readonly liveMachines?: Readonly<Record<string, PlaceLive>>;
  /**
   * The cards in `cards` with keys that expire soon or expired, or with failing Actions (expiry.ts). Counted from the
   * card as this viewer sees it, so a key that the viewer may not name never counts. A missing card has none.
   */
  readonly cardAlerts: Readonly<Record<string, CardAlerts>>;
}
/** `do.ts` adds `connections` and `waits` (`CardWaits`), which it reads from the sockets and from memory. */

export { READ_MAP, holdsTopRoom, onTopRoom, topRoomGrants } from "./top-room.ts";

/** The map is for people. Tokens, repos, places and `everyone` call ops through `/op`, `/mcp` and `/public/op`. */
export const canReadState = (graph: Graph, memberId: MemberId) => {
  const member = graph.members.get(memberId);
  return member?.kind === "leaf" && member.verifier === "person";
};

/** Whether a viewer sees a card or Room: a reader of the whole map, or a Member that `effectiveAudience` gives it. */
export function seesTarget(graph: Graph, viewer: MemberId, target: Target, now: number): boolean {
  if (holdsTopRoom(graph, viewer, READ_MAP, now)) return true;
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, target, now).grants.some((grant) => leaves.has(grant.leafId));
}

/** The cards that name a repository (`linkedRepos`), with whether this Member sees the card, for a text that names cards. */
export const linkedFor = (graph: Graph, viewer: MemberId, now: number) =>
  linkedRepos(graph.cards.values()).map((each) => ({
    ...each,
    seen: seesTarget(graph, viewer, cardTarget(each.cardId), now),
  }));

/** What this Member, or a view, sees on the map. Whoever reads the whole map sees all of it, with combined approvals or without. */
function seenPart(sql: SqlStorage, viewer: MemberId, now: number) {
  const graph = readingGraph(sql, loadGraph(sql));
  if (holdsTopRoom(graph, viewer, READ_MAP, now))
    return {
      rooms: [...graph.rooms.values()],
      cards: [...graph.cards.values()],
      members: [...graph.members.values()],
    };
  return identitySwitchedOn(sql)
    ? policyMap(identitySnapshot(sql), viewer, now).visible
    : visibleGraph(graph, viewer, now);
}
/** Whom this Member sees on the map. */
export const seenMembers = (sql: SqlStorage, viewer: MemberId, now: number): ReadonlySet<string> =>
  new Set(seenPart(sql, viewer, now).members.map(({ id }) => id));
/** Who is in this group or account and does not show on the map of the viewer. */
export function unseenIn(sql: SqlStorage, viewer: MemberId, holder: Member, now: number): MemberId[] {
  // Before Resume, a named owner sees everybody (closed.ts).
  if (holdsTopRoom(readingGraph(sql, wholeGraph(sql)), viewer, READ_MAP, now)) return [];
  const { members } = seenPart(sql, viewer, now);
  const shown = members.find(({ id }) => id === holder.id);
  const ids = new Set(members.map(({ id }) => id));
  const seen = new Set((shown ? childrenOf(shown) : []).filter((id) => ids.has(id)));
  return childrenOf(holder).filter((id) => !seen.has(id));
}
/** The Rooms and cards on the map of this Member, or of a view. */
export const seenTargets = (sql: SqlStorage, viewer: MemberId, now: number) => {
  const { rooms, cards } = seenPart(sql, viewer, now);
  return { rooms, cards };
};
/**
 * The part of the graph that a viewer who does not read the whole map reaches, from `effectiveAudience` (pillar 2):
 * - cards and Rooms that a Wire gives the viewer or `everyone`, with the Room (and parent Room) of each such card;
 * - the Wires that give the viewer or `everyone` something, and the Wires on what the viewer controls in full;
 * - the viewer, and the Members that those Wires name;
 * - `Anyone who signs in`, for a viewer who can give or request access to something, so that they can name it. It is
 *   always empty, so it tells them nothing (`access/signed-in`).
 * Known limit: a viewer who controls a Room sees the sets wired to it, but not the leaves of those sets. Revisit when the
 * Access Matrix of such a viewer needs them.
 */
export function visibleGraph(graph: Graph, viewer: MemberId, now: number, authority = graph) {
  const controlled = new Set<string>();
  const leaves = callerLeaves(graph, viewer);
  let grantsAccess = false;
  const reach = (target: Target) => {
    const mine = grantsOn(graph, target, now).filter((grant) => leaves.has(grant.leafId));
    if (mine.some(isOutright(authority))) controlled.add(targetKey(target));
    grantsAccess ||= mine.some((grant) =>
      covers(grant, { ...target, level: "control", op: "wire.set" }, true),
    );
    return mine.length > 0;
  };
  const cards = [...graph.cards.values()].filter((card) => reach(cardTarget(card.id)));
  const roomIds = new Set(cards.map((card) => card.roomId));
  for (const room of graph.rooms.values()) if (reach(roomTarget(room.id))) roomIds.add(room.id);
  // A Set visits what the loop adds; a parent is top-level (depth ≤ 1), so it adds nothing more.
  for (const id of roomIds) {
    const parent = graph.rooms.get(id)?.parentRoomId ?? null;
    if (parent !== null) roomIds.add(parent);
  }
  const shownTargets = new Set([
    ...cards.map((card) => targetKey(cardTarget(card.id))),
    ...[...roomIds].map((id) => targetKey(roomTarget(id))),
  ]);
  // An expired Wire that the alarm has not deleted yet names a target that the viewer no longer reaches.
  const wires = [...graph.wires.values()].filter(
    (wire) =>
      shownTargets.has(targetKey(wire)) &&
      ([...leaves].some((leaf) => leavesOf(graph, wire.who).has(leaf)) || controlled.has(targetKey(wire))),
  );
  const memberIds = new Set<MemberId>([viewer]);
  for (const wire of wires) {
    memberIds.add(wire.who);
    const asked = askedMember(wire.asks);
    if (asked !== null) memberIds.add(asked);
  }
  if (grantsAccess) memberIds.add(KERNEL_SETS.signedIn.id as MemberId);
  return {
    rooms: [...graph.rooms.values()].filter((room) => roomIds.has(room.id)),
    cards,
    wires,
    members: [...graph.members.values()]
      .filter((member) => memberIds.has(member.id))
      .map((member) => {
        if (member.kind === "leaf" || authority === graph) return member;
        const children = childrenOf(member).filter((id) => id === viewer);
        return member.kind === "set" ? { ...member, memberIds: children } : { ...member, leafIds: children };
      }),
  };
}

/** What of the map a view may read. */
export interface ViewReads {
  readonly rooms: readonly RoomId[];
  readonly cards: readonly CardId[];
  readonly members: readonly MemberId[];
  readonly wires: readonly WireId[];
}
export interface ViewSays {
  /** As Who shows it, for whoever does not see its Member. */
  readonly name: string;
  /** The card that brings it. Missing for a view of kitshn. */
  readonly cardId?: CardId;
  /** `all`: whatever the viewer gets. */
  readonly reads: ViewReads | "all";
  readonly may: readonly ViewRight[];
}
/**
 * The same map for what a view reads: a share that asks the person at the page asks before a change, and never before a
 * read (`access/person-at-page`). `asking`: those shares, from the map that knows them.
 */
function forReading(graph: Graph, asking: readonly Wire[]): Graph {
  if (asking.length === 0) return graph;
  const [wires, wiresOn] = [new Map(graph.wires), new Map(graph.wiresOn)];
  for (const wire of asking) {
    const quiet = { ...wire, asks: null };
    const key = targetKey(wire);
    wires.set(wire.id, quiet);
    wiresOn.set(key, [...(wiresOn.get(key) ?? []).filter(({ id }) => id !== wire.id), quiet]);
  }
  return { ...graph, wires, wiresOn };
}

/**
 * `access/view`: what each view may read and do for this person. What it reads is the smaller of what the two see. The view is
 * looked at on the whole map, because a person who sees one Room does not see the Wire above it that lets the view read that Room. A view
 * of a card that they do not see is left out, so nobody learns of it.
 */
export function viewsFor(
  {
    graph,
    authority = graph,
    ordinary,
  }: {
    readonly graph: Graph;
    readonly authority?: Graph | undefined;
    /** The map on which the kernel checks each call. It leaves out a share that it could not check. */
    readonly ordinary: Graph;
  },
  visible: {
    readonly rooms: readonly Room[];
    readonly cards: readonly Card[];
    readonly members: readonly Member[];
    readonly wires: readonly Wire[];
  },
  screens: readonly CardId[],
  now: number,
): Readonly<Record<string, ViewSays>> | null {
  const cards = new Set(visible.cards.map((card) => viewOfCard(card.id)));
  const views = [...graph.members.values()]
    .filter(isView)
    .filter((view) => isOwnView(view) || cards.has(view.externalId));
  if (views.length === 0) return null;
  const both = <Id extends string>(
    theirs: readonly { readonly id: Id }[],
    its: readonly { readonly id: Id }[],
  ) => {
    const ids = new Set<string>(its.map(({ id }) => id));
    return theirs.flatMap(({ id }) => (ids.has(id) ? [id] : []));
  };
  const asking = [...ordinary.wires.values()].filter(
    ({ asks, who }) => asks === AT_PAGE && isView(graph.members.get(who)),
  );
  const [reader, readerHolds] = [graph, authority].map((each) => forReading(each, asking)) as [Graph, Graph];
  const reads = (id: MemberId): ViewReads | "all" => {
    if (holdsTopRoom(readerHolds, id, READ_MAP, now)) return "all";
    const seen = visibleGraph(reader, id, now, readerHolds);
    return {
      rooms: both(visible.rooms, seen.rooms),
      cards: both(visible.cards, seen.cards),
      members: both(visible.members, seen.members),
      wires: both(visible.wires, seen.wires),
    };
  };
  return Object.fromEntries(
    views.map(({ id }) => [
      id,
      {
        name: graph.members.get(id)!.name,
        ...((cardId) => (cardId === null ? {} : { cardId }))(cardOfView(graph.members.get(id))),
        reads: reads(id),
        may: viewRights(ordinary, id, visible, screens, now),
      },
    ]),
  );
}

/** Full control that asks nobody. `authority`: the map with only the Wires that hold now. */
const isOutright = (authority: Graph) => (grant: Grant) =>
  authority.wires.has(grant.source.wireId) && hasFullControl(grant) && grant.asks === null;

/** Whether a viewer controls a card in full, as `visibleGraph` reads it to show who else has access. */
export function controlsCard(
  graph: Graph,
  viewer: MemberId,
  cardId: CardId,
  now: number,
  authority = graph,
): boolean {
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, cardTarget(cardId), now)
    .grants.filter((grant) => leaves.has(grant.leafId))
    .some(isOutright(authority));
}

/**
 * Whether a viewer runs an op of `control` on a card outright (no Ask), as `shownCard` reads key names. A write passes
 * the passkey of its session; the map passes `true`, so a Wire that needs a passkey still shows its key names there.
 */
function controlRunner(graph: Graph, viewer: MemberId, cardId: CardId, now: number, passkey: boolean) {
  const leaves = callerLeaves(graph, viewer);
  const grants = effectiveAudience(graph, cardTarget(cardId), now).grants.filter(
    (grant) =>
      leaves.has(grant.leafId) &&
      grant.level === "control" &&
      grant.asks === null &&
      (!grant.needsPasskey || passkey),
  );
  return (op: string) =>
    grants.some((grant) => grant.ops === null || grant.ops.some((pattern) => opPatternCovers(pattern, op)));
}

/**
 * Whether a viewer learns the name of `key` of a card: it lists the keys (`secrets.list`) or reads that key. `passkey`
 * is the passkey of the session that acts: `true` only to render the map, the caller's own on a write.
 */
export function seesKey(
  graph: Graph,
  viewer: MemberId,
  cardId: CardId,
  key: string,
  now: number,
  passkey: boolean,
): boolean {
  const runs = controlRunner(graph, viewer, cardId, now, passkey);
  return runs("secrets.list") || runs(secretReadOp(key)) || runs(valueReadOp(key));
}

/**
 * A card as a viewer who does not read the whole map sees it: the key names of its `values_meta` and any
 * `{secret:KEY}` / `{value:KEY}` inside its `http` Actions only when the viewer may list them (`secrets.list`) or read
 * that key one by one, as `secrets.list` answers. So a viewer or a Wire for one key never learns sibling key names.
 * `cards` are the cards that the viewer sees: the stores behind "Out of date" name no other one.
 */
export function shownCard(
  graph: Graph,
  viewer: MemberId,
  whole: Card,
  now: number,
  cards: ReadonlySet<string>,
): Card {
  const card = withoutHiddenStores(whole, cards);
  const meta = card.capabilities.values_meta;
  const actions = card.capabilities.actions;
  const keys = meta?.config["keys"];
  const hasMetaKeys = meta !== undefined && isJsonObject(keys);
  const hasActions = actions !== undefined && isJsonObject(actions.config);
  if (!hasMetaKeys && !hasActions) return card;
  const runs = controlRunner(graph, viewer, card.id, now, true);
  if (runs("secrets.list")) return card;
  const canRead = (kind: "secret" | "value", key: string) =>
    kind === "secret" ? runs(secretReadOp(key)) : runs(valueReadOp(key));
  const maskRefs = (text: string) =>
    fillKeyRefs(text, (ref) =>
      canRead(ref.kind, ref.key) ? `{${ref.kind}:${ref.key}}` : `{${ref.kind}:${HIDDEN_KEY}}`,
    );
  let nextCaps = card.capabilities;
  if (hasMetaKeys) {
    const shown = Object.fromEntries(
      Object.entries(keys).filter(([key]) => runs(secretReadOp(key)) || runs(valueReadOp(key))),
    );
    nextCaps = { ...nextCaps, values_meta: { ...meta, config: { ...meta.config, keys: shown } } };
  }
  if (hasActions) {
    let changed = false;
    const maskedActions: Record<string, store.Json> = {};
    for (const [name, entry] of Object.entries(actions.config)) {
      if (!isJsonObject(entry) || entry["kind"] !== "http") {
        maskedActions[name] = entry as store.Json;
        continue;
      }
      let nextEntry: Record<string, store.Json> = entry as Record<string, store.Json>;
      if (isJsonObject(entry["headers"])) {
        const headers: Record<string, string> = {};
        let headersChanged = false;
        for (const [h, v] of Object.entries(entry["headers"])) {
          if (typeof v === "string") {
            const masked = maskRefs(v);
            if (masked !== v) headersChanged = true;
            headers[h] = masked;
          }
        }
        if (headersChanged) {
          nextEntry = { ...nextEntry, headers };
          changed = true;
        }
      }
      if (typeof entry["body"] === "string") {
        const masked = maskRefs(entry["body"]);
        if (masked !== entry["body"]) {
          nextEntry = { ...nextEntry, body: masked };
          changed = true;
        }
      }
      maskedActions[name] = nextEntry;
    }
    if (changed) nextCaps = { ...nextCaps, actions: { ...actions, config: maskedActions } };
  }
  return nextCaps === card.capabilities ? card : { ...card, capabilities: nextCaps };
}

/** Expose only revision and progress. Retained files, callers, hostnames and retirement plans stay private. */
export function visibleReleases(
  sql: SqlStorage,
  cards: readonly Pick<Card, "id">[],
  releases = releaseRows(sql),
): V3State["siteReleases"] {
  const summaries = new Map<string, V3State["siteReleases"][string]>();
  for (const { id } of cards) {
    const row = releases.get(id)?.[0];
    if (row)
      summaries.set(id, {
        revision: row.revision,
        state: row.state,
        active: row.active,
        page: row.page === 1,
        ...(row.known === 1 && row.current === 1 ? { known: true as const } : {}),
      });
  }
  return Object.fromEntries(summaries);
}

const severalApprovers = (map: PolicyMap, wires: readonly Wire[]) =>
  Object.fromEntries(
    wires.flatMap(({ id }) => {
      const { requirements = [] } = map.conditions(id) as { requirements?: readonly WireRequirement[] };
      const all = requirements.flatMap((row) => (row.kind === "approval" ? [row.memberId] : []));
      return all.length > 1 ? [[id, all] as const] : [];
    }),
  );

/** The open looks of the viewer, and those into the cards that they control. Nothing where there are none. */
function looksFor(sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): Pick<V3State, "looks"> {
  const ends = (cardId: CardId) => {
    const requirements = [{ ...cardTarget(cardId), level: "control", op: "card.look_end" } as const];
    return (
      graph.cards.has(cardId) &&
      evaluateRule(graph, { caller: viewer, passkey: true, requirements }, now).verdict === "run"
    );
  };
  const looks = openLooks(sql, now).filter(({ caller, cardId }) => caller === viewer || ends(cardId));
  return looks.length > 0 ? { looks } : {};
}

/** The whole map for a reader of it by `op`, else what the viewer reaches. Each Member as the viewer may see it. */
export function seenMap(graph: Graph, viewer: MemberId, op: string, now: number) {
  const seen = holdsTopRoom(graph, viewer, op, now)
    ? {
        rooms: [...graph.rooms.values()],
        cards: [...graph.cards.values()],
        wires: [...graph.wires.values()],
        members: [...graph.members.values()],
      }
    : visibleGraph(graph, viewer, now);
  return { ...seen, members: shownMembers(graph, seen.members, viewer, now) };
}

export function readState(
  sql: SqlStorage,
  graph: Graph,
  viewer: MemberId,
  now: number,
  liveOf?: (placeId: CardId) => PlaceLive | null,
  map?: PolicyMap,
  repos: RepoDefaults = { previewTrust: "same-repo", entries: [] },
): V3State {
  const admin = holdsTopRoom(graph, viewer, READ_MAP, now);
  const { rooms, cards, wires, members } = map?.visible ?? seenMap(graph, viewer, READ_MAP, now);
  const shown = new Set(members.map((member) => member.id));
  const pauseMode = pauseModeOf(sql);
  const seenCards = new Set<string>(cards.map(({ id }) => id));
  const screens = screensOf(graph, viewer, now, (id) => seenCards.has(id));
  const uiLayout: Record<string, store.Json> = {};
  // The tiles name Rooms and cards, so each viewer gets the places of what they see.
  const here = new Set([...rooms.map(({ id }) => `room:${id}`), ...cards.map(({ id }) => `card:${id}`)]);
  for (const { scope } of admin
    ? sql.exec<{ scope: string }>("SELECT scope FROM ui_layout ORDER BY scope")
    : screens.map(({ tiles }) => ({ scope: tiles }))) {
    const body = store.getLayout(sql, scope);
    if (body !== null)
      uiLayout[scope] = admin
        ? body
        : (tilesSeen(decodeTiles(body), (target) => here.has(targetKey(target))) as unknown as store.Json);
  }
  const cardIds = new Set<string>(cards.map((card) => card.id));
  const shownCards = (admin ? cards : cards.map((card) => shownCard(graph, viewer, card, now, cardIds))).map(
    showsRepos(() => graph.cards.values(), repos),
  );
  const liveMachines: Record<string, PlaceLive> = {};
  if (liveOf !== undefined) {
    for (const card of shownCards) {
      if (!isMachineCard(card)) continue;
      const live = liveOf(card.id);
      if (live !== null) liveMachines[card.id] = live;
    }
  }
  const releases = releaseRows(sql);
  const recipes = recipeMap(sql, cards);
  const apps = passiveEnvInputs(
    graph,
    viewer,
    now,
    cards.map((card) => card.id),
    recipes.inputs,
  );
  // Recipes and store rows are outside the graph. Include only the checkable apps and the viewer's
  // passive grants on their sources, with the last write of each source. Never fingerprint a value, even a plain one.
  const sourceIds = new Set(apps.flatMap((app) => [...envStoreIds(app)]));
  const leaves = callerLeaves(graph, viewer);
  const written = store.storeRevisions(sql);
  const sources = shownCards
    .filter((card) => sourceIds.has(card.id))
    .map((card) => [
      card.id,
      card.capabilities.values_meta?.config,
      Object.hasOwn(written, card.id) ? written[card.id] : null,
      effectiveAudience(graph, cardTarget(card.id), now)
        .grants.filter((g) => leaves.has(g.leafId) && !g.needsPasskey && g.asks === null)
        .map((g) => [g.level, g.ops]),
    ]);
  const storesRevision = digest(JSON.stringify([viewer, apps, sources]));
  const heads = siteHeads(sql);
  const views = viewsFor(
    { ordinary: loadGraph(sql), ...(map ? { graph: map.display, authority: map.authority } : { graph }) },
    { rooms, cards, members, wires },
    screens.map(({ id }) => id),
    now,
  );
  return {
    rooms,
    cards: shownCards,
    members,
    // The edges of identities and sets alike: `setId` names the identity or set.
    memberEdges: members.flatMap((member) =>
      childrenOf(member)
        .filter((memberId) => shown.has(memberId))
        .map((memberId) => ({ setId: member.id, memberId })),
    ),
    wires,
    ...(map ? { approvers: severalApprovers(map, wires) } : {}),
    ...looksFor(sql, graph, viewer, now),
    uiLayout,
    screens,
    pauseMode,
    // Who reads the whole map also follows an address whose Card is gone.
    pageClosures: pageStatus(sql, admin ? undefined : new Set(shownCards.map((card) => card.id)), now),
    admin,
    ...(views ? { views } : {}),
    viewer,
    pendingAsksCount: answerableAsks(sql, graph, viewer, now).length,
    siteMeta: cachedMetas(sql, cards, now),
    emptySites: shownCards.filter((card) => heads.get(card.id) === "").map((card) => card.id),
    siteReleases: visibleReleases(sql, shownCards, releases),
    placements: Object.fromEntries(
      [...placements(sql, shownCards, undefined, graph, releases)].map(([id, placement]) => [
        id,
        placement.lastDeploy &&
        placement.lastDeploy !== graph.cards.get(id as CardId)?.placeId &&
        !cards.some((card) => card.id === placement.lastDeploy)
          ? { ...placement, lastDeploy: null, hidden: true }
          : placement,
      ]),
    ),
    recipeNeeds: recipes.recipeNeeds,
    recipeCards: apps.map((app) => app.cardId),
    storesRevision,
    cardHealth: cardHealthOf(sql, graph, cards),
    cardIssues: cardIssuesOf(sql, graph, cards, (cardId) =>
      controlsCard(graph, viewer, cardId, now, map?.authority),
    ),
    liveMachines,
    cardAlerts: cardAlertsOf(sql, shownCards, now),
  };
}

/** A layout body is grid data only. The cap keeps one tab from filling the Durable Object. */
export const LAYOUT_MAX_CHARS = 256 * 1024;

const Places = Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown));
export const LayoutWrite = Schema.Struct({
  /** The card of the Screen. */
  screen: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  /** What changes, key by key. null takes a place away. A key that is not here stays as it is (`ViewTilesPatch`). */
  tiles: Schema.Struct({ rooms: Places, slots: Places, windows: Places, display: Places }),
});
