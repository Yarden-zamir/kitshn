// Places on a Screen as data (`access/screen`): how a stored one is read, what a view changed, and which of them somebody
// may see. It is for the eye alone: nothing here says who has access. The page and the kernel use the same code, so a
// change that the page shows is the one that kitshn stores.
import { isRecord } from "./card.ts";
import { cardTarget, roomTarget, type CardId, type RoomId, type Target } from "./model.ts";
import type { ViewShow, ViewSlot, ViewTiles, ViewTilesPatch } from "./view-facts.ts";

export const MIN_COLS = 2;
export const MAX_COLS = 8;
type Span = Pick<ViewSlot, "w" | "h">;
type CardDisplay = ViewTiles["display"][string];

export const EMPTY_TILES: ViewTiles = { version: 1, rooms: {}, slots: {}, windows: {}, display: {} };

const toCells = (n: number): Span["w"] => (n >= 3 ? 3 : n >= 2 ? 2 : 1);
export const toSpan = (w: number, h: number): Span => ({ w: toCells(w), h: toCells(h) });
/** A card face at 1 wide is an icon over its name, so a 1-wide card is always 1 high. */
export const cardShape = (span: Span): Span => (span.w === 1 ? { w: 1, h: 1 } : span);

/** `auto` follows the global preference and the size of the tile; `on` and `off` override both. */
export const SHOW_MODES = ["auto", "on", "off"] as const satisfies readonly ViewShow[];

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const isCoord = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function entries<T>(value: unknown, decode: (entry: Record<string, unknown>, key: string) => T | null) {
  const out: Record<string, T> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    const decoded = isRecord(entry) ? decode(entry, key) : null;
    if (decoded !== null) out[key] = decoded;
  }
  return out;
}

const oneOf = <T extends string>(options: readonly T[], value: unknown): T | undefined =>
  options.find((option) => option === value);

/** The known fields of a stored display entry; an entry with none drops out. */
function decodeDisplay(entry: Record<string, unknown>): CardDisplay | null {
  const livePreview = oneOf(SHOW_MODES, entry.livePreview);
  const showDescription = oneOf(SHOW_MODES, entry.showDescription);
  const display: CardDisplay = {
    ...(livePreview && { livePreview }),
    ...(typeof entry.showAddress === "boolean" && { showAddress: entry.showAddress }),
    ...(showDescription && { showDescription }),
  };
  return Object.keys(display).length === 0 ? null : display;
}

/**
 * Reads a stored `ui_layout` body. The body is visual only and may come from an older build, so a bad entry
 * drops out and a bad body reads as empty: the map then packs that part again.
 */
export function decodeTiles(value: unknown): ViewTiles {
  if (!isRecord(value) || value.version !== 1) return EMPTY_TILES;
  return {
    version: 1,
    rooms: entries(value.rooms, ({ x, y, cols }) =>
      isCoord(x) && isCoord(y) && isCount(cols)
        ? { x, y, cols: Math.max(MIN_COLS, Math.min(MAX_COLS, cols)) }
        : null,
    ),
    // Slot keys are core `targetKey`s, so a `card:` key holds a card, which keeps the card shape.
    slots: entries(value.slots, ({ col, row, w, h }, key) => {
      if (!(isCount(col) && isCount(row) && isCount(w) && isCount(h))) return null;
      const span = toSpan(w, h);
      return { col, row, ...(key.startsWith("card:") ? cardShape(span) : span) };
    }),
    windows: entries(value.windows, ({ x, y, cols, rows }) =>
      isCoord(x) && isCoord(y) && isCount(cols) && isCount(rows) && cols > 0 && rows > 0
        ? { x, y, cols, rows }
        : null,
    ),
    // Bodies from before the display settings have no `display`: every card then shows `auto`.
    display: entries(value.display, decodeDisplay),
  };
}

const PARTS = ["rooms", "slots", "windows", "display"] as const;

const sameEntry = (a: object | undefined, b: object | undefined): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const [one, two] = [Object.entries(a), Object.entries(b)];
  return (
    one.length === two.length && one.every(([key, value]) => (b as Record<string, unknown>)[key] === value)
  );
};

/** `slot`, or the first one below it that covers none of `taken`. */
export function slotBelow(slot: ViewSlot, taken: readonly ViewSlot[]): ViewSlot {
  const over = taken.filter(
    (each) =>
      slot.col < each.col + each.w &&
      each.col < slot.col + slot.w &&
      slot.row < each.row + each.h &&
      each.row < slot.row + slot.h,
  );
  if (over.length === 0) return slot;
  return slotBelow({ ...slot, row: Math.max(...over.map((each) => each.row + each.h)) }, taken);
}

/** What changes `before` into `after`. null: nothing. */
export function tilesPatch(before: ViewTiles, after: ViewTiles): ViewTilesPatch | null {
  const patch: Record<string, Record<string, object | null>> = {};
  for (const part of PARTS) {
    const [old, next]: Readonly<Record<string, object>>[] = [before[part], after[part]];
    if (old === next) continue;
    const changed: Record<string, object | null> = {};
    for (const [key, value] of Object.entries(next!)) if (!sameEntry(old![key], value)) changed[key] = value;
    for (const key of Object.keys(old!)) if (!Object.hasOwn(next!, key)) changed[key] = null;
    if (Object.keys(changed).length > 0) patch[part] = changed;
  }
  return Object.keys(patch).length === 0 ? null : (patch as ViewTilesPatch);
}

/** `tiles` with `patch` on top. What no Screen can show drops out, so a view cannot store it. */
export function patchTiles(tiles: ViewTiles, patch: ViewTilesPatch): ViewTiles {
  const next: Record<string, unknown> = { ...tiles };
  const good = decodeTiles({ ...patch, version: 1 });
  for (const part of PARTS) {
    const changes = patch[part];
    if (changes === undefined) continue;
    const gone = new Set(Object.keys(changes).filter((key) => changes[key] === null));
    const kept = Object.entries(tiles[part]).filter(([key]) => !gone.has(key));
    next[part] = { ...Object.fromEntries(kept), ...good[part] };
  }
  return next as unknown as ViewTiles;
}

/** What a key of the tiles is about. null: nothing that kitshn knows. */
const targetOf = (part: (typeof PARTS)[number], key: string): Target | null => {
  if (part === "rooms" || part === "windows") return roomTarget(key as RoomId);
  if (key.startsWith("card:")) return cardTarget(key.slice("card:".length) as CardId);
  return key.startsWith("room:") ? roomTarget(key.slice("room:".length) as RoomId) : null;
};

/** Whether `sees` holds for all that a patch names. */
export const patchSeen = (patch: ViewTilesPatch, sees: (target: Target) => boolean): boolean =>
  PARTS.every((part) =>
    Object.keys(patch[part] ?? {}).every((key) => {
      const target = targetOf(part, key);
      return target !== null && sees(target);
    }),
  );

/** The part of a patch that names what somebody sees. null: nothing is left. */
export function patchOf(patch: ViewTilesPatch, sees: (target: Target) => boolean): ViewTilesPatch | null {
  const parts = PARTS.flatMap((part) => {
    const kept = Object.entries(patch[part] ?? {}).filter(([key]) => {
      const target = targetOf(part, key);
      return target !== null && sees(target);
    });
    return kept.length === 0 ? [] : [[part, Object.fromEntries(kept)] as const];
  });
  return parts.length === 0 ? null : (Object.fromEntries(parts) as ViewTilesPatch);
}

/** The places of what somebody sees. */
export const tilesSeen = (tiles: ViewTiles, sees: (target: Target) => boolean): ViewTiles => ({
  version: 1,
  ...(Object.fromEntries(
    PARTS.map((part) => [
      part,
      Object.fromEntries(
        Object.entries(tiles[part]).filter(([key]) => {
          const target = targetOf(part, key);
          return target !== null && sees(target);
        }),
      ),
    ]),
  ) as Omit<ViewTiles, "version">),
});
