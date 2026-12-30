// Whether a request of a view may go on: what it names is there for this viewer, and the one rule lets this viewer do it.
// The frame asks it once for each request, at the moment of the change. So a right that somebody took away while a menu or
// a list of Rooms was open is gone here too.
import {
  PRIVATE_ROOM_ID,
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type KernelCall,
  type MemberId,
  type RoomId,
  type Target,
  type ViewAsk,
  type ViewSubject,
} from "@kitshn/core/client";
import { kernelCall, newWireCall } from "../rooms/apply.ts";
import { gateOptionsOf, kernelGate, moveGate } from "../rooms/impact.ts";
import { sumWires } from "../rooms/model.ts";
import { movesOf, organizeGate } from "../rooms/organize.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";

export interface Rights {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
}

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
  { graph, snapshot }: Rights,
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

/** Why `request` does not go on, in words for a person. null: it does. A passkey or an approval is no refusal. */
export function refusalOf(request: ViewAsk, rights: Rights): string | null {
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
      return null;
  }
}
