// Canvas lenses: how the map answers one question at a time. A base lens (Clean, Links, Access, Placement) and two
// overlays (pending moves, env alerts) that draw over any base lens. A lens is inspection state of this tab only: no
// security check reads it, no op writes it, and the Durable Object never sees it. Precedence of what a tile shows:
// a spotlight wins over the search, and the search wins over the base lens.
import { maybeLook } from "./face.ts";
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  atLeast,
  cardTarget,
  effectiveAudience,
  higherLevel,
  inheritanceChain,
  isFullGrant,
  roomTarget,
  targetKey,
  type Card,
  type CardHealth,
  type CardId,
  type Graph,
  type Grant,
  type Level,
  type MemberId,
  type RoomId,
  type Target,
  cardLook,
  machinePlace,
  isMachineCard,
} from "@kitshn/core/client";
import { conventionStore, type AppEnvCheck } from "@kitshn/edge/store-env";
import { bindingsOf, isVault } from "../viewers/stores.ts";
import type { Activity } from "./activity.ts";
import { appKindOf } from "./app-ops.ts";
import { configDriftOf } from "./deployments.ts";
import { cardFace } from "./face.ts";
import { CELL_H, CELL_W, HEAD, PAD, cellOrigin, spanPx, type Box, type WindowPlace } from "./grid.ts";
import { placementWarning, type PlacementRecords } from "./placement.ts";
import { effectiveStatus, healthOf } from "./health.ts";
import { winHeadHeight } from "./FolderWindow.tsx";
import {
  PRIVATE_ROOM_ID,
  audienceLeaves,
  mapGrants,
  memberReach,
  type GridItem,
  type Highlight,
  type RoomBox,
} from "./model.ts";

// --- state -----------------------------------------------------------------------------------------------------

export const BASE_LENS_IDS = ["clean", "links", "access", "placement"] as const;
export type BaseLensId = (typeof BASE_LENS_IDS)[number];
export const LINK_KINDS = ["store", "needs", "peer"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
/** `edge`: the cards that run on no machine (the Worker, Cloudflare, stores). A card id: one machine. */
const isMachineOf = (card: Card | undefined) => card !== undefined && isMachineCard(card);

export type PlaceFilter = "all" | "edge" | CardId;

export type BaseLens =
  | { readonly id: "clean" }
  | { readonly id: "links"; readonly kinds: Readonly<Record<LinkKind, boolean>> }
  | { readonly id: "access"; readonly memberId: MemberId | null }
  | { readonly id: "placement"; readonly placeFilter: PlaceFilter; readonly problemsOnly: boolean };

export interface LensOverlays {
  /** Ghost cards, connectors and stickers of the moves that wait for an Ask (`UiPrefs.pendingOnMap`). */
  readonly pendingMoves: boolean;
  /** The `⚠ N env` tag of app cards whose env stops the next deploy (`UiPrefs.envAlerts`). */
  readonly envAlerts: boolean;
}

export const LENS_LABEL: Record<BaseLensId, string> = {
  clean: "Clean",
  links: "Links",
  access: "Access",
  placement: "Placement",
};
export const LINK_LABEL: Record<LinkKind, string> = { store: "Stores", needs: "Needs", peer: "Peers" };

const ALL_KINDS: Readonly<Record<LinkKind, boolean>> = { store: true, needs: true, peer: true };
export const CLEAN: BaseLens = { id: "clean" };

/** A base lens with its default filters. */
export function baseLens(id: BaseLensId): BaseLens {
  switch (id) {
    case "clean":
      return CLEAN;
    case "links":
      return { id, kinds: ALL_KINDS };
    case "access":
      return { id, memberId: null };
    case "placement":
      return { id, placeFilter: "all", problemsOnly: false };
  }
}

/** Whether the lens holds a filter that `Escape` clears before it returns to Clean. */
export function lensFilterSet(lens: BaseLens): boolean {
  switch (lens.id) {
    case "clean":
      return false;
    case "links":
      return LINK_KINDS.some((kind) => !lens.kinds[kind]);
    case "access":
      return lens.memberId !== null;
    case "placement":
      return lens.placeFilter !== "all" || lens.problemsOnly;
  }
}

/** One `Escape`: a set filter goes first, then the lens goes back to Clean. */
export const escapeLens = (lens: BaseLens): BaseLens => (lensFilterSet(lens) ? baseLens(lens.id) : CLEAN);

// --- per-tab persistence ---------------------------------------------------------------------------------------

/** The `sessionStorage` key of the base lens: per tab, never in `ui_layout`. */
export const LENS_STORAGE_KEY = "kitshn.ui.lens.v1";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Decodes a stored lens field by field: an unknown lens reads as Clean, a bad filter as its default. */
export function decodeLens(raw: string | null): BaseLens {
  let value: unknown = null;
  try {
    value = raw === null ? null : JSON.parse(raw);
  } catch {
    return CLEAN;
  }
  if (!isRecord(value)) return CLEAN;
  const id = BASE_LENS_IDS.find((each) => each === value.id);
  switch (id) {
    case undefined:
    case "clean":
      return CLEAN;
    case "links": {
      const kinds = isRecord(value.kinds) ? value.kinds : {};
      return {
        id,
        kinds: Object.fromEntries(
          LINK_KINDS.map((kind) => [kind, typeof kinds[kind] === "boolean" ? kinds[kind] : true]),
        ) as Record<LinkKind, boolean>,
      };
    }
    case "access":
      return { id, memberId: typeof value.memberId === "string" ? (value.memberId as MemberId) : null };
    case "placement":
      return {
        id,
        placeFilter: typeof value.placeFilter === "string" ? (value.placeFilter as PlaceFilter) : "all",
        problemsOnly: value.problemsOnly === true,
      };
  }
}

/** The lens with every id that the graph no longer holds (a deleted Member or machine) back at its default. */
export function liveLens(lens: BaseLens, graph: Graph): BaseLens {
  if (lens.id === "access" && lens.memberId !== null && !graph.members.has(lens.memberId))
    return { ...lens, memberId: null };
  if (
    lens.id === "placement" &&
    lens.placeFilter !== "all" &&
    lens.placeFilter !== "edge" &&
    !isMachineOf(graph.cards.get(lens.placeFilter))
  )
    return { ...lens, placeFilter: "all" };
  return lens;
}

export function readLens(): BaseLens {
  try {
    return decodeLens(sessionStorage.getItem(LENS_STORAGE_KEY));
  } catch {
    // Blocked storage (a private window or a sandbox) opens on Clean.
    return CLEAN;
  }
}

export function writeLens(lens: BaseLens): void {
  try {
    sessionStorage.setItem(LENS_STORAGE_KEY, JSON.stringify(lens));
  } catch {
    // Blocked storage forgets the lens on reload; the map still works.
  }
}

// --- links -----------------------------------------------------------------------------------------------------

export interface StoreLink {
  readonly storeId: CardId;
  readonly appId: CardId;
  /** Found by name (`<cardId>-secrets`, `<cardId>-values`), not wired on the map. */
  readonly byName: boolean;
}

/** Every store that reaches an app card, from the bindings on the map (K-808). Needs no call. */
export function storeLinks(graph: Graph): StoreLink[] {
  const links: StoreLink[] = [];
  const isStore = (id: string) => {
    const found = graph.cards.get(id as CardId);
    return found !== undefined && isVault(found);
  };
  for (const app of graph.cards.values()) {
    if (appKindOf(app) === null) continue;
    const bindings = bindingsOf(app);
    for (const storeId of bindings.stores ?? [])
      if (isStore(storeId)) links.push({ storeId: storeId as CardId, appId: app.id, byName: false });
    if (bindings.noConvention === true) continue;
    for (const kind of ["secret", "value"] as const) {
      const storeId = conventionStore(app.id, kind);
      if (isStore(storeId) && !(bindings.stores ?? []).includes(storeId))
        links.push({ storeId: storeId as CardId, appId: app.id, byName: true });
    }
  }
  return links;
}

/** What a check says of one link: the keys that the app takes from the store, and whether one fails or clashes. */
export function linkState(check: AppEnvCheck | undefined, storeId: string) {
  if (check === undefined) return { keys: null, bad: false, amb: false };
  const mine = check.keys.filter((key) => key.source?.storeId === storeId);
  return {
    keys: mine.length,
    bad: mine.some((key) => key.status === "invalid"),
    amb: check.keys.some((key) => key.status === "ambiguous" && key.candidates.includes(storeId)),
  };
}

export interface PeerLink {
  /** The machine whose daemon links to the cards. */
  readonly placeId: CardId;
  /** Where the Wires sit: one card, or the Room or Folder whose cards the machine reaches through them. */
  readonly target: Target;
  /** The best level of those Wires. */
  readonly level: Level;
  /** The cards on another machine that the machine reaches through Wires on `target`. */
  readonly cards: readonly CardId[];
}

/** The Wires that the top Room gives every card: the lenses leave them out, or they would reach every tile. */
const belowTop = (grant: Grant) =>
  !(grant.source.on.targetKind === "room" && grant.source.on.targetId === KITSHN_ROOM_ID);

/** Whether the card sits in the Room, directly or in one of its Folders. */
const sitsIn = (graph: Graph, cardId: CardId, roomId: RoomId) => {
  const room = targetKey(roomTarget(roomId));
  return inheritanceChain(graph, cardTarget(cardId)).some((link) => targetKey(link) === room);
};

/**
 * The cards on another machine that each machine's daemon reaches through `kitshn link`, as `reachOf` in
 * packages/edge/src/v3/kernel/connect.ts reads them: the full-level grants of the machine's place leaf. One link per
 * Wire target, so a Room Wire draws one arrow to its Room and not one to each card in it. Wires on the top Room are
 * left out: they reach every card, so they would tie each machine to the whole map. Known limit: the map does not know
 * which card has a tunnel or a claimed address, so it draws a link that the Worker may not offer yet. Revisit if
 * `GET /api/state` ever carries the reach of each machine.
 */
export function peerLinks(graph: Graph, now: number): PeerLink[] {
  const placeOfLeaf = new Map<MemberId, CardId>();
  for (const member of graph.members.values())
    if (
      member.kind === "leaf" &&
      member.verifier === "place" &&
      maybeLook(graph.cards.get(member.externalId as CardId)) === "place"
    )
      placeOfLeaf.set(member.id, member.externalId as CardId);
  if (placeOfLeaf.size === 0) return [];
  const links = new Map<string, { placeId: CardId; target: Target; level: Level; cards: Set<CardId> }>();
  for (const card of graph.cards.values()) {
    const host = machinePlace(card);
    if (host === null) continue;
    for (const grant of effectiveAudience(graph, cardTarget(card.id), now).grants) {
      const placeId = placeOfLeaf.get(grant.leafId);
      if (placeId === undefined || placeId === host || !isFullGrant(grant) || !belowTop(grant)) continue;
      const key = `${placeId}>${targetKey(grant.source.on)}`;
      const seen = links.get(key);
      if (seen === undefined)
        links.set(key, { placeId, target: grant.source.on, level: grant.level, cards: new Set([card.id]) });
      else {
        seen.level = higherLevel(seen.level, grant.level);
        seen.cards.add(card.id);
      }
    }
  }
  return [...links.values()].map((link) => ({ ...link, cards: [...link.cards] }));
}

/** The recipe `needs` (app card → the cards that it needs) whose both cards are on the map. */
export function needsLinks(
  graph: Graph,
  recipeNeeds: Readonly<Record<string, readonly CardId[]>>,
): { readonly appId: CardId; readonly neededId: CardId }[] {
  return Object.entries(recipeNeeds).flatMap(([appId, needed]) =>
    graph.cards.has(appId as CardId)
      ? needed
          .filter((neededId) => graph.cards.has(neededId))
          .map((neededId) => ({ appId: appId as CardId, neededId }))
      : [],
  );
}

// --- resolved lens ---------------------------------------------------------------------------------------------

export type EdgeKind = LinkKind | "tether";
/**
 * An end of an edge, as `targetKey` writes it: a card, or the Room or Folder that a peer link reaches through a Room
 * Wire. A Room and a card may share an id, so the kind is part of the end.
 */
export type EdgeEnd = `card:${string}` | `room:${string}`;
export const cardEnd = (cardId: CardId): EdgeEnd => `card:${cardId}`;
export const roomEnd = (roomId: RoomId): EdgeEnd => `room:${roomId}`;
/** The card of a card end; null for a Room end. */
export const endCard = (end: EdgeEnd): CardId | null =>
  end.startsWith("card:") ? (end.slice("card:".length) as CardId) : null;
/** `focus`: the edge touches the focused card and shows its pill. `dim`: another card has the focus. */
export type EdgeState = "focus" | "rest" | "dim";

export interface LensEdge {
  readonly key: string;
  readonly kind: EdgeKind;
  readonly from: EdgeEnd;
  readonly to: EdgeEnd;
  /** The cards that the edge lights: its two cards, or a machine and the cards that it reaches in a Room. */
  readonly cards: readonly CardId[];
  /** Store links only: found by name, a failing key, or a key that two stores give. */
  readonly tone: "by-name" | "bad" | "amb" | null;
  /** The midpoint pill, shown only while the edge has the focus. */
  readonly label: string | null;
  readonly arrow: boolean;
  readonly state: EdgeState;
}

/** A gate on the Wires that reach a card: a passkey, an Ask, an end time, or a list of ops. */
export type Pip = "passkey" | "asks" | "timed" | "ops";
export const PIP_GLYPH: Record<Pip, string> = { passkey: "🔑", asks: "✋", timed: "⏱", ops: "⚙" };
export const PIP_TEXT: Record<Pip, string> = {
  passkey: "needs a passkey",
  asks: "asks for approval",
  timed: "ends at a set time",
  ops: "only some ops",
};

/** `hit`: the lens points at the tile. `dim`: the lens points elsewhere. `dim-soft`: the tile is outside the answer. */
export type TileTone = "hit" | "dim" | "dim-soft" | null;

export interface TileLens {
  readonly tone: TileTone;
  /**
   * Placement problems: coral for a card that is down, failed, out of memory or crash looping; amber for an unknown
   * status of a card that reports one, a failed health check, a blocking env or a config that is out of date.
   */
  readonly outline: "problem" | "warn" | null;
  /** The level of the highlighted Member (Access) or the spotlight, as the CTRL/USE/VIEW mark. */
  readonly tier: Level | null;
  readonly pips: readonly Pip[];
  /** Placement: where the card runs, with a palette slot that stays the same for a machine. */
  readonly host: { readonly label: string; readonly slot: number } | null;
  /** Access overview: `everyone` reaches the card; `danger` when it gives more than view. */
  readonly public: "public" | "danger" | null;
}

export interface ResolvedLens {
  /** The highlight that dims Rooms and tiles: the spotlight, the search, or the Member of the Access lens. */
  readonly highlight: Highlight | null;
  readonly tiles: ReadonlyMap<CardId, TileLens>;
  readonly edges: readonly LensEdge[];
  /** K-808: a Private store that an app reads blooms like a card that gained a Wire. */
  readonly bloomedStores: ReadonlySet<CardId>;
  /** The env keys that stop the next deploy of each app card, while the Env alerts overlay is on. */
  readonly envTags: ReadonlyMap<CardId, number>;
  /** The sentence that the lens live region reads. */
  readonly announce: string;
}

export interface LensInput {
  readonly graph: Graph;
  readonly now: number;
  readonly lens: BaseLens;
  readonly overlays: LensOverlays;
  /** The spotlight or search highlight: it wins over the base lens. */
  readonly override: Highlight | null;
  readonly recipeNeeds: Readonly<Record<string, readonly CardId[]>>;
  readonly placements?: PlacementRecords;
  /** The Compose cards with a health problem (health.ts); a missing card is healthy. */
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  readonly checks: ReadonlyMap<CardId, AppEnvCheck>;
  readonly activity: ReadonlyMap<CardId, Activity>;
}

/** The part of a lens that does not change while the pointer moves: everything but the focus. */
export interface PreparedLens extends Omit<ResolvedLens, "edges"> {
  readonly lens: BaseLens;
  /** Every edge the lens draws, before the focus. `incident` edges show only around the focus (Clean, a machine). */
  readonly edges: readonly (Omit<LensEdge, "state"> & { readonly incident: boolean })[];
  /** The cards of each Folder, by its end: a Folder under the pointer focuses the edges of its cards too. */
  readonly folderCards: ReadonlyMap<EdgeEnd, readonly CardId[]>;
}

/** The deterministic palette slot of a machine (0–5); `edge` takes none. */
export const placeSlot = (placeId: CardId): number =>
  [...placeId].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7) % 6;

const PROBLEM_STATES = new Set(["offline", "stopped"]);

const NO_PIPS: readonly Pip[] = [];
const blankTile = (tone: TileTone): TileLens => ({
  tone,
  outline: null,
  tier: null,
  pips: NO_PIPS,
  host: null,
  public: null,
});

function pipsOf(grants: readonly Grant[], withOps: boolean): Pip[] {
  const pips: Pip[] = [];
  if (grants.some((grant) => grant.needsPasskey)) pips.push("passkey");
  if (grants.some((grant) => grant.asks !== null)) pips.push("asks");
  if (grants.some((grant) => grant.endsAt !== null)) pips.push("timed");
  if (withOps && grants.length > 0 && grants.every((grant) => grant.ops !== null)) pips.push("ops");
  return pips;
}

/** Everything a lens shows except what depends on the focused card. */
export function prepareLens(input: LensInput): PreparedLens {
  const { graph, now, overlays, override, checks, activity, cardHealth } = input;
  const lens = liveLens(input.lens, graph);
  const stores = storeLinks(graph);
  const bloomedStores = new Set(
    stores
      .map((link) => link.storeId)
      .filter((storeId) => graph.cards.get(storeId)?.roomId === PRIVATE_ROOM_ID),
  );
  const envTags = new Map<CardId, number>();
  if (overlays.envAlerts)
    for (const [appId, check] of checks)
      if (check.blocksDeploy.length > 0 && graph.cards.has(appId))
        envTags.set(appId, check.blocksDeploy.length);

  const storeEdge = (link: StoreLink, incident: boolean) => {
    const state = linkState(checks.get(link.appId), link.storeId);
    return {
      key: `store ${link.storeId}>${link.appId}`,
      kind: "store" as const,
      from: cardEnd(link.storeId),
      to: cardEnd(link.appId),
      cards: [link.storeId, link.appId],
      tone: state.bad
        ? ("bad" as const)
        : state.amb
          ? ("amb" as const)
          : link.byName
            ? ("by-name" as const)
            : null,
      label: state.keys === null ? null : `${state.keys} ${state.keys === 1 ? "key" : "keys"}`,
      arrow: false,
      incident,
    };
  };

  const edges: PreparedLens["edges"][number][] = [];
  const tiles = new Map<CardId, TileLens>();
  let highlight: Highlight | null = override;
  let announce = `${LENS_LABEL[lens.id]} lens`;

  switch (lens.id) {
    case "clean":
      // K-808: the store links of the store or app under the pointer, or of the one selected card.
      for (const link of stores) edges.push(storeEdge(link, true));
      break;
    case "links": {
      if (lens.kinds.store) for (const link of stores) edges.push(storeEdge(link, false));
      if (lens.kinds.needs)
        for (const { appId, neededId } of needsLinks(graph, input.recipeNeeds))
          edges.push({
            key: `needs ${appId}>${neededId}`,
            kind: "needs",
            from: cardEnd(appId),
            to: cardEnd(neededId),
            cards: [appId, neededId],
            tone: null,
            label: "needs",
            arrow: true,
            incident: false,
          });
      if (lens.kinds.peer)
        for (const { placeId, target, level, cards } of peerLinks(graph, now)) {
          const key = `peer ${placeId}>${targetKey(target)}`;
          const peerEdge = {
            kind: "peer" as const,
            from: cardEnd(placeId),
            tone: null,
            arrow: true,
            incident: false,
          };
          // A machine inside the Room of its Wire would point at the Room that holds it: it points at each card instead.
          if (target.targetKind === "room" && sitsIn(graph, placeId, target.targetId)) {
            for (const cardId of cards)
              edges.push({
                ...peerEdge,
                key: `${key}>${cardId}`,
                to: cardEnd(cardId),
                cards: [placeId, cardId],
                label: `peer · ${level}`,
              });
            continue;
          }
          edges.push({
            ...peerEdge,
            key,
            to: target.targetKind === "room" ? roomEnd(target.targetId) : cardEnd(target.targetId),
            cards: [placeId, ...cards],
            label:
              target.targetKind === "room"
                ? `peer · ${level} · ${cards.length} ${cards.length === 1 ? "card" : "cards"}`
                : `peer · ${level}`,
          });
        }
      const linked = new Set(edges.flatMap((edge) => edge.cards));
      if (override === null)
        for (const card of graph.cards.values())
          tiles.set(card.id, blankTile(linked.has(card.id) ? "hit" : "dim-soft"));
      announce = `Links lens: ${edges.length} ${edges.length === 1 ? "link" : "links"}`;
      break;
    }
    case "access": {
      const member = lens.memberId === null ? undefined : graph.members.get(lens.memberId);
      if (member !== undefined) {
        const reach = memberReach(graph, member.id, now);
        highlight ??= reach;
        const leaves = audienceLeaves(graph, member.id);
        for (const card of graph.cards.values()) {
          const tier = reach.cards.get(card.id) ?? null;
          const mine = [...mapGrants(graph, cardTarget(card.id), now)].filter((grant) =>
            leaves.has(grant.leafId),
          );
          tiles.set(card.id, {
            ...blankTile(null),
            tier,
            pips: tier === null ? NO_PIPS : pipsOf(mine, true),
          });
        }
        announce = `Access lens: ${member.name} reaches ${reach.cards.size} ${reach.cards.size === 1 ? "card" : "cards"}`;
      } else {
        let open = 0;
        for (const card of graph.cards.values()) {
          const grants = [...mapGrants(graph, cardTarget(card.id), now)];
          const everyone = grants.filter((grant) => grant.leafId === EVERYONE_MEMBER_ID);
          const danger = everyone.some((grant) => atLeast(grant.level, "use") || !belowTop(grant));
          // An op-scoped or asks-gated view grant is not a public view: the green pill means anyone can open it.
          const publicView = everyone.some(isFullGrant);
          if (danger || publicView) open += 1;
          tiles.set(card.id, {
            ...blankTile(null),
            pips: pipsOf(grants.filter(belowTop), false),
            public: danger ? "danger" : publicView ? "public" : null,
          });
        }
        announce = `Access lens: ${open} public ${open === 1 ? "card" : "cards"}`;
      }
      break;
    }
    case "placement": {
      const { placeFilter, problemsOnly } = lens;
      let shown = 0;
      for (const card of graph.cards.values()) {
        // The edge is no machine: its cards show as `edge`, with no tether.
        const host = machinePlace(card);
        const place = host === null ? undefined : graph.cards.get(host);
        const health = healthOf(cardHealth, card.id);
        const warning = placementWarning(card, input.placements);
        const status = effectiveStatus(cardFace(card).status, health);
        // Stores, repos and zones report no status, so their `unknown` is no warning.
        const reportsStatus = health !== undefined || appKindOf(card) !== null || cardLook(card) === "place";
        const failed = activity.get(card.id)?.state === "failed";
        const env = checks.get(card.id)?.blocksDeploy.length ?? 0;
        const outline =
          PROBLEM_STATES.has(status) || failed
            ? "problem"
            : warning || (status === "unknown" && reportsStatus) || env > 0 || configDriftOf(card) !== null
              ? "warn"
              : null;
        const onFilter =
          placeFilter === "all" || (placeFilter === "edge" ? host === null : host === placeFilter);
        const hit = onFilter && (!problemsOnly || outline !== null);
        if (hit) shown += 1;
        tiles.set(card.id, {
          ...blankTile(placeFilter === "all" && !problemsOnly ? null : hit ? "hit" : "dim"),
          outline: hit ? outline : null,
          host: warning
            ? null
            : host === null
              ? { label: "edge", slot: -1 }
              : place
                ? { label: `@${cardFace(place).title}`, slot: placeSlot(host) }
                : null,
        });
        // A machine on its own, or under the pointer: a tether from it to each card that it runs.
        if (!warning && place && host !== null && host !== card.id)
          edges.push({
            key: `tether ${host}>${card.id}`,
            kind: "tether",
            from: cardEnd(host),
            to: cardEnd(card.id),
            cards: [host, card.id],
            tone: null,
            label: null,
            arrow: false,
            incident: placeFilter !== host,
          });
      }
      const where =
        placeFilter === "all"
          ? "every machine"
          : placeFilter === "edge"
            ? "the edge"
            : cardFace(graph.cards.get(placeFilter)!).title;
      announce = `Placement lens: ${where}, ${shown} ${shown === 1 ? "card" : "cards"}${problemsOnly ? " with problems" : ""}`;
      break;
    }
  }

  // The spotlight, the search or the Member decides the tone and the tier of every tile. The gate pips belong to the
  // lens answer, so a spotlight or a search that takes over drops them with the tiers they sat beside.
  if (highlight !== null)
    for (const card of graph.cards.values()) {
      const base = tiles.get(card.id) ?? blankTile(null);
      tiles.set(card.id, {
        ...base,
        tone: highlight.cards.has(card.id) ? "hit" : "dim",
        tier: highlight.cards.get(card.id) ?? null,
        pips: highlight === override ? NO_PIPS : base.pips,
      });
    }

  const folderCards = new Map<EdgeEnd, CardId[]>();
  for (const card of graph.cards.values())
    if (graph.rooms.get(card.roomId)?.parentRoomId != null) {
      const end = roomEnd(card.roomId);
      folderCards.set(end, [...(folderCards.get(end) ?? []), card.id]);
    }

  return { lens, highlight, tiles, edges, folderCards, bloomedStores, envTags, announce };
}

/**
 * The lens around the focus: the card, Room or Folder under the pointer, or the one selected card. Links: the focus
 * and its neighbours light, the rest dims, and only the edges of the focus show their pills. A card inside the Room
 * of a peer link focuses that link too, and a Folder focuses the edges of its cards, which end on its tile.
 */
export function focusLens(prepared: PreparedLens, focus: EdgeEnd | null): ResolvedLens {
  const focusCard = focus === null ? null : endCard(focus);
  const focusCards: readonly CardId[] =
    focus === null ? [] : focusCard !== null ? [focusCard] : (prepared.folderCards.get(focus) ?? []);
  const touches = (edge: Pick<LensEdge, "from" | "to" | "cards">) =>
    focus !== null &&
    (edge.from === focus || edge.to === focus || focusCards.some((cardId) => edge.cards.includes(cardId)));
  const edges: LensEdge[] = prepared.edges.flatMap(({ incident, ...edge }) => {
    if (incident && !touches(edge)) return [];
    const state: EdgeState = touches(edge)
      ? "focus"
      : focus !== null && prepared.lens.id === "links"
        ? "dim"
        : "rest";
    return [{ ...edge, state }];
  });
  let tiles = prepared.tiles;
  if (prepared.lens.id === "links" && prepared.highlight === null && focus !== null && edges.some(touches)) {
    const near = new Set<CardId>(edges.filter(touches).flatMap((edge) => edge.cards));
    for (const cardId of focusCards) near.add(cardId);
    const next = new Map<CardId, TileLens>();
    // A tile whose tone stays keeps its object, so the memoized tiles of the map do not render again on each hover.
    for (const [cardId, tile] of prepared.tiles) {
      const tone = near.has(cardId) ? "hit" : "dim";
      next.set(cardId, tile.tone === tone ? tile : { ...tile, tone });
    }
    tiles = next;
  }
  return {
    highlight: prepared.highlight,
    tiles,
    edges,
    bloomedStores: prepared.bloomedStores,
    envTags: prepared.envTags,
    announce: prepared.announce,
  };
}

export const resolveLens = (input: LensInput, focus: EdgeEnd | null): ResolvedLens =>
  focusLens(prepareLens(input), focus);

// --- geometry --------------------------------------------------------------------------------------------------

/**
 * Where an edge ends: a card tile, the tile of the closed Folder that holds the card, or the outer frame of a Room or
 * of an open Folder window. The `key` is shared by the ends that sit on the same box, so an edge between two of them
 * draws nothing.
 */
export interface Anchor {
  readonly key: string;
  readonly box: Box;
}

export interface OpenWindow {
  readonly roomId: RoomId;
  readonly place: WindowPlace;
  readonly items: readonly GridItem[];
}

const rectBox = (
  origin: { x: number; y: number },
  rect: { col: number; row: number; w: number; h: number },
): Box => {
  const { x, y } = cellOrigin(rect);
  return { x: origin.x + x, y: origin.y + y, width: spanPx(rect.w, CELL_W), height: spanPx(rect.h, CELL_H) };
};

/**
 * The anchor of every card and Room on the map. A card in a closed Folder ends at the Folder tile, in an open one at
 * its cell. A top-level Room ends at its outer frame, a closed Folder at its tile, and an open Folder at its window.
 */
export function edgeAnchors(
  boxes: readonly RoomBox[],
  open: OpenWindow | null,
): ReadonlyMap<EdgeEnd, Anchor> {
  const anchors = new Map<EdgeEnd, Anchor>();
  const windowCells = new Map<CardId, Box>();
  if (open !== null) {
    const head = winHeadHeight(open.place.cols);
    for (const item of open.items)
      if (item.kind === "card")
        windowCells.set(
          item.card.id,
          rectBox({ x: open.place.x + PAD, y: open.place.y + head + PAD }, item.rect),
        );
    // The window grows to its packed rows, as FolderWindow draws it.
    const rows = Math.max(open.place.rows, ...open.items.map((item) => item.rect.row + item.rect.h));
    anchors.set(roomEnd(open.roomId), {
      key: roomEnd(open.roomId),
      box: {
        x: open.place.x,
        y: open.place.y,
        width: PAD * 2 + spanPx(open.place.cols, CELL_W),
        height: head + PAD * 2 + spanPx(rows, CELL_H),
      },
    });
  }
  for (const box of boxes) {
    anchors.set(roomEnd(box.room.id), {
      key: roomEnd(box.room.id),
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
    });
    const origin = { x: box.x + PAD, y: box.y + HEAD + PAD };
    for (const item of box.items) {
      if (item.kind === "card") {
        anchors.set(cardEnd(item.card.id), {
          key: targetKey(cardTarget(item.card.id)),
          box: rectBox(origin, item.rect),
        });
        continue;
      }
      const tile = rectBox(origin, item.rect);
      const folder = { key: `folder:${item.room.id}`, box: tile };
      if (open?.roomId !== item.room.id) anchors.set(roomEnd(item.room.id), folder);
      for (const card of item.cards) {
        const cell = open?.roomId === item.room.id ? windowCells.get(card.id) : undefined;
        anchors.set(
          cardEnd(card.id),
          cell === undefined ? folder : { key: targetKey(cardTarget(card.id)), box: cell },
        );
      }
    }
  }
  return anchors;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}
type Side = "left" | "right" | "top" | "bottom";
/** The outward normal of each side of a box. */
const NORMAL: Record<Side, Point> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
};

/** The spacing of the ports that share one side of a box, in world pixels. */
export const PORT_GAP = 14;
/** How far the ports of a tile lean from the middle of its side toward their other ends (0 to 1). */
const TILE_LEAN = 0.6;
/** The ports of a side keep this far from its corners. */
const CORNER = 14;
/** Two facing sides closer than this leave no room for the curve and its arrowhead: the edge hops over the gap. */
const HOP_GAP = 30;
/** The length of the dart of each kind that draws one; its width follows. */
const HEAD_LEN: Partial<Record<EdgeKind, number>> = { peer: 13, needs: 11 };
/** The radius of the origin dot on the source border. */
export const DOT_R = 3.5;

export interface EdgeGeometry {
  readonly edge: LensEdge;
  /** The cubic Bézier from the source border to the dart (or the target border). */
  readonly path: string;
  /** Where the curve leaves the source border: the origin dot. */
  readonly start: Point;
  /** The dart on the target border, for an edge with an arrow. */
  readonly head: string | null;
  /** The point of the curve at t = 0.5. */
  readonly mid: Point;
  /** Where its pill sits: on `mid`, or just above it when the curve is shorter than the pill. */
  readonly label: Point;
}

const centreOf = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const along = (p: Point, n: Point, d: number): Point => ({ x: p.x + n.x * d, y: p.y + n.y * d });
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const fixed = (p: Point) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
const holds = (outer: Box, inner: Box) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

/** The point at `t` of the cubic Bézier `p0 p1 p2 p3`. */
export function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

/**
 * The sides that boxes with room between them leave and enter by: they face each other along the axis where they
 * stand farther apart. Neighbours closer than `HOP_GAP` leave no room for a dart between them, so the edge arches over
 * the gap: out of and into the top sides for boxes side by side, the right sides for stacked ones.
 */
function facingSides(a: Box, b: Box, arrow: boolean): readonly [Side, Side] {
  const gapX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
  const gapY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
  if (arrow && Math.max(gapX, gapY) < HOP_GAP) return gapX >= gapY ? ["top", "top"] : ["right", "right"];
  const ca = centreOf(a);
  const cb = centreOf(b);
  if (gapX >= gapY) return cb.x >= ca.x ? ["right", "left"] : ["left", "right"];
  return cb.y >= ca.y ? ["bottom", "top"] : ["top", "bottom"];
}

const SIDES: readonly Side[] = ["right", "left", "bottom", "top"];
const upright = (side: Side) => side === "left" || side === "right";

/** The extent of a side along it, kept `CORNER` from its corners, and the line it sits on. */
function sideSpan(box: Box, side: Side) {
  const start = upright(side) ? box.y : box.x;
  const length = upright(side) ? box.height : box.width;
  const inset = Math.min(CORNER, length / 4);
  const level =
    side === "left"
      ? box.x
      : side === "right"
        ? box.x + box.width
        : side === "top"
          ? box.y
          : box.y + box.height;
  return { lo: start + inset, hi: start + length - inset, mid: start + length / 2, level };
}

/** A point on a side: `cross` along it. */
const onSide = (box: Box, side: Side, cross: number): Point => {
  const { level } = sideSpan(box, side);
  return upright(side) ? { x: level, y: cross } : { x: cross, y: level };
};

/**
 * Where a lone edge meets a side: the point nearest the other end on a Room's side, and on a tile's side a point that
 * leans from the middle toward the other end, so a curve bends less and keeps clear of a Room tab above the tile.
 */
function idealCross(anchor: Anchor, side: Side, other: Box) {
  const { lo, hi, mid } = sideSpan(anchor.box, side);
  const centre = centreOf(other);
  const nearest = clamp(upright(side) ? centre.y : centre.x, lo, hi);
  return anchor.key.startsWith("room:") ? nearest : mid + (nearest - mid) * TILE_LEAN;
}

interface Curve {
  readonly start: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly end: Point;
  readonly tip: Point;
}

/**
 * The cubic Bézier from port `from` on side `out` to port `to` on side `into`: it leaves and enters at right angles, so
 * it bends as an S between facing sides and arches between two sides that face the same way. With a dart, the line
 * stops inside it, so its round cap never shows past the tip.
 */
function curveOf(from: Point, out: Side, to: Point, into: Side, headLen: number): Curve {
  const nOut = NORMAL[out];
  const nIn = NORMAL[into];
  const start = along(from, nOut, 1);
  const tip = along(to, nIn, headLen > 0 ? 3 : 1);
  const end = along(tip, nIn, headLen * 0.55);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  // Half the run along the exit, so a short curve and a long one bend alike; an arch rises with its span.
  const run = Math.abs(nOut.x * dx + nOut.y * dy);
  const bend =
    out === into
      ? Math.min(80, 22 + Math.hypot(dx, dy) * 0.3)
      : clamp(Math.max(run, 0.4 * Math.hypot(dx, dy)) * 0.5, 14, 220);
  return { start, c1: along(start, nOut, bend), c2: along(end, nIn, bend), end, tip };
}

const ROUTE_SAMPLES = 24;
/** What one sample of a curve inside a tile costs, in pixels of curve length: a detour shorter than this wins. */
const HIT_COST = 90;
/** The tab of a Room straddles its top border: its half height, and the width that the map keeps clear for it. */
const TAB_HALF = 16;
const TAB_WIDTH = 190;
/** An edge that meets a Room on its top border, where its tab sits, costs this much more. */
const TAB_COST = 120;

const inside = (box: Box, p: Point, pad: number) =>
  p.x > box.x - pad && p.x < box.x + box.width + pad && p.y > box.y - pad && p.y < box.y + box.height + pad;

/** The length of a curve, plus a toll for each sample inside a tile, its own two boxes among them. */
function routeCost(curve: Curve, obstacles: readonly Box[]): number {
  const { start, c1, c2, end } = curve;
  const xs = [start.x, c1.x, c2.x, end.x];
  const ys = [start.y, c1.y, c2.y, end.y];
  const area = {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
  // A Bézier stays inside the hull of its control points, so a tile outside it can take no hit.
  const near = obstacles.filter(
    (box) =>
      box.x < area.x + area.width &&
      box.x + box.width > area.x &&
      box.y < area.y + area.height &&
      box.y + box.height > area.y,
  );
  let length = 0;
  let hits = 0;
  let last = start;
  for (let i = 1; i <= ROUTE_SAMPLES; i += 1) {
    const p = cubicAt(start, c1, c2, end, i / ROUTE_SAMPLES);
    length += Math.hypot(p.x - last.x, p.y - last.y);
    if (i < ROUTE_SAMPLES && near.some((box) => inside(box, p, 2))) hits += 1;
    last = p;
  }
  return length + hits * HIT_COST;
}

/**
 * The sides of `a` and `b` that an edge leaves and enters by: of the 16 pairs, the one whose curve is shortest once each
 * tile it crosses adds its toll, so an edge goes around a tile in its way (a neighbour of its source, the Room it ends
 * on) rather than through it. A tie keeps the facing sides.
 */
function pickSides(a: Anchor, b: Anchor, headLen: number, tiles: readonly Box[]): readonly [Side, Side] {
  const facing = facingSides(a.box, b.box, headLen > 0);
  const obstacles = [...tiles.filter((box) => box !== a.box && box !== b.box), a.box, b.box];
  let best = facing;
  let bestCost = Infinity;
  for (const pair of [facing, ...SIDES.flatMap((out) => SIDES.map((into) => [out, into] as const))]) {
    const [out, into] = pair;
    const from = onSide(a.box, out, idealCross(a, out, b.box));
    const to = onSide(b.box, into, idealCross(b, into, a.box));
    const tab = (a.key.startsWith("room:") && out === "top") || (b.key.startsWith("room:") && into === "top");
    const cost = routeCost(curveOf(from, out, to, into, headLen), obstacles) + (tab ? TAB_COST : 0);
    if (cost < bestCost - 0.5) [best, bestCost] = [pair, cost];
  }
  return best;
}

interface Port {
  readonly index: number;
  readonly end: "from" | "to";
  readonly other: Box;
}

/** A pill wider than its curve would hide it: it rises above a curve shorter than this. */
const SHORT_CURVE = 140;

/**
 * The curve of each edge between the borders of its anchors (`curveOf`), by the sides that `pickSides` finds. The edges
 * that share a side of a box fan out along it, ordered by where their other ends lie, so they run like tidy cables and
 * never cross at the box. An edge inside one closed Folder, or between a box and a box inside it, has no curve.
 */
export function layoutEdges(
  edges: readonly LensEdge[],
  anchors: ReadonlyMap<EdgeEnd, Anchor>,
): EdgeGeometry[] {
  // What an edge should not cross: every card and closed Folder once, and the tab on the top border of each Room. A
  // Room's frame is no obstacle. Known limit: the tab's width is a guess (it follows the Room name); revisit if the map
  // ever measures its Room heads.
  const tiles: Box[] = [];
  const seen = new Set<string>();
  for (const { key, box } of anchors.values()) {
    if (seen.has(key)) continue;
    seen.add(key);
    tiles.push(
      key.startsWith("room:")
        ? {
            x: box.x + 8,
            y: box.y - TAB_HALF,
            width: Math.min(box.width / 2, TAB_WIDTH),
            height: TAB_HALF * 2,
          }
        : box,
    );
  }
  const drawn = edges.flatMap((edge) => {
    const a = anchors.get(edge.from);
    const b = anchors.get(edge.to);
    if (a === undefined || b === undefined || a.key === b.key || holds(a.box, b.box) || holds(b.box, a.box))
      return [];
    const headLen = edge.arrow ? (HEAD_LEN[edge.kind] ?? 11) : 0;
    const [fromSide, toSide] = pickSides(a, b, headLen, tiles);
    return [{ edge, a, b, fromSide, toSide, headLen }];
  });

  const sides = new Map<string, { anchor: Anchor; side: Side; ports: Port[] }>();
  const addPort = (anchor: Anchor, side: Side, port: Port) => {
    const key = `${anchor.key}|${side}`;
    const seen = sides.get(key);
    if (seen === undefined) sides.set(key, { anchor, side, ports: [port] });
    else seen.ports.push(port);
  };
  drawn.forEach(({ a, b, fromSide, toSide }, index) => {
    addPort(a, fromSide, { index, end: "from", other: b.box });
    addPort(b, toSide, { index, end: "to", other: a.box });
  });

  const portAt = new Map<string, Point>();
  for (const { anchor, side, ports } of sides.values()) {
    const { lo, hi } = sideSpan(anchor.box, side);
    const crossOf = (other: Box) => (upright(side) ? centreOf(other).y : centreOf(other).x);
    // The same order at both ends of a pair keeps facing cables parallel; on same-side arches, reversing the `to` end
    // nests outer arches over inner arches so parallel arches between close neighbours do not cross.
    ports.sort((p, q) => {
      const byOther = crossOf(p.other) - crossOf(q.other);
      if (byOther !== 0) return byOther;
      const cmp = drawn[p.index]!.edge.key < drawn[q.index]!.edge.key ? -1 : 1;
      const sameArch =
        p.end === "to" &&
        q.end === "to" &&
        drawn[p.index]!.fromSide === drawn[p.index]!.toSide &&
        drawn[q.index]!.fromSide === drawn[q.index]!.toSide;
      return sameArch ? -cmp : cmp;
    });
    const centre = ports.reduce((sum, port) => sum + idealCross(anchor, side, port.other), 0) / ports.length;
    const gap = ports.length > 1 ? Math.min(PORT_GAP, (hi - lo) / (ports.length - 1)) : 0;
    const span = gap * (ports.length - 1);
    const first = clamp(centre - span / 2, lo, hi - span);
    ports.forEach((port, i) =>
      portAt.set(`${port.index}:${port.end}`, onSide(anchor.box, side, first + i * gap)),
    );
  }

  return drawn.map(({ edge, fromSide, toSide, headLen }, index) => {
    const curve = curveOf(
      portAt.get(`${index}:from`)!,
      fromSide,
      portAt.get(`${index}:to`)!,
      toSide,
      headLen,
    );
    const { start, c1, c2, end, tip } = curve;
    let head: string | null = null;
    if (headLen > 0) {
      // A dart along the end tangent, which is the inward normal of the target side: tip, wing, notch, wing.
      const into = NORMAL[toSide];
      const back = along(tip, into, headLen);
      const across = { x: -into.y, y: into.x };
      const wing = headLen * 0.46;
      head = `M ${fixed(tip)} L ${fixed(along(back, across, wing))} L ${fixed(along(tip, into, headLen * 0.66))} L ${fixed(along(back, across, -wing))} Z`;
    }
    const mid = cubicAt(start, c1, c2, end, 0.5);
    const short = Math.hypot(tip.x - start.x, tip.y - start.y) < SHORT_CURVE;
    // Lift short-curve pills clear above the dart tip, start dot and curve peak so the arrowhead stays readable.
    const label = short ? { x: mid.x, y: Math.min(mid.y, tip.y, start.y) - 24 } : mid;
    return {
      edge,
      path: `M ${fixed(start)} C ${fixed(c1)}, ${fixed(c2)}, ${fixed(end)}`,
      start,
      head,
      mid,
      label,
    };
  });
}

/** The env of each app that the map may check with no Ask or passkey: only fetched while a lens needs it. */
export const needsEnvChecks = (lens: BaseLens, overlays: LensOverlays, focus: Card | undefined) =>
  overlays.envAlerts ||
  lens.id === "links" ||
  lens.id === "placement" ||
  (focus !== undefined && (appKindOf(focus) !== null || isVault(focus)));

/**
 * What the map's `stores.check` answers depend on: the checked cards, every app and vault card, the Wires and the
 * Members. A live update that touches none of them (machine stats, Jobs, Asks, health) keeps the answers, so an open
 * map no longer checks every app on each update.
 */
export const envChecksKey = (graph: Graph, checkable: string): string =>
  JSON.stringify([
    checkable,
    [...graph.cards.values()]
      .filter((card) => appKindOf(card) !== null || isVault(card))
      .map((card) => [card.id, card.roomId, card.placeId, card.capabilities]),
    [...graph.wires.values()],
    [...graph.members.values()],
  ]);

/** How long the map keeps `stores.check` answers whose inputs did not change: a key set outside the map shows up. */
export const ENV_RECHECK_MS = 10 * 60_000;
