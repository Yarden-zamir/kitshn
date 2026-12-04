// The pure effect of an op on a snapshot. It drives the optimistic UI (`useOptimistic`) and the demo backend,
// so both show the same result. The Worker stays the source of truth: the map reloads after each op.
import {
  GraphError,
  buildGraph,
  checkK105,
  type CardId,
  type K105Result,
  type Level,
  type Member,
  type MemberId,
  type OpInput,
  type PauseMode,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import { PRIVATE_ROOM_ID } from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";

/** The pause mode that a `pause.set` input asks for. */
export const pauseModeOf = (input: OpInput<"pause.set">): PauseMode =>
  !input.paused ? "off" : input.lockdown === true ? "lockdown" : "pause";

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
      return { ...snapshot, pauseMode: pauseModeOf(call.input) };
    case "room.rename":
    case "room.set_public": {
      const { roomId, ...patch } = call.input;
      return withGraph({
        rooms: graph.rooms.map((room) => (room.id === roomId ? { ...room, ...patch } : room)),
      });
    }
    case "card.create": {
      const { kind, roomId, placeId, body } = call.input;
      return withGraph({
        cards: [...graph.cards, { id: newId as CardId, kind, roomId, placeId, public: false, body }],
      });
    }
    case "card.delete": {
      const { cardId } = call.input;
      return withGraph({
        cards: graph.cards.filter((card) => card.id !== cardId),
        wires: graph.wires.filter((wire) => !(wire.targetKind === "card" && wire.targetId === cardId)),
      });
    }
    case "room.delete": {
      const { roomId } = call.input;
      return withGraph({
        rooms: graph.rooms.filter((room) => room.id !== roomId),
        wires: graph.wires.filter((wire) => !(wire.targetKind === "room" && wire.targetId === roomId)),
      });
    }
    case "card.set_data": {
      const { cardId, data } = call.input;
      return withGraph({
        cards: graph.cards.map((card) =>
          card.id === cardId
            ? { ...card, body: { ...(isRecord(card.body) ? card.body : {}), ...data } }
            : card,
        ),
      });
    }
    case "member.set": {
      const { memberId, ...fields } = call.input;
      const id = memberId ?? (newId as MemberId);
      // `serviceTokenId` lives in the kernel only: the graph has no field for it.
      const member: Member =
        fields.kind === "leaf"
          ? { kind: "leaf", id, name: fields.name, verifier: fields.verifier, externalId: fields.externalId }
          : { kind: "set", id, name: fields.name, memberIds: fields.memberIds };
      const known = graph.members.some((each) => each.id === id);
      return withGraph({
        members: known
          ? graph.members.map((each) => (each.id === id ? member : each))
          : [...graph.members, member],
      });
    }
    case "place.set_labels": {
      // Same body shape as the kernel: labels live in `body.machine` when the place has a machine, else in `body`.
      const { placeId, labels } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => {
          if (card.id !== placeId) return card;
          const body = isRecord(card.body) ? card.body : {};
          const machine = isRecord(body["machine"]) ? body["machine"] : null;
          return {
            ...card,
            body:
              machine !== null
                ? { ...body, machine: { ...machine, labels: [...labels] } }
                : { ...body, labels: [...labels] },
          };
        }),
      });
    }
    // Ask answers and Undo: the reload shows them. An Ask read changes nothing.
    case "ask.answer":
    case "ask.cancel":
    case "ask.read":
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

/** The `wire.set` input of `fields` on `target`. `wireId: null` makes a new Wire. */
export function wireSetInput(
  target: Target,
  wireId: WireId | null,
  fields: Omit<Wire, "id" | "targetKind" | "targetId">,
): OpInput<"wire.set"> {
  return target.targetKind === "room"
    ? { ...fields, wireId, targetKind: "room", targetId: target.targetId }
    : { ...fields, wireId, targetKind: "card", targetId: target.targetId };
}

/**
 * Why the Worker would refuse `call` before it runs: a graph that it breaks (such as a Member set cycle) or K-105.
 * null when the local checks pass; the Worker still has the last word.
 */
export function localRefusal(snapshot: RoomsSnapshot, call: Call, now: number): string | null {
  try {
    return k105Refusal(snapshot, call, now);
  } catch (error) {
    if (error instanceof GraphError)
      return `This change breaks the map: ${error.issues.map((each) => each.issue).join(", ")}.`;
    throw error;
  }
}

/** A new permanent, full-level Wire for `who` on `target`. */
export const newWireCall = (target: Target, who: MemberId, level: Level): Call => ({
  name: "wire.set",
  input: wireSetInput(target, null, { who, level, ops: null, needsPasskey: false, asks: null, endsAt: null }),
});

/** The call that turns `public` (Everyone, view only) on or off for `target`. */
export const publicCall = (target: Target, on: boolean): Call =>
  target.targetKind === "card"
    ? { name: "card.set_public", input: { cardId: target.targetId, public: on } }
    : { name: "room.set_public", input: { roomId: target.targetId, public: on } };
