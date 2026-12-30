// Whether a request of a view may go on: what it names is there for this viewer, the one rule lets this viewer do it, and the
// shares of the view allow it too (`access/view`). The frame asks it once for each request, at the moment of the change. So a
// right that somebody took away while a menu or a list of Rooms was open is gone here too. The kernel looks again.
import {
  isRecord,
  PRIVATE_ROOM_ID,
  SCREEN_LEVELS,
  VIEW_LEFT_OUT,
  VIEW_REQUESTS,
  atLeast,
  firstViewWire,
  kernelRequirements,
  organizeRequirements,
  refusalMessage,
  refusalSentence,
  viewMay,
  viewNames,
  viewRefusal,
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type KernelCall,
  type MemberId,
  type Requirement,
  type RoomId,
  type ScreenName,
  type Target,
  type ViewAsk,
  type ViewSubject,
} from "@kitshn/core/client";
import { actionOp, actionsOf, manualActions } from "../rooms/actions.ts";
import { kernelCall, newWireCall } from "../rooms/apply.ts";
import { gateOptionsOf, kernelGate, moveGate } from "../rooms/impact.ts";
import { sumWires } from "../rooms/model.ts";
import { movesOf, organizeGate } from "../rooms/organize.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";

export interface Rights {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  /** The Member of the view, or null for what somebody does in a panel. */
  readonly view: MemberId | null;
}

/** Stands for the Screen where a kitshn has none. A request that names it goes on, and the page says that nothing keeps the tiles. */
export const NO_SCREEN = "no-screen" as CardId;

/** The same words for what is gone and for what this viewer may not see. */
export const GONE = "This is not here any more, so nothing changed.";
const ROOM_GONE = "The Room is gone, so nothing moved.";

export const targetOf = (of: ViewSubject): Target =>
  "cardId" in of ? cardTarget(of.cardId) : roomTarget(of.roomId);
export const subjectOf = (target: Target): ViewSubject =>
  target.targetKind === "card" ? { cardId: target.targetId } : { roomId: target.targetId };
export const sameSubject = (a: ViewSubject, b: ViewSubject) =>
  targetKey(targetOf(a)) === targetKey(targetOf(b));

export const isHere = (graph: Graph, of: ViewSubject) =>
  "cardId" in of ? graph.cards.has(of.cardId) : graph.rooms.has(of.roomId);

/** The call that changes a name. */
export const renameCall = (of: ViewSubject, name: string): Call =>
  "cardId" in of
    ? { name: "card.set_data", input: { cardId: of.cardId, name } }
    : { name: "room.rename", input: { roomId: of.roomId, name } };

/** A new Folder in a Room out of cards. */
export const folderPlan = (cards: readonly Card[], roomId: RoomId) => ({
  name: "New folder",
  parentRoomId: roomId,
  cards: movesOf(cards),
  wires: [],
  promoteWireIds: [],
});
/** A Room of its own for a card, with the Wires of its Room and of another one. */
export const roomPlan = (graph: Graph, card: Card, other: RoomId, now: number) => {
  const nameOf = (id: RoomId) => graph.rooms.get(id)?.name ?? id;
  return {
    name: `${nameOf(card.roomId)} + ${nameOf(other)}`.slice(0, 80),
    parentRoomId: null,
    cards: movesOf([card]),
    wires: sumWires(graph, card.roomId, other, now),
    promoteWireIds: [],
  };
};

const cardsOf = (graph: Graph, ids: readonly CardId[]) => ids.flatMap((id) => graph.cards.get(id) ?? []);

/** Why nobody can give a Member access here, or null. */
export function accessRefusal(
  { graph, snapshot }: Pick<Rights, "graph" | "snapshot">,
  of: ViewSubject,
  memberId: MemberId,
  level: Parameters<typeof newWireCall>[2],
): string | null {
  if (!isHere(graph, of) || !graph.members.has(memberId)) return GONE;
  if ("roomId" in of && of.roomId === PRIVATE_ROOM_ID)
    return "The Private room holds no Wires. Drop on a card instead.";
  const call = kernelCall(newWireCall(targetOf(of), memberId, level));
  const gate = kernelGate(graph, snapshot.viewer, call, Date.now(), gateOptionsOf(snapshot));
  return gate.kind === "deny" ? gate.reason : null;
}

const isScreenName = (name: string): name is ScreenName => Object.hasOwn(SCREEN_LEVELS, name);
const onScreen = ({ snapshot }: Rights, names: readonly string[]): Requirement[] =>
  names
    .filter(isScreenName)
    .map((op) => ({ ...cardTarget(snapshot.screen?.id ?? NO_SCREEN), level: SCREEN_LEVELS[op], op }));

/** What a request needs of its view: each name of `VIEW_REQUESTS`, on what it changes. The kernel looks at the same. */
export function needsOf(request: ViewAsk, rights: Rights): readonly Requirement[] {
  const { graph } = rights;
  const of = (call: KernelCall) => kernelRequirements(graph, call);
  const onCard = (cardId: CardId, level: Requirement["level"], op: string) => ({
    ...cardTarget(cardId),
    level,
    op,
  });
  switch (request.ask) {
    case "read-pages":
      return request.cardIds.map((cardId) => onCard(cardId, "view", "state.read"));
    case "show-previews":
      return request.previews.map(({ cardId }) => onCard(cardId, "view", "state.read"));
    case "run-action": {
      const card = graph.cards.get(request.cardId);
      const { viewer } = rights.snapshot;
      // The one that a view shows as the `main` of the card (state.ts).
      const [first] = card
        ? manualActions(actionsOf(card), graph, viewer, card, Date.now(), gateOptionsOf(rights.snapshot))
        : [];
      return first ? [onCard(request.cardId, first.action.level, actionOp(first.action.name))] : [];
    }
    case "move-cards":
      return cardsOf(graph, request.cardIds)
        .filter(({ roomId }) => roomId !== request.roomId)
        .flatMap(({ id }) => of({ op: "card.move", input: { cardId: id, toRoomId: request.roomId } }));
    case "move-room":
      return graph.rooms.get(request.roomId)?.parentRoomId === request.toRoomId
        ? []
        : of({ op: "room.move", input: { roomId: request.roomId, toParentRoomId: request.toRoomId } });
    case "turn-into-room":
      return of({ op: "room.turn_into_room", input: { roomId: request.folderId } });
    case "rename-card":
    case "rename-room":
      return of(kernelCall(renameCall(request, request.name)));
    case "new-folder":
      return of({ op: "room.create", input: { name: "New folder", parentRoomId: request.roomId } });
    case "make-folder":
      return organizeRequirements(graph, folderPlan(cardsOf(graph, request.cardIds), request.roomId));
    case "make-room": {
      const card = graph.cards.get(request.cardId);
      return card ? organizeRequirements(graph, roomPlan(graph, card, request.wiresOf, Date.now())) : [];
    }
    case "delete-card":
      return of({ op: "card.delete", input: { cardId: request.cardId } });
    case "delete-room":
      return of({ op: "room.delete", input: { roomId: request.roomId } });
    case "give-access":
      return of(kernelCall(newWireCall(targetOf(request.of), request.memberId, request.level)));
    // The kernel knows what each operation needs, and the page does not.
    case "call":
      return [];
    default:
      return onScreen(rights, VIEW_REQUESTS[request.ask]);
  }
}

/** What the shares of the view say to these needs. An older kitshn says nothing of its views. */
function saysOf({ graph, snapshot, view }: Rights, needs: readonly Requirement[]) {
  if (view === null || snapshot.views === undefined) return null;
  const says = Object.hasOwn(snapshot.views, view) ? snapshot.views[view] : undefined;
  if (!says) return { may: "no" as const, name: view };
  return { may: viewMay(says.may, graph, needs), name: says.name };
}

/**
 * Why the view may not do this, in words that name it. null: it may, perhaps after a passkey or an approval, which the
 * change asks for as ever. What stays on the page meets no kernel that could ask, so there only an outright share counts.
 */
export function viewRefusalOf(request: ViewAsk, rights: Rights, say = refusalSentence): string | null {
  const says = saysOf(rights, needsOf(request, rights));
  if (says === null || says.may === "run") return null;
  const onPage = viewNames(request).every(isScreenName) && request.ask !== "place-tiles";
  if (says.may !== "no") {
    if (!onPage) return null;
    const what = says.may === "passkey" ? "passkey" : "approval";
    return say({ reason: "view-asks-on-page", view: says.name, for: what });
  }
  return say(viewRefusal({ lacks: "view", passkeyHelps: false }, says.name));
}

/** A view can ask for the pages or the previews of many cards at once, and gets those that it may read. */
export function readableOnly(request: ViewAsk, rights: Rights): object {
  const may = (cardId: CardId) => refusalOf({ ask: "read-pages", cardIds: [cardId] }, rights) === null;
  if (request.ask === "read-pages") {
    const cardIds = request.cardIds.filter(may);
    return cardIds.length > 0 ? { cardIds } : {};
  }
  if (request.ask === "show-previews") {
    const previews = request.previews.filter(({ cardId }) => may(cardId));
    return previews.length > 0 ? { previews } : {};
  }
  return {};
}

/** Whether the view may do a part that its request can go on without (`VIEW_LEFT_OUT`). */
export function viewMayPart<Request extends keyof typeof VIEW_LEFT_OUT>(
  request: Request,
  part: keyof (typeof VIEW_LEFT_OUT)[Request] & string,
  rights: Rights,
  on: Target | null = null,
): boolean {
  const name = (VIEW_LEFT_OUT[request] as Readonly<Record<string, string>>)[part]!;
  const needs = on === null ? onScreen(rights, [name]) : [{ ...on, level: "control" as const, op: name }];
  const says = saysOf(rights, needs);
  return says === null || says.may !== "no";
}

/** Whether this person may change what the view may do. Only who sees its Member can know. */
export function mayShareView(
  { graph, snapshot }: Pick<Rights, "graph" | "snapshot">,
  view: MemberId,
): boolean {
  if (!graph.members.has(view)) return false;
  const first = firstViewWire(view);
  const wires = [...graph.wires.values()]
    .filter(({ who }) => who === view)
    .map(({ id: _id, ...wire }) => wire);
  return [first, ...wires].some((wire) => {
    const call = kernelCall({ name: "wire.set", input: { wireId: null, ...wire } });
    return kernelGate(graph, snapshot.viewer, call, Date.now(), gateOptionsOf(snapshot)).kind !== "deny";
  });
}

/** The requests that the shares of the view allow somewhere (`may` of the contract). */
export function mayAsk(rights: Rights): readonly ViewAsk["ask"][] {
  const { graph, snapshot, view } = rights;
  const known = Object.keys(VIEW_REQUESTS) as (keyof typeof VIEW_REQUESTS)[];
  if (view === null || snapshot.views === undefined) return [...known, "call"];
  const shares = Object.hasOwn(snapshot.views, view) ? snapshot.views[view]!.may : [];
  const may = (name: string) => {
    if (isScreenName(name)) {
      const says = viewMay(shares, graph, onScreen(rights, [name]));
      // What stays on the page meets nobody who could ask (`viewRefusalOf`).
      return name === "screen.arrange" ? says !== "no" : says === "run";
    }
    const least = name === "state.read" ? "view" : name === "action.*" ? "use" : "control";
    return shares.some(
      ({ level, ops }) =>
        (ops === null ||
          ops.some((op) => op === name || (name === "action.*" && op.startsWith("action.")))) &&
        atLeast(level, least),
    );
  };
  return [...known.filter((ask) => VIEW_REQUESTS[ask].every(may)), "call"];
}

/**
 * Whether the share of the view leaves this to the person alone, so a dialog of kitshn is enough. Not where it asks a Member
 * or needs a passkey: the dialog does neither.
 */
export const leavesToPerson = (op: string, on: Target, rights: Rights): boolean =>
  ["run", "page"].includes(saysOf(rights, [{ ...on, level: "control", op }])?.may ?? "run");

/**
 * Whether the view asks the person at the page for this move and for its place too. Then one yes counts for both. Each tile
 * that it places has to be one that they said yes to: the view can name others, and not each move of a group asks.
 */
export function asksForBoth(request: ViewAsk, rights: Rights): boolean {
  const asks = (needs: readonly Requirement[]) => saysOf(rights, needs)?.may === "page";
  const asked =
    request.ask === "move-cards"
      ? (request.slots ?? []).every(
          ({ cardId }) =>
            request.cardIds.includes(cardId) && asks(needsOf({ ...request, cardIds: [cardId] }, rights)),
        )
      : asks(needsOf(request, rights));
  return asked && asks(onScreen(rights, ["screen.arrange"]));
}

/** Why `request` does not go on, in words for a person. null: it does. A passkey or an approval is no refusal. */
export const refusalOf = (request: ViewAsk, rights: Rights, say = refusalSentence): string | null =>
  unreadBy(request, rights) ?? personRefusalOf(request, rights) ?? viewRefusalOf(request, rights, say);

/** The same without what to do next, where the share of the view is the only thing in the way. Else null. */
export const viewRefusesOnly = (request: ViewAsk, rights: Rights): string | null =>
  (unreadBy(request, rights) ?? personRefusalOf(request, rights)) === null
    ? viewRefusalOf(request, rights, refusalMessage)
    : null;

/** Every Room, card and Member that a request names. */
const NAMES = [
  "cardId",
  "cardIds",
  "roomId",
  "toRoomId",
  "folderId",
  "wiresOf",
  "memberId",
  "of",
  "previews",
] as const;
function namedBy(request: object): readonly string[] {
  return Object.entries(request).flatMap(([key, value]: [string, unknown]) => {
    if (!NAMES.some((each) => each === key) || value === null || value === undefined) return [];
    if (typeof value === "string") return [value];
    return Array.isArray(value)
      ? value.flatMap((each: unknown) =>
          typeof each === "string" ? each : isRecord(each) ? namedBy(each) : [],
        )
      : namedBy(value);
  });
}
/**
 * What the view may not read is not there for it, in the words for what is gone. Otherwise it could try the ID of a card
 * and learn from the answer whether there is one.
 */
function unreadBy(request: ViewAsk, { snapshot, view }: Rights): string | null {
  if (view === null || snapshot.views === undefined || request.ask === "call") return null;
  const reads = Object.hasOwn(snapshot.views, view) ? snapshot.views[view]!.reads : null;
  if (reads === "all" || reads === null) return null;
  const known = new Set<string>([...reads.rooms, ...reads.cards, ...reads.members, snapshot.viewer]);
  return namedBy(request).every((id) => known.has(id)) ? null : GONE;
}

function personRefusalOf(request: ViewAsk, rights: Rights): string | null {
  const { graph, snapshot } = rights;
  const now = Date.now();
  const options = gateOptionsOf(snapshot);
  const card = (id: CardId) => (graph.cards.has(id) ? null : GONE);
  const room = (id: RoomId) => (graph.rooms.has(id) ? null : GONE);
  const rename = (of: ViewSubject, name: string) => {
    if (!isHere(graph, of)) return GONE;
    if ("roomId" in of && of.roomId === PRIVATE_ROOM_ID) return "The Private room keeps its name.";
    return rule(kernelCall(renameCall(of, name)));
  };
  const rule = (call: KernelCall) => {
    const gate = kernelGate(graph, snapshot.viewer, call, now, options);
    return gate.kind === "deny" ? gate.reason : null;
  };
  const plan = (input: ReturnType<typeof folderPlan> | ReturnType<typeof roomPlan>) => {
    const gate = organizeGate(graph, snapshot, input, now, options);
    return gate.kind === "deny" ? gate.reason : null;
  };
  switch (request.ask) {
    case "open-card":
    case "open-icons":
    case "what-to-do":
    case "visit":
    case "run-action":
      return card(request.cardId);
    case "open-member":
    case "highlight":
      return request.memberId === null || graph.members.has(request.memberId) ? null : GONE;
    case "open-history":
      return isHere(graph, request.of) ? null : GONE;
    case "share":
      return request.of === null || isHere(graph, request.of) ? null : GONE;
    case "menu": {
      const { of } = request;
      if ("title" in of) return null;
      return ("cardIds" in of ? cardsOf(graph, of.cardIds).length > 0 : isHere(graph, of)) ? null : GONE;
    }
    case "choose-room":
      return cardsOf(graph, request.cardIds).length > 0 ? null : GONE;
    case "new":
      return request.roomId === null ? null : room(request.roomId);
    case "edit-name":
      return request.of === null ? null : rename(request.of, "");
    case "rename-card":
    case "rename-room":
      return rename(request, request.name);
    case "move-cards": {
      const cards = cardsOf(graph, request.cardIds);
      if (cards.length !== request.cardIds.length || !graph.rooms.has(request.roomId)) return GONE;
      const gate = moveGate(graph, snapshot.viewer, cards, request.roomId, now, options);
      return gate.kind === "deny" ? gate.reason : null;
    }
    case "move-room": {
      const { roomId, toRoomId } = request;
      if (graph.rooms.get(roomId)?.parentRoomId === toRoomId) return null;
      return (
        room(roomId) ??
        room(toRoomId) ??
        rule({ op: "room.move", input: { roomId, toParentRoomId: toRoomId } })
      );
    }
    case "turn-into-room":
      return graph.rooms.get(request.folderId)?.parentRoomId == null
        ? GONE
        : rule({ op: "room.turn_into_room", input: { roomId: request.folderId } });
    case "new-folder":
      return graph.rooms.get(request.roomId)?.parentRoomId === null
        ? rule({ op: "room.create", input: { name: "New folder", parentRoomId: request.roomId } })
        : GONE;
    case "make-folder": {
      const cards = cardsOf(graph, request.cardIds);
      if (cards.length === 0 || cards.length !== request.cardIds.length) return GONE;
      if (graph.rooms.get(request.roomId)?.parentRoomId !== null) return ROOM_GONE;
      return plan(folderPlan(cards, request.roomId));
    }
    case "make-room": {
      const from = graph.cards.get(request.cardId);
      if (!from) return GONE;
      if (!graph.rooms.has(request.wiresOf)) return ROOM_GONE;
      return plan(roomPlan(graph, from, request.wiresOf, now));
    }
    case "delete-card":
      return card(request.cardId) ?? rule({ op: "card.delete", input: { cardId: request.cardId } });
    case "delete-room":
      return room(request.roomId) ?? rule({ op: "room.delete", input: { roomId: request.roomId } });
    case "give-access":
      return accessRefusal(rights, request.of, request.memberId, request.level);
    // These name nothing that somebody could lose, or leave out what is not there.
    case "knows":
    case "select":
    case "lens":
    case "open-request":
    case "search":
    case "place-tiles":
    case "read-pages":
    case "show-previews":
    // The kernel looks at what it names.
    case "call":
      return null;
  }
}
