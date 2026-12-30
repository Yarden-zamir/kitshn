// Makes the Rooms and cards that a view reads (view-contract.ts of core) from what the page holds: in one order, and each
// in words for a person. `facts` has the same with all fields.
import {
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  cardTarget,
  ownWorkloadIngress,
  parseCardIcon,
  roomTarget,
  suppliedIcon,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type ViewCard,
  type ViewIcon,
  type ViewSettings,
  type ViewMain,
  type ViewMove,
  type ViewPending,
  type ViewRoom,
  type ViewState,
} from "@kitshn/core/client";
import { actionsOf, manualActions } from "../rooms/actions.ts";
import { activityLabel, isRunning, type Activity } from "../rooms/activity.ts";
import { NO_LEVEL, type CardLevel } from "../rooms/card-level.ts";
import { iconUrl, siteIcon } from "../rooms/CardMark.tsx";
import { displayOf, tileLook } from "../rooms/display.ts";
import { cardFace, cardTitle, lookName, lookOf } from "../rooms/face.ts";
import type { Layout } from "../rooms/grid.ts";
import { gateOptionsOf } from "../rooms/impact.ts";
import {
  ROOM_COLORS,
  directPublicTargetKeys,
  lanDoors,
  litCardIds,
  orderedRooms,
  publicRoomIds,
  savedSpan,
  searchReach,
  topRooms,
} from "../rooms/model.ts";
import { markWords, pendingMarks, type MarkTone, type PendingAction } from "../rooms/pending-actions.ts";
import { pendingActionPlan } from "../rooms/PendingActions.tsx";
import { flightMoves, type MovePath, type PendingMove } from "../rooms/pending-moves.ts";
import { cardViewOf } from "./card-view.ts";
import { checksAddress } from "../rooms/site-face.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";

export interface DrawnFacts {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly activity: ReadonlyMap<CardId, Activity>;
  readonly actions: readonly PendingAction[];
  readonly pending: readonly PendingMove[];
  /** How each card is, so every view and Health say the same. */
  readonly levels: ReadonlyMap<CardId, CardLevel>;
}

export function iconOf(card: Card): ViewIcon {
  const choice = parseCardIcon(card.icon);
  const basic = cardFace(card).icon;
  const own = basic.kind === "text" ? basic.text : null;
  const symbol = basic.kind === "glyph" ? basic.name : "card";
  if (choice?.kind === "symbol")
    return { symbol: choice.symbol, tint: choice.color, text: null, image: null };
  if (choice?.kind === "emoji") return { symbol, tint: null, text: choice.text, image: null };
  if (choice?.kind === "cap")
    return { symbol, tint: null, text: suppliedIcon(card, choice.key) ?? own, image: null };
  return { symbol, tint: null, text: own, image: choice?.kind === "image" ? iconUrl(card) : null };
}

/** The cards with the icon and the preview of their website, for each page that is here. The Map draws by the same rules. */
export const withSites = (
  cards: ViewState["cards"],
  graph: Graph,
  layout: Layout,
  pages: ViewState["facts"]["pages"],
  settings: Pick<ViewSettings, "favicons" | "livePreviews">,
  levels: DrawnFacts["levels"],
): ViewState["cards"] =>
  cards.map((card) => {
    const own = graph.cards.get(card.id);
    const page = pages[card.id];
    if (!own || !page?.about) return card;
    const image = siteIcon(own, page.about, settings.favicons);
    const { body } = tileLook(
      page.address,
      savedSpan(layout, own),
      displayOf(layout, own),
      settings,
      page.about,
    );
    const live = body === "live" && levels.get(card.id)?.down !== true;
    return {
      ...card,
      icon: image === null ? card.icon : { ...card.icon, image },
      // Without the page, its picture. Without that, nothing takes the room for it.
      preview: live ? "live" : body !== "art" && page.about.ogImage !== null ? "image" : null,
    };
  });

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const KIND_OF_MARK: Readonly<Record<MarkTone, ViewPending["kind"]>> = {
  source: "move",
  access: "access",
  edit: "change",
  create: "new",
  promote: "move",
  delete: "delete",
};

/** The words of a move that waits for somebody. */
export const moveWords = ({ to, mine, ask }: Pick<ViewMove, "to" | "mine" | "ask">) =>
  `Moves to ${to.name}${mine ? `, waits for ${ask.approver}` : `, ${ask.caller.name} asks you`}`;

function pendingOf({ graph, actions, pending }: DrawnFacts): {
  readonly byTarget: ReadonlyMap<string, ViewPending>;
  readonly plan: ReturnType<typeof pendingActionPlan>;
} {
  const byTarget = new Map<string, ViewPending>();
  const plan = pendingActionPlan(graph, actions);
  const marks = pendingMarks(actions, (cardId) => cardTitle(graph, cardId));
  for (const [key, mark] of plan.created) marks.set(key, mark);
  for (const [key, mark] of marks)
    byTarget.set(key, {
      kind: KIND_OF_MARK[mark.tone],
      toRoomId: null,
      waits: mark.passkey ? "passkey" : "kitshn",
      label: mark.label === "" ? "Moves…" : markWords(mark),
      askId: null,
      mayAnswer: false,
    });
  const put = (
    { subject, to }: MovePath,
    more: Pick<ViewPending, "waits" | "askId" | "mayAnswer" | "label">,
  ) => {
    const key = targetKey(
      subject.kind === "card" ? cardTarget(subject.card.id) : roomTarget(subject.room.id),
    );
    // The first request wins when two move the same card.
    if (byTarget.get(key)?.toRoomId != null) return;
    byTarget.set(key, { kind: "move", toRoomId: to.id, ...more });
  };
  for (const move of pending)
    put(move, {
      waits: "approval",
      askId: move.ask.id,
      mayAnswer: !move.mine,
      label: moveWords(move),
    });
  for (const move of flightMoves(graph, actions))
    put(move, {
      waits: move.flight.passkey ? "passkey" : "kitshn",
      askId: null,
      mayAnswer: false,
      label: `Moves to ${move.to.name}${move.flight.passkey ? ", waits for your passkey" : "…"}`,
    });
  return { byTarget, plan };
}

/** The Rooms and cards of the state, in the order of every view. */
export function roomsAndCards(facts: DrawnFacts): Pick<ViewState, "rooms" | "cards"> {
  const { graph, snapshot, now, activity, levels } = facts;
  const { byTarget, plan } = pendingOf(facts);
  const lit = litCardIds(graph, now);
  const publicRooms = publicRoomIds(graph, now);
  const publicTargets = directPublicTargetKeys(graph, now, publicRooms);
  const gates = gateOptionsOf(snapshot);
  const lan = lanDoors(graph, now, snapshot.pauseMode);

  const top = topRooms(graph);
  const colors = new Map(
    top
      .filter((room) => room.id !== PRIVATE_ROOM_ID)
      .map((room, index) => [room.id, index % ROOM_COLORS.length]),
  );
  const making = (
    key: string,
    name: string,
    label: string,
    passkey: boolean,
    parentId: RoomId | null,
  ): ViewRoom => ({
    id: `pending:${key}` as RoomId,
    name,
    parentId,
    isPrivate: false,
    isPublic: false,
    color: parentId === null ? null : (colors.get(parentId) ?? null),
    pending: {
      kind: "new",
      toRoomId: null,
      waits: passkey ? "passkey" : "kitshn",
      label,
      askId: null,
      mayAnswer: false,
    },
  });
  const madeRooms: ViewRoom[] = orderedRooms(graph).map((room) => ({
    id: room.id,
    name: room.name,
    parentId: room.parentRoomId,
    isPrivate: room.id === PRIVATE_ROOM_ID,
    isPublic: publicRooms.has(room.id),
    color: colors.get(room.parentRoomId ?? room.id) ?? null,
    pending: byTarget.get(targetKey(roomTarget(room.id))) ?? null,
  }));
  for (const each of plan.arrivals)
    if (each.kind === "folder")
      madeRooms.push(making(each.key, each.name, each.label, each.passkey, each.to.id));
  for (const each of plan.rooms)
    madeRooms.push(making(each.room.id, each.room.name, each.label, each.passkey, null));

  const rooms = [
    ...madeRooms.filter((room) => !room.isPrivate),
    ...madeRooms.filter((room) => room.isPrivate),
  ];

  const mainOf = (card: Card, address: string | null): ViewMain | null => {
    const url = address === null ? null : addressUrl(address);
    if (url !== null) return { kind: "visit", url };
    const [first] = manualActions(actionsOf(card), graph, snapshot.viewer as MemberId, card, now, gates);
    if (!first) return null;
    const gate =
      first.gate.kind === "allow" ? "none" : first.gate.kind === "passkey" ? "passkey" : "approval";
    return { kind: "action", name: first.action.name, title: first.action.title, gate };
  };

  const cardOf = (card: Card): ViewCard => {
    const face = cardFace(card);
    const job = activity.get(card.id);
    const { level, words, advice } = levels.get(card.id) ?? NO_LEVEL;
    const kind = cardViewOf(card) ? "View" : lookName(lookOf(card));
    const address = checksAddress(snapshot.siteReleases[card.id]) ? null : face.address;
    const place = card.placeId === null ? undefined : graph.cards.get(card.placeId);
    return {
      id: card.id,
      roomId: card.roomId,
      name: face.title,
      icon: iconOf(card),
      kind,
      health: level,
      wrong: words,
      advice,
      // Cloudflare is no machine that somebody could look after.
      on: place && place.id !== PLACE_EDGE_ID ? { cardId: place.id, name: cardFace(place).title } : null,
      line: words ?? [address, kind].find((text) => text !== null && !sameText(text, face.title)) ?? "",
      running: job
        ? {
            label: activityLabel(job).toLowerCase(),
            state: isRunning(job) ? "active" : job.state === "succeeded" ? "done" : "failed",
          }
        : null,
      isPublic: publicRooms.has(card.roomId) || publicTargets.has(targetKey(cardTarget(card.id))),
      isAlone: !lit.has(card.id),
      preview: null,
      lan: lan.has(card.id) ? "everyone" : ownWorkloadIngress(card) === "lan" ? "only" : null,
      main: mainOf(card, address),
      pending: byTarget.get(targetKey(cardTarget(card.id))) ?? null,
    };
  };
  const cards = [...graph.cards.values()].map(cardOf);
  for (const each of plan.arrivals)
    if (each.kind === "card")
      cards.push({
        id: `pending:${each.key}` as CardId,
        roomId: each.to.id,
        name: each.name,
        icon: { symbol: "card", tint: null, text: null, image: null },
        kind: "Card",
        health: "unknown",
        wrong: null,
        advice: null,
        on: null,
        line: "",
        running: null,
        isPublic: false,
        isAlone: false,
        preview: null,
        lan: null,
        main: null,
        pending: {
          kind: "new",
          toRoomId: null,
          waits: each.passkey ? "passkey" : "kitshn",
          label: each.label,
          askId: null,
          mayAnswer: false,
        },
      });
  return { rooms, cards: cards.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** What the search field finds. */
export function searchOf(graph: Graph, text: string): NonNullable<ViewState["found"]> {
  const { cards, rooms } = searchReach(graph, text);
  return { cards: [...cards.keys()], rooms: [...rooms] };
}
