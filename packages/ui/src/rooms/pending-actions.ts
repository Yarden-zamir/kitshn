// The changes of this tab that wait for the Worker, a passkey or an Ask: the map draws each one where it lands, and
// never shows it as done before the Worker answers (store.ts). One action is one batch, or one flow of several
// batches (`trackAction`), such as a new Folder and the moves of its cards.
import {
  cardTarget,
  roomTarget,
  targetKey,
  type CardId,
  type GraphInput,
  type MemberId,
  type PauseMode,
  type RoomId,
  type Target,
} from "@kitshn/core/client";
import { pauseModeOf } from "./apply.ts";
import type { Call } from "./source.ts";

/** A grid rectangle of a top-level Room, in cells. */
export interface FlightSlot {
  readonly col: number;
  readonly row: number;
  readonly w: number;
  readonly h: number;
}

/** One part of a pending action, with what the map needs to draw it. */
export type PendingStep =
  | {
      readonly kind: "card.move";
      readonly cardId: CardId;
      readonly toRoomId: RoomId;
      /** The grid slot of the destination Room that the card was dropped on: its ghost waits there. */
      readonly slot?: FlightSlot | undefined;
    }
  | { readonly kind: "room.move"; readonly roomId: RoomId; readonly toRoomId: RoomId }
  | { readonly kind: "promote"; readonly roomId: RoomId }
  | {
      /** A new Room (`parentRoomId` null) or Folder. `cardIds`: the cards that the flow moves into it. */
      readonly kind: "create-room";
      readonly name: string;
      readonly parentRoomId: RoomId | null;
      readonly cardIds: readonly CardId[];
      readonly slot?: FlightSlot | undefined;
    }
  | { readonly kind: "create-card"; readonly name: string; readonly roomId: RoomId }
  | { readonly kind: "delete"; readonly target: Target }
  | { readonly kind: "rename"; readonly target: Target; readonly name: string }
  | { readonly kind: "place"; readonly cardId: CardId; readonly placeId: CardId }
  /** A Wire changes on `target`. `who`: its Member, when the map knows it. */
  | { readonly kind: "access"; readonly target: Target; readonly who: MemberId | null }
  | { readonly kind: "member"; readonly memberId: MemberId | null; readonly name: string | null }
  | { readonly kind: "pause"; readonly mode: PauseMode }
  | { readonly kind: "undo" };

export interface PendingAction {
  readonly id: number;
  readonly steps: readonly PendingStep[];
  /** The action waits for the viewer's passkey (K-1723). */
  readonly passkey: boolean;
  /** The Rooms that an earlier batch of a flow already made: the map marks the real Room in place of its ghost. */
  readonly created: readonly RoomId[];
  /**
   * The action landed, but the snapshot that shows it has not loaded yet (a newer load is under way). It keeps
   * drawing until a snapshot shows it or comes from a load started after `landedAfterLoad`.
   */
  readonly landed?: boolean;
  readonly landedAfterLoad?: number | undefined;
}

/**
 * The steps of `calls`, as the map draws them. A call with no step (a capability, a tag, an Ask answer) keeps its
 * optimistic result instead. `graph` resolves the target of a `wire.delete`.
 */
export function stepsOf(
  calls: readonly Call[],
  graph: GraphInput | null,
  slots?: ReadonlyMap<CardId, FlightSlot>,
  folderSlot?: FlightSlot,
): PendingStep[] {
  return calls.flatMap((call): PendingStep[] => {
    switch (call.name) {
      case "card.move":
        return [
          {
            kind: "card.move",
            cardId: call.input.cardId,
            toRoomId: call.input.toRoomId,
            slot: slots?.get(call.input.cardId),
          },
        ];
      case "room.move":
        return [{ kind: "room.move", roomId: call.input.roomId, toRoomId: call.input.toParentRoomId }];
      case "room.turn_into_room":
        return [{ kind: "promote", roomId: call.input.roomId }];
      case "organize.createRoomAndMove":
        return [
          {
            kind: "create-room",
            name: call.input.name,
            parentRoomId: call.input.parentRoomId,
            cardIds: call.input.cards.map((card) => card.cardId),
            slot: folderSlot,
          },
        ];
      case "room.create":
        return [
          { kind: "create-room", name: call.input.name, parentRoomId: call.input.parentRoomId, cardIds: [] },
        ];
      case "card.create":
        return [{ kind: "create-card", name: call.input.name, roomId: call.input.roomId }];
      case "card.delete":
        return [{ kind: "delete", target: cardTarget(call.input.cardId) }];
      case "room.delete":
        return [{ kind: "delete", target: roomTarget(call.input.roomId) }];
      case "room.rename":
        return [{ kind: "rename", target: roomTarget(call.input.roomId), name: call.input.name }];
      case "card.set_data":
        return call.input.name === undefined
          ? []
          : [{ kind: "rename", target: cardTarget(call.input.cardId), name: call.input.name }];
      case "card.set_place":
        return [{ kind: "place", cardId: call.input.cardId, placeId: call.input.placeId }];
      case "wire.set": {
        const { targetKind, targetId, who } = call.input;
        const target: Target = targetKind === "room" ? roomTarget(targetId) : cardTarget(targetId);
        return [{ kind: "access", target, who }];
      }
      case "wire.delete": {
        const wire = graph?.wires.find((each) => each.id === call.input.wireId);
        if (wire === undefined) return [];
        const target: Target =
          wire.targetKind === "room"
            ? roomTarget(wire.targetId as RoomId)
            : cardTarget(wire.targetId as CardId);
        return [{ kind: "access", target, who: wire.who }];
      }
      case "member.set":
        return [{ kind: "member", memberId: call.input.memberId, name: call.input.name }];
      case "member.delete":
        return [{ kind: "member", memberId: call.input.memberId, name: null }];
      case "pause.set":
        return [{ kind: "pause", mode: pauseModeOf(call.input) }];
      case "change.undo":
        return [{ kind: "undo" }];
      default:
        return [];
    }
  });
}

/** Whether a call draws as a pending step until the Worker answers, instead of an optimistic result. */
export const isPreviewed = (call: Call, graph: GraphInput | null) => stepsOf([call], graph).length > 0;

const parentOf = (graph: GraphInput, roomId: RoomId) =>
  graph.rooms.find((room) => room.id === roomId)?.parentRoomId;

/** Whether `graph` already shows `step` done. A step that a snapshot cannot show (a Wire, a create) never is. */
function stepShown(graph: GraphInput, step: PendingStep): boolean {
  switch (step.kind) {
    case "card.move": {
      const card = graph.cards.find((each) => each.id === step.cardId);
      return card === undefined || card.roomId === step.toRoomId;
    }
    case "room.move": {
      const parent = parentOf(graph, step.roomId);
      return parent === undefined || parent === step.toRoomId;
    }
    case "promote": {
      const parent = parentOf(graph, step.roomId);
      return parent === undefined || parent === null;
    }
    case "delete":
      return step.target.targetKind === "card"
        ? !graph.cards.some((card) => card.id === step.target.targetId)
        : !graph.rooms.some((room) => room.id === step.target.targetId);
    case "rename":
      return step.target.targetKind === "card"
        ? graph.cards.find((card) => card.id === step.target.targetId)?.name === step.name
        : graph.rooms.find((room) => room.id === step.target.targetId)?.name === step.name;
    case "place":
      return graph.cards.find((card) => card.id === step.cardId)?.placeId === step.placeId;
    default:
      return false;
  }
}

/** Whether `graph` shows every step of `action` done. */
export const actionShown = (graph: GraphInput | null, action: Pick<PendingAction, "steps">) =>
  graph !== null && action.steps.length > 0 && action.steps.every((step) => stepShown(graph, step));

/**
 * A card move under way, which the map draws as a pending move (pending-moves.ts). `batch`: the action that sends it,
 * so two moves of the same card stay apart.
 */
export interface Flight {
  readonly cardId: CardId;
  readonly toRoomId: RoomId;
  readonly batch: number;
  readonly passkey: boolean;
  readonly slot?: FlightSlot | undefined;
}

/** The card moves of `actions`. */
export const flightsOf = (actions: readonly PendingAction[]): Flight[] =>
  actions.flatMap((action) =>
    action.steps.flatMap((step) =>
      step.kind === "card.move"
        ? [
            {
              cardId: step.cardId,
              toRoomId: step.toRoomId,
              batch: action.id,
              passkey: action.passkey,
              slot: step.slot,
            },
          ]
        : [],
    ),
  );

/** How a pending change marks a tile or a Room that is already on the map. */
export type MarkTone = "delete" | "edit" | "access" | "promote" | "create" | "source";

export interface PendingMark {
  readonly tone: MarkTone;
  /** `Deleting…`: the sticker text after its `⏳` or `🔑`. Empty for a source card of a flow (dim, no sticker). */
  readonly label: string;
  readonly passkey: boolean;
}

/** `⏳ Deleting…` or `🔑 Deleting…`: the sticker of a mark. */
export const markText = (mark: Pick<PendingMark, "label" | "passkey">) =>
  `${mark.passkey ? "🔑" : "⏳"} ${mark.label}`;

/** `Deleting, waits for your passkey`: the accessible words of a mark. */
export const markWords = (mark: Pick<PendingMark, "label" | "passkey">) =>
  `${mark.label.endsWith("…") ? mark.label.slice(0, -1) : mark.label}${mark.passkey ? ", waits for your passkey" : ""}`;

/** Which mark wins when two actions touch one tile: the stronger change shows. */
const RANK: Record<MarkTone, number> = { source: 0, access: 1, edit: 2, create: 3, promote: 4, delete: 5 };

/**
 * The mark of each card and Room (`targetKey`) that a pending action changes in place. `nameOf` names a machine of a
 * `card.set_place`. Moves draw as pending moves instead (pending-moves.ts), and new things as ghosts.
 */
export function pendingMarks(
  actions: readonly PendingAction[],
  nameOf: (cardId: CardId) => string,
): Map<string, PendingMark> {
  const marks = new Map<string, PendingMark>();
  const put = (target: Target, tone: MarkTone, label: string, passkey: boolean) => {
    const key = targetKey(target);
    const held = marks.get(key);
    if (held === undefined || RANK[tone] > RANK[held.tone]) marks.set(key, { tone, label, passkey });
  };
  for (const action of actions)
    for (const step of action.steps) {
      const { passkey } = action;
      switch (step.kind) {
        case "delete":
          put(step.target, "delete", "Deleting…", passkey);
          break;
        case "rename":
          put(step.target, "edit", `→ ${step.name}`, passkey);
          break;
        case "place":
          put(cardTarget(step.cardId), "edit", `→ ${nameOf(step.placeId)}`, passkey);
          break;
        case "promote":
          put(roomTarget(step.roomId), "promote", "Promoting…", passkey);
          break;
        case "access":
          put(step.target, "access", "Updating access…", passkey);
          break;
        case "create-room":
          for (const cardId of step.cardIds) put(cardTarget(cardId), "source", "", passkey);
          break;
        default:
          break;
      }
    }
  return marks;
}

/** `Creating folder…`: what a new Room or Folder of an action says while it waits. */
export const createLabel = (step: Extract<PendingStep, { kind: "create-room" }>) =>
  step.cardIds.length === 0
    ? step.parentRoomId === null
      ? "Creating room…"
      : "Creating folder…"
    : step.parentRoomId === null
      ? "Making room…"
      : "Grouping…";

/** The pending state of the topbar: an Undo or a pause change under way. */
export function topbarPending(actions: readonly PendingAction[]): {
  readonly undo: PendingAction | null;
  readonly pause: { readonly mode: PauseMode; readonly passkey: boolean } | null;
} {
  let undo: PendingAction | null = null;
  let pause: { mode: PauseMode; passkey: boolean } | null = null;
  for (const action of actions)
    for (const step of action.steps) {
      if (step.kind === "undo") undo = action;
      if (step.kind === "pause") pause = { mode: step.mode, passkey: action.passkey };
    }
  return { undo, pause };
}

/** The pending action that changes the Wires of `target`, or null. */
export const accessPending = (actions: readonly PendingAction[], target: Target): PendingAction | null =>
  actions.find((action) =>
    action.steps.some((step) => step.kind === "access" && targetKey(step.target) === targetKey(target)),
  ) ?? null;

/** The pending action that changes `memberId` or gives it a Wire, or null. */
export const memberPending = (actions: readonly PendingAction[], memberId: MemberId): PendingAction | null =>
  actions.find((action) =>
    action.steps.some(
      (step) =>
        (step.kind === "member" && step.memberId === memberId) ||
        (step.kind === "access" && step.who === memberId),
    ),
  ) ?? null;
