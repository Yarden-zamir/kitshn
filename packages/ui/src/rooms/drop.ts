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
  cardShape,
  cellAt,
  computePushLayout,
  edgeInsertCell,
  hitRect,
  placeBatch,
  type BatchItem,
  type Cell,
  type Edge,
  type GridRect,
  toSpan,
  type Layout,
  type Slot,
  type Span,
} from "./grid.ts";
import { savedSpan, type GridItem } from "./model.ts";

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

/** `group` holds the other selected cards that move with `card`: they are never a target and never pushed aside. */
export function resolveCardDrop(
  grid: DropGrid,
  card: Card,
  span: Span,
  lx: number,
  ly: number,
  group: readonly Card[],
): DropIntent {
  const key = targetKey(cardTarget(card.id));
  const lifted = new Set(group.map((each) => targetKey(cardTarget(each.id))));
  const rest: DropGrid = { ...grid, items: grid.items.filter((item) => !lifted.has(item.rect.id)) };
  const hit = hitRect(
    rest.items.map((item) => item.rect),
    lx,
    ly,
    key,
  );
  const item = hit && rest.items.find((each) => each.rect.id === hit.rect.id);
  const canNest = grid.room.parentRoomId === null;
  if (hit && item && hit.zone === "center" && canNest) {
    if (item.kind === "folder") return { kind: "into-folder", folder: item.room };
    return { kind: "folder-new", roomId: grid.room.id, target: item.card, slot: item.rect };
  }
  return resolveSlotDrop(rest, key, span, lx, ly);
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

/**
 * `intent` against the room as it shows now, for a drop that lands later (a move to another Room waits for the
 * Worker): the tile keeps its dropped slot and pushes aside the tiles of the room now, not the tiles that the room had
 * at the drop. `lifted`: the slot keys of the tiles that move with it, which are never pushed.
 */
export function rebaseSlot(
  grid: DropGrid,
  intent: SlotIntent,
  lifted: ReadonlySet<string> = new Set(),
): SlotIntent {
  const rects = grid.items.filter((item) => !lifted.has(item.rect.id)).map((item) => item.rect);
  const push = computePushLayout(rects, grid.cols, intent.slot);
  return { ...intent, slot: push.slot, pushed: push.pushed };
}

/** A card of a dropped selection and its tile now, when it shows on a grid. */
export interface Lifted {
  readonly card: Card;
  readonly rect: GridRect | undefined;
}

/** Every tile of the room that a selection drops in, after the drop. No two tiles share a cell. */
export interface GroupPlan {
  /** The tile of each dropped card: the lead card first, then the rest in placing order. */
  readonly moving: readonly GridRect[];
  /** The tiles that stay in the room, at the cells that the drop pushes them to. */
  readonly staying: readonly GridRect[];
}

/**
 * Where a selection lands in a slot drop. The live preview and the commit both read it, so they always agree. The
 * lead card takes the slot, and the cards that stay move aside as the intent says. A card from the room of the lead
 * card keeps its offset from it when that cell is free; every other card takes the first free cell from the lead row
 * on.
 */
export function planGroupSlots(
  layout: Layout,
  grid: DropGrid,
  intent: SlotIntent,
  lead: Lifted,
  group: readonly Lifted[],
): GroupPlan {
  const moving = new Set([lead, ...group].map(({ card }) => targetKey(cardTarget(card.id))));
  const staying = grid.items
    .filter((item) => !moving.has(item.rect.id))
    .map(({ rect }) => ({ ...rect, ...intent.pushed.get(rect.id) }));
  const rest = group.map(({ card, rect }): BatchItem => {
    // A card in a closed Folder has no tile now: it keeps the size that the layout saves for it.
    const size = rect ?? savedSpan(layout, card);
    const span = cardShape(toSpan(Math.min(size.w, grid.cols), size.h));
    const keeps = rect && lead.rect && card.roomId === lead.card.roomId;
    const prefer = keeps
      ? {
          col: Math.max(0, Math.min(grid.cols - span.w, intent.slot.col + rect.col - lead.rect.col)),
          row: Math.max(0, intent.slot.row + rect.row - lead.rect.row),
        }
      : null;
    return { id: targetKey(cardTarget(card.id)), ...span, prefer };
  });
  // The cards that keep their shape go first, so a card from another room never takes their cell.
  const ordered = rest.toSorted((a, b) => Number(b.prefer !== null) - Number(a.prefer !== null));
  const placed = placeBatch([intent.slot, ...staying], grid.cols, intent.slot, ordered);
  return { moving: [intent.slot, ...placed], staying };
}

/** Saves the room that a selection drops in, exactly as `planGroupSlots` places it. */
export function commitGroupSlots(
  layout: Layout,
  grid: DropGrid,
  intent: SlotIntent,
  lead: Lifted,
  group: readonly Lifted[],
): Layout {
  const { moving, staying } = planGroupSlots(layout, grid, intent, lead, group);
  const slots: Record<string, Slot> = { ...layout.slots };
  for (const rect of [...moving, ...staying])
    slots[rect.id] = { col: rect.col, row: rect.row, ...toSpan(rect.w, rect.h) };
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

/** Whether a `data-drop` names a Room. */
export const isRoomDrop = (value: string) => value.startsWith("room|");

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
