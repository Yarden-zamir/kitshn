// Canvas lenses: how the map answers one question at a time. A base lens (Clean, Links, Access, Placement) and two
// overlays (pending moves, env alerts) that draw over any base lens. A lens is inspection state of this tab only: no
// security check reads it, no op writes it, and the Durable Object never sees it. Precedence of what a tile shows:
// a spotlight wins over the search, and the search wins over the base lens.
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  atLeast,
  cardTarget,
  effectiveAudience,
  higherLevel,
  isFullGrant,
  leavesOf,
  ownerPlace,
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
} from "@kitshn/core/client";
import { conventionStore, type AppEnvCheck } from "@kitshn/edge/store-env";
import { bindingsOf, isStoreCard } from "../viewers/stores.ts";
import type { Activity } from "./activity.ts";
import { appKindOf } from "./app-ops.ts";
import { configDriftOf } from "./deployments.ts";
import { cardFace } from "./face.ts";
import { CELL_H, CELL_W, HEAD, PAD, cellOrigin, spanPx, type Box, type WindowPlace } from "./grid.ts";
import { effectiveStatus, healthOf } from "./health.ts";
import { WIN_HEAD } from "./FolderWindow.tsx";
import { PRIVATE_ROOM_ID, memberReach, type GridItem, type Highlight, type RoomBox } from "./model.ts";

// --- state -----------------------------------------------------------------------------------------------------

export const BASE_LENS_IDS = ["clean", "links", "access", "placement"] as const;
export type BaseLensId = (typeof BASE_LENS_IDS)[number];
export const LINK_KINDS = ["store", "needs", "peer"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
/** `edge`: the cards that run on no machine (the Worker, Cloudflare, stores). A card id: one machine. */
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
    graph.cards.get(lens.placeFilter)?.kind !== "place"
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
    return found !== undefined && isStoreCard(found);
  };
  for (const app of graph.cards.values()) {
    if (appKindOf(app.kind) === null) continue;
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
      graph.cards.get(member.externalId as CardId)?.kind === "place"
    )
      placeOfLeaf.set(member.id, member.externalId as CardId);
  if (placeOfLeaf.size === 0) return [];
  const links = new Map<string, { placeId: CardId; target: Target; level: Level; cards: Set<CardId> }>();
  for (const card of graph.cards.values()) {
    const host = ownerPlace(card);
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
        for (const { placeId, target, level, cards } of peerLinks(graph, now))
          edges.push({
            key: `peer ${placeId}>${targetKey(target)}`,
            kind: "peer",
            from: cardEnd(placeId),
            to: target.targetKind === "room" ? roomEnd(target.targetId) : cardEnd(target.targetId),
            cards: [placeId, ...cards],
            tone: null,
            label:
              target.targetKind === "room"
                ? `peer · ${level} · ${cards.length} ${cards.length === 1 ? "card" : "cards"}`
                : `peer · ${level}`,
            arrow: true,
            incident: false,
          });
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
        const leaves = new Set([...leavesOf(graph, member.id), EVERYONE_MEMBER_ID]);
        for (const card of graph.cards.values()) {
          const tier = reach.cards.get(card.id) ?? null;
          const mine = effectiveAudience(graph, cardTarget(card.id), now).grants.filter((grant) =>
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
          const grants = effectiveAudience(graph, cardTarget(card.id), now).grants;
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
        const host = ownerPlace(card);
        const place = host === null ? undefined : graph.cards.get(host);
        const health = healthOf(cardHealth, card.id);
        const status = effectiveStatus(cardFace(card).status, health);
        // Stores, repos and zones report no status, so their `unknown` is no warning.
        const reportsStatus = health !== undefined || appKindOf(card.kind) !== null || card.kind === "place";
        const failed = activity.get(card.id)?.state === "failed";
        const env = checks.get(card.id)?.blocksDeploy.length ?? 0;
        const outline =
          PROBLEM_STATES.has(status) || failed
            ? "problem"
            : (status === "unknown" && reportsStatus) || env > 0 || configDriftOf(card) !== null
              ? "warn"
              : null;
        const onFilter =
          placeFilter === "all" || (placeFilter === "edge" ? host === null : host === placeFilter);
        const hit = onFilter && (!problemsOnly || outline !== null);
        if (hit) shown += 1;
        tiles.set(card.id, {
          ...blankTile(placeFilter === "all" && !problemsOnly ? null : hit ? "hit" : "dim"),
          outline: hit ? outline : null,
          host:
            host === null
              ? { label: "edge", slot: -1 }
              : { label: `@${place === undefined ? host : cardFace(place).title}`, slot: placeSlot(host) },
        });
        // A machine on its own, or under the pointer: a tether from it to each card that it runs.
        if (host !== null && host !== card.id)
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

  return { lens, highlight, tiles, edges, bloomedStores, envTags, announce };
}

/**
 * The lens around the focus: the card, Room or Folder under the pointer, or the one selected card. Links: the focus
 * and its neighbours light, the rest dims, and only the edges of the focus show their pills. A card inside the Room
 * of a peer link focuses that link too.
 */
export function focusLens(prepared: PreparedLens, focus: EdgeEnd | null): ResolvedLens {
  const focusCard = focus === null ? null : endCard(focus);
  const touches = (edge: Pick<LensEdge, "from" | "to" | "cards">) =>
    focus !== null &&
    (edge.from === focus || edge.to === focus || (focusCard !== null && edge.cards.includes(focusCard)));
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
    if (focusCard !== null) near.add(focusCard);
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
 * Where an edge ends: a card tile, the tile of the closed Folder that holds the card, or the head of a Room. The `key`
 * is shared by the ends that sit on the same box, so an edge between two of them draws nothing.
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
 * its cell. A top-level Room ends at its head strip, a closed Folder at its tile, and an open Folder at its window head.
 */
export function edgeAnchors(
  boxes: readonly RoomBox[],
  open: OpenWindow | null,
): ReadonlyMap<EdgeEnd, Anchor> {
  const anchors = new Map<EdgeEnd, Anchor>();
  const windowCells = new Map<CardId, Box>();
  if (open !== null) {
    for (const item of open.items)
      if (item.kind === "card")
        windowCells.set(
          item.card.id,
          rectBox({ x: open.place.x + PAD, y: open.place.y + WIN_HEAD + PAD }, item.rect),
        );
    anchors.set(roomEnd(open.roomId), {
      key: roomEnd(open.roomId),
      box: {
        x: open.place.x,
        y: open.place.y,
        width: PAD * 2 + spanPx(open.place.cols, CELL_W),
        height: WIN_HEAD,
      },
    });
  }
  for (const box of boxes) {
    anchors.set(roomEnd(box.room.id), {
      key: roomEnd(box.room.id),
      box: { x: box.x, y: box.y, width: box.width, height: HEAD },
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

/** The parallel spacing of edges between the same two anchors, in world pixels. */
export const PARALLEL_GAP = 14;

export interface EdgeGeometry {
  readonly edge: LensEdge;
  readonly path: string;
  readonly mid: { readonly x: number; readonly y: number };
}

/** The point where the ray from the centre of `box` toward `dx, dy` leaves the box, `gap` pixels out. */
function exitPoint(box: Box, dx: number, dy: number, gap: number) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const length = Math.hypot(dx, dy) || 1;
  const t = Math.min(
    dx === 0 ? Infinity : box.width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : box.height / 2 / Math.abs(dy),
  );
  return { x: cx + dx * t + (dx / length) * gap, y: cy + dy * t + (dy / length) * gap };
}

/**
 * The straight path of each edge between the borders of its anchors. Edges between the same two anchors sit side by
 * side, `PARALLEL_GAP` apart across the chord. An edge inside one closed Folder has no path.
 */
export function layoutEdges(
  edges: readonly LensEdge[],
  anchors: ReadonlyMap<EdgeEnd, Anchor>,
): EdgeGeometry[] {
  const groups = new Map<string, LensEdge[]>();
  for (const edge of edges) {
    const a = anchors.get(edge.from);
    const b = anchors.get(edge.to);
    if (a === undefined || b === undefined || a.key === b.key) continue;
    const pair = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
    groups.set(pair, [...(groups.get(pair) ?? []), edge]);
  }
  const out: EdgeGeometry[] = [];
  for (const group of groups.values())
    group.forEach((edge, index) => {
      const a = anchors.get(edge.from)!;
      const b = anchors.get(edge.to)!;
      // One normal per pair, from the lower key to the higher, so a → b and b → a sit apart.
      const [low, high] = a.key < b.key ? [a.box, b.box] : [b.box, a.box];
      const nx = high.y + high.height / 2 - (low.y + low.height / 2);
      const ny = -(high.x + high.width / 2 - (low.x + low.width / 2));
      const norm = Math.hypot(nx, ny) || 1;
      const offset = (index - (group.length - 1) / 2) * PARALLEL_GAP;
      const ox = (nx / norm) * offset;
      const oy = (ny / norm) * offset;
      const dx = b.box.x + b.box.width / 2 - (a.box.x + a.box.width / 2);
      const dy = b.box.y + b.box.height / 2 - (a.box.y + a.box.height / 2);
      const start = exitPoint(a.box, dx, dy, 2);
      const end = exitPoint(b.box, -dx, -dy, edge.arrow ? 6 : 2);
      const p = { x: start.x + ox, y: start.y + oy };
      const q = { x: end.x + ox, y: end.y + oy };
      out.push({
        edge,
        path: `M ${p.x.toFixed(1)} ${p.y.toFixed(1)} L ${q.x.toFixed(1)} ${q.y.toFixed(1)}`,
        mid: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 },
      });
    });
  return out;
}

/** The env of each app that the map may check with no Ask or passkey: only fetched while a lens needs it. */
export const needsEnvChecks = (lens: BaseLens, overlays: LensOverlays, focus: Card | undefined) =>
  overlays.envAlerts ||
  lens.id === "links" ||
  lens.id === "placement" ||
  (focus !== undefined && (appKindOf(focus.kind) !== null || isStoreCard(focus)));
