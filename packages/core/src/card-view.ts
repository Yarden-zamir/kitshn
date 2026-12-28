// `access/card-view` (docs/internals/access.md): a card can bring a view of kitshn, which is a page of its own in a frame.
// The view has a Member that holds nobody, so nobody signs in as it and a Wire to it gives nobody anything. Such a Wire
// says what the view may read. The page gets the smaller of two: that, and what the person in front of it sees.
import { isActive } from "./audience.ts";
import { capabilityConfig, isJsonObject, type JsonObject } from "./card.ts";
import {
  cardTarget,
  effectiveWires,
  roomTarget,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type Wire,
} from "./model.ts";
import type { ViewCard, ViewPending, ViewRequest, ViewRoom, ViewState } from "./view-contract.ts";

/** What the `view` capability of a card says. */
export interface CardView {
  /** The name in the switch. The picture there is the icon of the card. */
  readonly name: string;
  /** The page of the view, at the address of the card. */
  readonly path: string;
  /** The websites that the page may load from and send to. kitshn can hold only a Site on Cloudflare to it. */
  readonly loads: readonly string[];
}
export const VIEW_NAME_MAX = 40;
export const VIEW_LOADS_MAX = 10;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const FIELDS = ["name", "path", "loads"];

/** Why this is no config of a view, or null. */
export function viewConfigProblem(config: JsonObject): string | null {
  const { name, path = "/", loads = [] } = config;
  const other = Object.keys(config).find((key) => !FIELDS.includes(key));
  if (other !== undefined) return `A view has no ${JSON.stringify(other)}. It has ${FIELDS.join(", ")}.`;
  if (typeof name !== "string" || name.trim() !== name || name === "" || name.length > VIEW_NAME_MAX)
    return `A view needs a name of 1 to ${VIEW_NAME_MAX} characters.`;
  if (/\p{Cc}|\p{Cf}/u.test(name)) return "The name of a view has no hidden characters.";
  if (typeof path !== "string" || path.length > 200 || !/^\/(?!\/)[!-~]*$/.test(path) || path.includes("\\"))
    return "The path of a view starts with one / and stays on the address of its card.";
  if (!Array.isArray(loads) || loads.length > VIEW_LOADS_MAX)
    return `A view loads from at most ${VIEW_LOADS_MAX} websites.`;
  const wrong = loads.find((host) => typeof host !== "string" || !HOST.test(host));
  return wrong === undefined
    ? null
    : `${JSON.stringify(wrong)} is no name of a website. Write it like cdn.example.com.`;
}

export function cardView(card: Card | undefined): CardView | null {
  const config = card && capabilityConfig(card, "view");
  if (!isJsonObject(config) || viewConfigProblem(config) !== null) return null;
  const { name, path = "/", loads = [] } = config;
  return { name: name as string, path: path as string, loads: loads as readonly string[] };
}

const MEMBER = "view:";
/** The Member of the view of this card. The database makes and deletes it together with the capability. */
export const viewMemberId = (cardId: CardId) => `${MEMBER}${cardId}` as MemberId;
/** The card whose view this Member is, or null for any other Member. */
export const viewCardOf = (memberId: string | null): CardId | null =>
  memberId?.startsWith(MEMBER) ? (memberId.slice(MEMBER.length) as CardId) : null;
/** The name of the Member. It says what it is, so nobody takes it for a person. */
export const VIEW_MEMBER_PREFIX = "View: ";

/** Why a grant that names the view of a card is refused, or null. A view only reads, and nobody is there to ask. */
export function viewGrantProblem(
  grant: Pick<Wire, "level" | "ops" | "asks" | "needsPasskey"> & { readonly who: MemberId | null },
): string | null {
  if (viewCardOf(grant.asks) !== null) return "A view cannot approve requests.";
  if (viewCardOf(grant.who) === null) return null;
  return grant.level !== "view" || grant.ops !== null || grant.asks !== null || grant.needsPasskey
    ? "A view takes full view, with no passkey and no approver."
    : null;
}

/** What the shares of a view let it read, before what the person in front of it sees counts. */
export function viewReads(graph: Graph, cardId: CardId, now: number) {
  const who = viewMemberId(cardId);
  const reads = (target: Parameters<typeof effectiveWires>[1]) =>
    effectiveWires(graph, target).some(
      (wire) => wire.who === who && isActive(wire, now) && viewGrantProblem(wire) === null,
    );
  return {
    cards: [...graph.cards.keys()].filter((id) => reads(cardTarget(id))),
    /** Those that a share names, with what is in them. The Room of a card that is shared alone comes with the card. */
    rooms: [...graph.rooms.keys()].filter((id) => reads(roomTarget(id))),
  };
}
export interface ViewReads {
  readonly cards: readonly CardId[];
  readonly rooms: readonly RoomId[];
}

const PENDING: Record<ViewPending["kind"], string> = {
  move: "Moves",
  new: "New",
  rename: "Gets a new name",
  delete: "Goes away",
  access: "Its access changes",
  place: "Moves to another machine",
};
const pendingFor = (pending: ViewPending | null): ViewPending | null =>
  pending && {
    kind: pending.kind,
    toRoomId: null,
    waits: pending.waits,
    label: PENDING[pending.kind],
    askId: null,
    // The view opens no request, so it has nobody to call.
    mayAnswer: false,
  };
const RUNNING = { active: "Something runs", done: "Done", failed: "Failed" } as const;

/**
 * The state for the view of a card: only what `reads` holds, and no name of anything else. It names each field, so one
 * that comes later stays out until somebody decides about it here.
 */
export function cutForView(state: ViewState, reads: ViewReads): ViewState {
  const [mayCards, mayRooms] = [new Set(reads.cards), new Set(reads.rooms)];
  const seen = state.cards.filter(({ id }) => mayCards.has(id));
  const homes = new Set(seen.map(({ roomId }) => roomId));
  const rooms = state.rooms.filter(({ id }) => mayRooms.has(id) || homes.has(id));
  const roomIds = new Set(rooms.map(({ id }) => id));
  const cards = seen.filter(({ roomId }) => roomIds.has(roomId));
  const cardIds = new Set(cards.map(({ id }) => id));
  const only = (ids: readonly CardId[]) => ids.filter((id) => cardIds.has(id));
  const { show, search, look } = state;
  const at = show && {
    cardId: show.cardId !== null && cardIds.has(show.cardId) ? show.cardId : null,
    roomId: show.roomId !== null && roomIds.has(show.roomId) ? show.roomId : null,
    turn: show.turn,
  };
  return {
    contract: state.contract,
    rooms: rooms.map((room): ViewRoom => ({
      id: room.id,
      name: room.name,
      parentId: room.parentId !== null && roomIds.has(room.parentId) ? room.parentId : null,
      isPrivate: room.isPrivate,
      isPublic: room.isPublic,
      color: room.color,
      pending: pendingFor(room.pending),
    })),
    cards: cards.map((card): ViewCard => ({
      id: card.id,
      roomId: card.roomId,
      name: card.name,
      // An image has an address of kitshn, which another website cannot load.
      icon: { symbol: card.icon.symbol, tint: card.icon.tint, text: card.icon.text, image: null },
      kind: card.kind,
      health: card.health,
      on:
        card.on !== null && cardIds.has(card.on.cardId)
          ? { cardId: card.on.cardId, name: card.on.name }
          : null,
      line: card.line,
      running: card.running && { label: RUNNING[card.running.state], state: card.running.state },
      isPublic: card.isPublic,
      isAlone: card.isAlone,
      // A view starts nothing, so it offers nothing to start.
      main: card.main?.kind === "visit" ? { kind: "visit", url: card.main.url } : null,
      pending: pendingFor(card.pending),
    })),
    selected: only(state.selected),
    openCard: state.openCard !== null && cardIds.has(state.openCard) ? state.openCard : null,
    search: search && { text: null, cards: only(search.cards) },
    show: at && (at.cardId ?? at.roomId) !== null ? at : null,
    paused: state.paused,
    look: {
      dark: look.dark,
      phone: look.phone,
      touch: look.touch,
      stillness: look.stillness,
      covered: { right: look.covered.right, bottom: look.covered.bottom },
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
/**
 * A request from the page of a card, or why it gets none: "unknown" for one that this kitshn does not know, "refused" for
 * one that changes something, and for a card or Room that `state` (what the view got) does not hold.
 */
export function readViewRequest(value: unknown, state: ViewState): ViewRequest | "unknown" | "refused" {
  if (!isRecord(value)) return "unknown";
  const cards = new Set<unknown>(state.cards.map(({ id }) => id));
  const rooms = new Set<unknown>(state.rooms.map(({ id }) => id));
  const list = (ids: unknown): ids is CardId[] => Array.isArray(ids) && ids.every((id) => cards.has(id));
  const { ask, cardId, cardIds, of, at, what, roomId } = value;
  switch (ask) {
    case "open-card":
      return cards.has(cardId) ? { ask, cardId: cardId as CardId } : "refused";
    case "select":
      return list(cardIds) ? { ask, cardIds } : "refused";
    case "choose-room":
      return list(cardIds) && cardIds.length > 0 ? { ask, cardIds } : "refused";
    case "main": {
      const card = state.cards.find(({ id }) => id === cardId);
      return card?.main?.kind === "visit" ? { ask, cardId: card.id } : "refused";
    }
    case "menu": {
      if (!isRecord(of) || !isRecord(at) || !Number.isFinite(at["x"]) || !Number.isFinite(at["y"]))
        return "refused";
      const spot = { x: at["x"] as number, y: at["y"] as number };
      if (cards.has(of["cardId"])) return { ask, of: { cardId: of["cardId"] as CardId }, at: spot };
      return rooms.has(of["roomId"]) ? { ask, of: { roomId: of["roomId"] as RoomId }, at: spot } : "refused";
    }
    case "new":
      // A new Folder is there at once, so no view makes one. The others open a dialog first.
      return (what === "card" || what === "room") && (roomId === null || rooms.has(roomId))
        ? { ask, what, roomId: roomId as RoomId | null }
        : "refused";
    case "clear-search":
      return { ask };
    // The view never learns the ID of a request.
    case "open-request":
    case "move-cards":
    case "move-folder":
      return "refused";
    default:
      return "unknown";
  }
}

/** What an approver reads about a share with a view. */
export const VIEW_SENDS = "This view can send away what it reads.";
/** The same for an app of its own (a Worker, or anything on a machine), whose page kitshn does not serve. */
export const APP_VIEW_SENDS =
  "This view is an app of its own. It can send what it reads to any website, and kitshn cannot limit that.";

/** What a page of a view may load in a frame: its own address, and `loads`. It sends nothing elsewhere over the web. */
export function viewPolicy(loads: readonly string[]): string {
  const from = ["'self'", ...loads.map((host) => `https://${host}`)].join(" ");
  return [
    `default-src ${from}`,
    `script-src ${from} 'unsafe-inline'`,
    `style-src ${from} 'unsafe-inline'`,
    `img-src ${from} data: blob:`,
    `font-src ${from} data:`,
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}
