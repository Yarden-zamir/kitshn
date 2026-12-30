// The moves that wait: pending `card.move` and `room.move` requests, read from what each call needs (`movedBy`), and the
// card and Folder moves of this tab that wait for the Worker (pending-actions.ts). The map draws each one as a ghost at
// the destination with a connector from the origin.
import {
  cardTarget,
  roomTarget,
  type AskId,
  type CardId,
  type Graph,
  type Room,
  type RoomId,
  type MoveTargets,
  type ViewMove,
  type ViewMovePath,
} from "@kitshn/core/client";
import type { MovingRequest } from "../ask/use-identity.ts";
import { statusAt, type AskView } from "../ask/model.ts";
import { cardFace } from "./face.ts";
import type { GhostNeed } from "./model.ts";
import type { FlightSlot, PendingAction } from "./pending-actions.ts";

export type MoveSubject = ViewMovePath["subject"];
/** What a view draws of a move: what moves, from where, to where. */
export type MovePath = ViewMovePath;

/** A move with its whole request, which only the frame of a view reads. */
export interface PendingMove extends ViewMove {
  /** The ordinary request, which the frame can answer. null: combined approvals keep it, so its own page does. */
  readonly view: AskView | null;
}

/** The part of a move that a view gets: the names of its request, and none of its text. */
export const shownMove = ({ subject, from, to, mine, ask }: PendingMove): ViewMove => ({
  subject,
  from,
  to,
  mine,
  ask: { id: ask.id, approver: ask.approver, caller: { name: ask.caller.name } },
});

/** A card or Folder move of this tab that waits for the Worker, or for the viewer's passkey. */
export interface FlightMove extends MovePath {
  readonly flight: {
    /** Unique among the moves under way: the action and what moves. */
    readonly key: string;
    readonly passkey: boolean;
    /** The dropped slot that the ghost waits in (a card dropped on a top-level Room). */
    readonly slot?: FlightSlot | undefined;
  };
}

/** The moves under way that the map can draw: a card or Folder it sees, into another Room it sees. */
export function flightMoves(graph: Graph, actions: readonly PendingAction[]): FlightMove[] {
  return actions.flatMap((action) =>
    action.steps.flatMap((step): FlightMove[] => {
      const to =
        step.kind === "card.move" || step.kind === "room.move" ? graph.rooms.get(step.toRoomId) : undefined;
      if (to === undefined) return [];
      const flight = (id: string, slot?: FlightSlot) => ({
        key: `${action.id}-${id}`,
        passkey: action.passkey,
        slot,
      });
      if (step.kind === "card.move") {
        const card = graph.cards.get(step.cardId);
        const from = card && graph.rooms.get(card.roomId);
        if (!card || !from || from.id === to.id) return [];
        return [{ flight: flight(card.id, step.slot), subject: { kind: "card", card }, from, to }];
      }
      if (step.kind !== "room.move") return [];
      const room = graph.rooms.get(step.roomId);
      const from = room?.parentRoomId == null ? undefined : graph.rooms.get(room.parentRoomId);
      if (!room || !from || from.id === to.id) return [];
      return [{ flight: flight(room.id), subject: { kind: "folder", room }, from, to }];
    }),
  );
}

/** A ghost tile that waits in a Room with no move to it: a card or Folder that an action of this tab makes. */
export interface Arrival {
  readonly key: string;
  /** The Room or Folder that it lands in. A Folder's ghost waits in the Folder's Room. */
  readonly to: Room;
  /** The free slot of a top-level Room that it was dropped on. */
  readonly slot: FlightSlot | null;
}

/** The move that `ask` asks for, on the map as it is. null: no move, or its card, Folder or Room is not on this map. */
export function moveOfAsk(graph: Graph, ask: AskView, mine: boolean): PendingMove | null {
  const path = pathOf(graph, ask.moves ?? null);
  return path && { ask, view: ask, mine, ...path };
}

/** The moves among the open requests of combined approvals. Who made one and can also answer it sees it once, as theirs. */
export function requestedMoves(
  graph: Graph,
  toAnswer: readonly MovingRequest[],
  mine: readonly MovingRequest[],
  now: number,
): PendingMove[] {
  const own = new Set(mine.map(({ id }) => id));
  const all = [...mine, ...toAnswer.filter(({ id }) => !own.has(id))];
  return all.flatMap(({ id, target, movesTo, names, caller, rows, expiresAt }): PendingMove[] => {
    if (movesTo === undefined || expiresAt <= now) return [];
    const [kind, ...rest] = target.split(":");
    const what =
      kind === "card" ? cardTarget(rest.join(":") as CardId) : roomTarget(rest.join(":") as RoomId);
    const path = pathOf(graph, { what, toRoomId: movesTo as RoomId });
    const waits = rows.flatMap((row) => (row.kind === "approval" && !row.answered ? [row.label] : []));
    const approver = new Intl.ListFormat("en", { type: "conjunction" }).format(waits);
    const ask = { id: id as AskId, approver, caller: { name: names?.caller ?? caller } };
    return path ? [{ ask, view: null, mine: own.has(id), ...path }] : [];
  });
}

function pathOf(graph: Graph, moves: MoveTargets | null): MovePath | null {
  if (moves === null) return null;
  const to = graph.rooms.get(moves.toRoomId);
  if (to === undefined) return null;
  if (moves.what.targetKind === "card") {
    const card = graph.cards.get(moves.what.targetId);
    const from = card && graph.rooms.get(card.roomId);
    if (!card || !from || card.roomId === to.id) return null;
    return { subject: { kind: "card", card }, from, to };
  }
  const room = graph.rooms.get(moves.what.targetId);
  const from = room?.parentRoomId == null ? undefined : graph.rooms.get(room.parentRoomId);
  if (!room || !from || from.id === to.id) return null;
  return { subject: { kind: "folder", room }, from, to };
}

/**
 * The pending moves that the map shows: the Asks that the viewer answers and the Asks that the viewer made. A move
 * whose card, Folder or Room the viewer does not see, or that already landed, shows nothing.
 */
export function pendingMoves(
  graph: Graph,
  asksToAnswer: readonly AskView[],
  myAsks: readonly AskView[],
  now: number,
): PendingMove[] {
  const seen = new Set<string>();
  const moves: PendingMove[] = [];
  for (const [asks, mine] of [
    [asksToAnswer, false],
    [myAsks, true],
  ] as const)
    for (const ask of asks) {
      if (seen.has(ask.id)) continue;
      seen.add(ask.id);
      const move = statusAt(ask, now) === "pending" ? moveOfAsk(graph, ask, mine) : null;
      if (move !== null) moves.push(move);
    }
  return moves;
}

/** The dropped slot that the ghost of `move` waits in: only a card move of this tab dropped on a top-level Room has one. */
export const ghostSlot = (move: MovePath | Arrival): FlightSlot | null =>
  "slot" in move
    ? move.to.parentRoomId === null
      ? move.slot
      : null
    : "flight" in move && move.to.parentRoomId === null
      ? ((move as FlightMove).flight.slot ?? null)
      : null;

/**
 * The ghost cards that each top-level Room shows: a move into a Folder lands in the Folder's Room. A ghost with a
 * dropped slot waits in that slot, so it adds no row unless the slot reaches below the grid (`bottom`).
 */
export function ghostCounts(moves: readonly (MovePath | Arrival)[]): Map<RoomId, GhostNeed> {
  const needs = new Map<RoomId, GhostNeed>();
  for (const move of moves) {
    const top = move.to.parentRoomId ?? move.to.id;
    const need = needs.get(top) ?? { count: 0, bottom: 0 };
    const slot = ghostSlot(move);
    needs.set(
      top,
      slot === null
        ? { ...need, count: need.count + 1 }
        : { ...need, bottom: Math.max(need.bottom, slot.row + slot.h) },
    );
  }
  return needs;
}

/** `riffle`, or the Folder name. */
export const subjectName = (subject: MoveSubject) =>
  subject.kind === "card" ? cardFace(subject.card).title : subject.room.name;
