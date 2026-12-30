// What lies under the pointer of a drag inside the page.
import type { CardId } from "@kitshn/core/client";
import { cardDrop, isRoomDrop, parseDrop, roomDrop } from "./drop.ts";

type Point = { readonly x: number; readonly y: number };

/** The topmost `data-drop`, card or Room (`data-into`) under the pointer that `accept` takes. */
export function dropAt(point: Point, accept: (value: string) => boolean): string | null {
  for (const element of document.elementsFromPoint(point.x, point.y)) {
    if (!(element instanceof HTMLElement)) continue;
    const { drop, card, into } = element.dataset;
    const value = drop ?? (card ? cardDrop(card as CardId) : into ? roomDrop(into as never) : undefined);
    if (value !== undefined && accept(value)) return value;
  }
  return null;
}

/** The Room or Folder window under the pointer. */
export function roomAt(point: Point) {
  const value = dropAt(point, isRoomDrop);
  if (value === null) return null;
  const spot = parseDrop(value);
  return spot.kind === "room" ? spot.roomId : null;
}
