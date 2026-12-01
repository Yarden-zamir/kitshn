// The pure effect of an op on a snapshot. It drives the optimistic UI (`useOptimistic`) and the demo backend,
// so both show the same result. The Worker stays the source of truth: the map reloads after each op.
import {
  buildGraph,
  checkK105,
  type K105Result,
  type Level,
  type MemberId,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { PRIVATE_ROOM_ID } from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";

/** `newId`: the id of a room or Wire that the call creates. The Worker picks the real one. */
export function applyCall(snapshot: RoomsSnapshot, call: Call, newId: string): RoomsSnapshot {
  const { graph } = snapshot;
  const withGraph = (patch: Partial<RoomsSnapshot["graph"]>): RoomsSnapshot => ({
    ...snapshot,
    graph: { ...graph, ...patch },
  });
  switch (call.name) {
    case "card.move": {
      const { cardId, toRoomId } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => (card.id === cardId ? { ...card, roomId: toRoomId } : card)),
        // Private safety (docs/v3/architecture.md section 2.1): a card that enters Private loses its direct Wires.
        wires:
          toRoomId === PRIVATE_ROOM_ID
            ? graph.wires.filter((wire) => !(wire.targetKind === "card" && wire.targetId === cardId))
            : graph.wires,
      });
    }
    case "card.set_public": {
      const { cardId } = call.input;
      return withGraph({
        cards: graph.cards.map((card) =>
          card.id === cardId ? { ...card, public: call.input.public } : card,
        ),
      });
    }
    case "room.create": {
      const { name, parentRoomId } = call.input;
      return withGraph({
        rooms: [...graph.rooms, { id: newId as RoomId, parentRoomId, name, public: call.input.public }],
      });
    }
    case "room.move": {
      const { roomId, toParentRoomId } = call.input;
      return withGraph({
        rooms: graph.rooms.map((room) =>
          room.id === roomId ? { ...room, parentRoomId: toParentRoomId } : room,
        ),
      });
    }
    case "room.turn_into_room": {
      const { roomId } = call.input;
      return withGraph({
        rooms: graph.rooms.map((room) => (room.id === roomId ? { ...room, parentRoomId: null } : room)),
      });
    }
    case "wire.set": {
      const { wireId, ...fields } = call.input;
      const wire: Wire = { ...fields, id: wireId ?? (newId as WireId) };
      const known = graph.wires.some((each) => each.id === wire.id);
      return withGraph({
        wires: known
          ? graph.wires.map((each) => (each.id === wire.id ? wire : each))
          : [...graph.wires, wire],
      });
    }
    case "wire.delete":
      return withGraph({ wires: graph.wires.filter((wire) => wire.id !== call.input.wireId) });
    case "pause.set":
      return { ...snapshot, paused: call.input.paused };
    // Member edits, new cards, card data, Room names and publicity, Ask answers and Undo: the reload shows them.
    case "member.set":
    case "card.create":
    case "card.set_data":
    case "room.rename":
    case "room.set_public":
    case "ask.answer":
    case "ask.cancel":
    case "change.undo":
      return snapshot;
  }
}

const K105_TEXT: Record<Extract<K105Result, { ok: false }>["reason"], string> = {
  "no-admin-card": "This change leaves kitshn with no admin card (K-105).",
  "no-permanent-owner":
    "This change leaves no person with permanent control of admin (K-105). Timed, ops-scoped and asks Wires do not count.",
};

/** The K-105 reason that the Worker would give for `call`, or null. An already broken graph never blocks. */
export function k105Refusal(snapshot: RoomsSnapshot, call: Call, now: number): string | null {
  const before = checkK105(buildGraph(snapshot.graph), now);
  if (!before.ok) return null;
  const after = checkK105(buildGraph(applyCall(snapshot, call, "k105-probe").graph), now);
  return after.ok ? null : K105_TEXT[after.reason];
}

/** A new permanent, full-level Wire for `who` on `target`. */
export function newWireCall(target: Target, who: MemberId, level: Level): Call {
  const base = { wireId: null, who, level, ops: null, needsPasskey: false, asks: null, endsAt: null };
  return {
    name: "wire.set",
    input:
      target.targetKind === "room"
        ? { ...base, targetKind: "room", targetId: target.targetId }
        : { ...base, targetKind: "card", targetId: target.targetId },
  };
}
