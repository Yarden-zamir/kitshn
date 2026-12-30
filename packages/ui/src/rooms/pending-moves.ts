// The moves that wait: pending `card.move` and `room.move` Asks, read from the exact Ask text (`<op> <canonical JSON
// input>`, askText in packages/edge/src/v3/kernel/asks.ts), and the card and Folder moves of this tab that wait for the
// Worker (pending-actions.ts). The map draws each one as a ghost at the destination with a connector from the origin.
import {
  type AskId,
  type CardId,
  type Graph,
  type Room,
  type RoomId,
  type ViewMove,
  type ViewMovePath,
  isRecord,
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

type MoveInput =
  | { readonly kind: "card"; readonly id: CardId; readonly to: RoomId }
  | { readonly kind: "folder"; readonly id: RoomId; readonly to: RoomId };

/** The input of a move Ask, or null when the Ask is no move or its text does not parse. */
export function moveInput(ask: Pick<AskView, "op" | "command">): MoveInput | null {
  if (ask.op !== "card.move" && ask.op !== "room.move") return null;
  const prefix = `${ask.op} `;
  if (!ask.command.startsWith(prefix)) return null;
  let input: unknown;
  try {
    input = JSON.parse(ask.command.slice(prefix.length));
  } catch {
    return null;
  }
  if (!isRecord(input)) return null;
  if (ask.op === "card.move")
    return typeof input.cardId === "string" && typeof input.toRoomId === "string"
      ? { kind: "card", id: input.cardId as CardId, to: input.toRoomId as RoomId }
      : null;
  return typeof input.roomId === "string" && typeof input.toParentRoomId === "string"
    ? { kind: "folder", id: input.roomId as RoomId, to: input.toParentRoomId as RoomId }
    : null;
}

/** The move that `ask` asks for, on the map as it is. null: no move, or its card, Folder or Room is not on this map. */
export function moveOfAsk(graph: Graph, ask: AskView, mine: boolean): PendingMove | null {
  const path = pathOf(graph, moveInput(ask));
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
    const [kind, ...rest] = target.split(":");
    const [what, to] = [rest.join(":"), movesTo as RoomId | undefined];
    if (to === undefined || expiresAt <= now) return [];
    const path = pathOf(
      graph,
      kind === "card" ? { kind, id: what as CardId, to } : { kind: "folder", id: what as RoomId, to },
    );
    const waits = rows.flatMap((row) => (row.kind === "approval" && !row.answered ? [row.label] : []));
    const approver = new Intl.ListFormat("en", { type: "conjunction" }).format(waits);
    const ask = { id: id as AskId, approver, caller: { name: names?.caller ?? caller } };
    return path ? [{ ask, view: null, mine: own.has(id), ...path }] : [];
  });
}

function pathOf(graph: Graph, input: MoveInput | null): MovePath | null {
  if (input === null) return null;
  const to = graph.rooms.get(input.to);
  if (to === undefined) return null;
  if (input.kind === "card") {
    const card = graph.cards.get(input.id);
    const from = card && graph.rooms.get(card.roomId);
    if (!card || !from || card.roomId === to.id) return null;
    return { subject: { kind: "card", card }, from, to };
  }
  const room = graph.rooms.get(input.id);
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
