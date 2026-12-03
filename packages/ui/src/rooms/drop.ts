// What a card drop does, from the logical point inside one room grid. Pure, so the live preview during the
// drag and the commit on release always agree.
import {
  LEVELS,
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Level,
  type Room,
  type RoomId,
  type Target,
} from "@kitshn/core/client";
import {
  cellAt,
  computePushLayout,
  edgeInsertCell,
  hitRect,
  type Cell,
  type Edge,
  type GridRect,
  toSpan,
  type Layout,
  type Slot,
  type Span,
} from "./grid.ts";
import type { GridItem } from "./model.ts";

export type DropIntent =
  /** Land in a slot of the room, pushing colliding cards aside. */
  | {
      readonly kind: "slot";
      readonly roomId: RoomId;
      readonly slot: GridRect;
      readonly pushed: ReadonlyMap<string, Cell>;
      /** The card edge under the pointer that pushes it aside, for the edge bar. */
      readonly edge: { readonly rect: GridRect; readonly zone: Edge } | null;
    }
  /** Center of a card in a top-level room: make a Folder that holds both cards. */
  | { readonly kind: "folder-new"; readonly roomId: RoomId; readonly target: Card; readonly slot: GridRect }
  /** Center of a Folder tile: move into that Folder. */
  | { readonly kind: "into-folder"; readonly folder: Room };

export interface DropGrid {
  readonly room: Room;
  readonly cols: number;
  readonly items: readonly GridItem[];
}

export type SlotIntent = Extract<DropIntent, { kind: "slot" }>;

export function resolveCardDrop(grid: DropGrid, card: Card, span: Span, lx: number, ly: number): DropIntent {
  const key = targetKey(cardTarget(card.id));
  const hit = hitRect(
    grid.items.map((item) => item.rect),
    lx,
    ly,
    key,
  );
  const item = hit && grid.items.find((each) => each.rect.id === hit.rect.id);
  const canNest = grid.room.parentRoomId === null;
  if (hit && item && hit.zone === "center" && canNest) {
    if (item.kind === "folder") return { kind: "into-folder", folder: item.room };
    return { kind: "folder-new", roomId: grid.room.id, target: item.card, slot: item.rect };
  }
  return resolveSlotDrop(grid, key, span, lx, ly);
}

/**
 * The slot under the logical point for the tile `key`: an edge pushes that tile aside, a center pushes it away.
 * A Folder drag takes only this, so a Folder never lands inside another tile.
 */
export function resolveSlotDrop(grid: DropGrid, key: string, span: Span, lx: number, ly: number): SlotIntent {
  const rects = grid.items.map((item) => item.rect);
  const hit = hitRect(rects, lx, ly, key);
  const edge = hit === null || hit.zone === "center" ? null : { rect: hit.rect, zone: hit.zone };
  const cell = edge
    ? edgeInsertCell(edge.rect, edge.zone, span.w, grid.cols)
    : cellAt(lx, ly, grid.cols, span.w);
  const push = computePushLayout(rects, grid.cols, { id: key, ...cell, w: span.w, h: span.h });
  return { kind: "slot", roomId: grid.room.id, slot: push.slot, pushed: push.pushed, edge };
}

/** Saves the whole room as it shows after a slot drop, so the next pack cannot reshuffle it. */
export function commitSlots(
  layout: Layout,
  items: readonly GridItem[],
  intent: Pick<SlotIntent, "slot" | "pushed">,
): Layout {
  const slots: Record<string, Slot> = { ...layout.slots };
  for (const { rect } of items) {
    const at = intent.pushed.get(rect.id) ?? rect;
    slots[rect.id] = { col: at.col, row: at.row, ...toSpan(rect.w, rect.h) };
  }
  const { slot } = intent;
  slots[slot.id] = { col: slot.col, row: slot.row, ...toSpan(slot.w, slot.h) };
  return { ...layout, slots };
}

/** Where a dragged Member or card lands, read from the `data-drop` of the element under the pointer. */
export type DropSpot =
  | { readonly kind: "room"; readonly roomId: RoomId }
  | { readonly kind: "card"; readonly cardId: CardId }
  | { readonly kind: "tier"; readonly target: Target; readonly level: Level };

export const roomDrop = (roomId: RoomId) => `room|${roomId}`;
export const cardDrop = (cardId: CardId) => `card|${cardId}`;
export const tierDrop = (target: Target, level: Level) => `tier|${targetKey(target)}|${level}`;

/** Reads a `data-drop` value. A value that no helper above writes is a bug, so it throws. */
export function parseDrop(value: string): DropSpot {
  const [kind, id, level] = value.split("|");
  if (kind === "room" && id) return { kind: "room", roomId: id as RoomId };
  if (kind === "card" && id) return { kind: "card", cardId: id as CardId };
  const tierLevel = LEVELS.find((each) => each === level);
  if (kind === "tier" && id && tierLevel) {
    const colon = id.indexOf(":");
    const targetKind = id.slice(0, colon);
    const targetId = id.slice(colon + 1);
    if (targetKind === "room")
      return { kind: "tier", target: roomTarget(targetId as RoomId), level: tierLevel };
    if (targetKind === "card")
      return { kind: "tier", target: cardTarget(targetId as CardId), level: tierLevel };
  }
  throw new Error(`parseDrop: bad drop value ${value}`);
}
