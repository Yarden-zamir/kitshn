// How a card shows its site: the favicon or the type icon, a live frame, the social image or the description. Pure, so
// the tile, the card panel and the tests share one set of rules.
import {
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type Graph,
  type Room,
  type RoomId,
} from "@kitshn/core/client";
import type { UiPrefs } from "../lib/prefs.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { commitSlots } from "./drop.ts";
import {
  computePushLayout,
  toSpan,
  type CardDisplay,
  type Layout,
  type ShowMode,
  type Span,
} from "./grid.ts";
import { DEFAULT_WINDOW, packRoom } from "./model.ts";
import type { SiteMeta } from "./site-meta.ts";

/**
 * Limit: `frameReason` is free text from packages/edge/src/v3/kernel/site-meta.ts, so these read its words. Revisit
 * when `SiteMeta` names the reason with a typed kind.
 */
const reasonHas = (meta: SiteMeta, words: readonly string[]) =>
  words.some((word) => meta.frameReason?.includes(word) === true);

/** The site refuses every frame on purpose (`X-Frame-Options` or CSP `frame-ancestors`). */
export const refusesFrame = (meta: SiteMeta) =>
  !meta.frameable && reasonHas(meta, ["X-Frame-Options", "frame-ancestors"]);

/**
 * The Worker probe met a Cloudflare Access login. The browser of the viewer usually holds the Access cookie, so the
 * frame can still load.
 */
export const behindAccess = (meta: SiteMeta) => !meta.frameable && reasonHas(meta, ["Cloudflare Access"]);

/** A frame of the address starts a download and shows nothing (a binary file, or `Content-Disposition: attachment`). */
export const downloads = (meta: SiteMeta) =>
  !meta.frameable && reasonHas(meta, ["downloads instead of previewing"]);

/**
 * The address that a frame loads: the address after redirects when the metadata knows it. null when neither is an
 * http(s) URL (`addressUrl`), so no frame loads it.
 */
export const frameSrc = (address: string, meta: SiteMeta | null): string | null =>
  (meta === null ? null : addressUrl(meta.url)) ?? addressUrl(address);

/** A frame of this app inside itself would nest without end (an admin card that points at this host). */
const isThisOrigin = (url: string) => new URL(url).origin === window.location.origin;

/**
 * Whether to try a live frame of the site. `on` tries even a site that refuses frames (the panel offers the summary
 * when it stays blank); `auto` tries a site that allows frames or that only the Worker could not pass Access for. No
 * mode frames a download: it has nothing to show.
 */
export function canTryLive(address: string, meta: SiteMeta | null, livePreview: ShowMode): boolean {
  const src = frameSrc(address, meta);
  if (livePreview === "off" || src === null || isThisOrigin(src)) return false;
  if (meta !== null && downloads(meta)) return false;
  if (livePreview === "on") return true;
  return meta !== null && (meta.frameable || behindAccess(meta));
}

/** What the large part of a tile shows. Only tiles of `2×2` and more have that part. */
export type TileBody = "live" | "image" | "description" | "art";

export interface TileLook {
  /** The favicon to show in place of the type icon, or null for the type icon. */
  readonly favicon: string | null;
  readonly body: TileBody;
  readonly showAddress: boolean;
  /** A `2×1` tile shows the site description in place of its address. */
  readonly subDescription: boolean;
}

export const PLAIN_LOOK: TileLook = { favicon: null, body: "art", showAddress: true, subDescription: false };

/** A tile big enough for a live frame on `auto`: `3×2`, `2×3` or more. */
const roomyForLive = ({ w, h }: Span) => (w >= 3 && h >= 2) || (w >= 2 && h >= 3);

export function tileLook(
  address: string | null,
  span: Span,
  display: CardDisplay | undefined,
  prefs: UiPrefs,
  meta: SiteMeta | null,
  liveZoom = true,
): TileLook {
  const iconMode = display?.iconMode ?? "auto";
  const livePreview = display?.livePreview ?? "auto";
  const showDescription = display?.showDescription ?? "auto";
  const favicon =
    iconMode === "type" || meta?.faviconUrl == null
      ? null
      : iconMode === "favicon" || prefs.favicons
        ? meta.faviconUrl
        : null;
  const big = span.w >= 2 && span.h >= 2;
  const live =
    liveZoom &&
    address !== null &&
    big &&
    canTryLive(address, meta, livePreview) &&
    (livePreview === "on" || (prefs.livePreviews && roomyForLive(span)));
  const describe = meta !== null && showDescription !== "off";
  const body: TileBody = live
    ? "live"
    : !big || !describe
      ? "art"
      : meta.ogImage !== null && (span.w >= 3 || showDescription === "on")
        ? "image"
        : meta.description !== null
          ? "description"
          : "art";
  return {
    favicon,
    body,
    showAddress: display?.showAddress ?? true,
    subDescription: describe && showDescription === "on" && span.h === 1 && meta.description !== null,
  };
}

/** The tile sizes that the card panel offers. */
export const SIZE_PRESETS = [
  { w: 1, h: 1 },
  { w: 2, h: 1 },
  { w: 2, h: 2 },
  { w: 3, h: 2 },
  { w: 3, h: 3 },
] as const satisfies readonly Span[];
/** The tile sizes that the Folder menu offers: the card sizes and the 1-wide tall ones that only a Folder takes. */
export const FOLDER_SIZE_PRESETS = [
  { w: 1, h: 1 },
  { w: 2, h: 1 },
  { w: 1, h: 2 },
  { w: 2, h: 2 },
  { w: 3, h: 2 },
  { w: 3, h: 3 },
] as const satisfies readonly Span[];
export type SizeKey = `${Span["w"]}x${Span["h"]}`;
export const sizeKey = ({ w, h }: Span): SizeKey => `${w}x${h}`;

/** The grid of a Room: a top-level Room or a Folder window. */
function gridOf(graph: Graph, layout: Layout, roomId: RoomId) {
  const room = graph.rooms.get(roomId);
  if (!room) throw new Error(`display: no Room ${roomId}`);
  const cols =
    room.parentRoomId === null
      ? (layout.rooms[room.id]?.cols ?? null)
      : (layout.windows[room.id]?.cols ?? DEFAULT_WINDOW.cols);
  return packRoom(graph, room, layout, cols);
}

/** The grid of the Room that shows the tile of `target`: the Room of a card, or the parent Room of a Folder. */
function homeOf(target: TileTarget): RoomId {
  if (target.kind === "card") return target.card.roomId;
  if (target.folder.parentRoomId === null) throw new Error(`display: Room ${target.folder.id} is no Folder`);
  return target.folder.parentRoomId;
}

/** A card or a Folder: the two kinds of tile on a grid. */
export type TileTarget =
  { readonly kind: "card"; readonly card: Card } | { readonly kind: "folder"; readonly folder: Room };

const keyOf = (target: TileTarget) =>
  targetKey(target.kind === "card" ? cardTarget(target.card.id) : roomTarget(target.folder.id));

function tileRect(graph: Graph, layout: Layout, target: TileTarget) {
  const key = keyOf(target);
  const grid = gridOf(graph, layout, homeOf(target));
  const rect = grid.items.find((item) => item.rect.id === key)?.rect;
  if (!rect) throw new Error(`display: ${key} has no tile`);
  return { grid, rect };
}

/** The footprint of a card or Folder tile now. */
export function tileSpan(graph: Graph, layout: Layout, target: TileTarget): Span {
  const { rect } = tileRect(graph, layout, target);
  return toSpan(rect.w, rect.h);
}

/** Resizes a card or Folder tile in place and pushes its neighbours aside, as a corner resize drag does. */
export function resizeTile(graph: Graph, layout: Layout, target: TileTarget, span: Span): Layout {
  const { grid, rect } = tileRect(graph, layout, target);
  const push = computePushLayout(
    grid.items.map((item) => item.rect),
    grid.cols,
    { ...rect, ...span },
  );
  return commitSlots(layout, grid.items, push);
}

/** The footprint of the card's tile now. */
export const cardSpan = (graph: Graph, layout: Layout, card: Card): Span =>
  tileSpan(graph, layout, { kind: "card", card });

/** Resizes the card's tile in place and pushes its neighbours aside. */
export const resizeCard = (graph: Graph, layout: Layout, card: Card, span: Span): Layout =>
  resizeTile(graph, layout, { kind: "card", card }, span);

/** Sets one display field of a card, and drops the entry when every field is back on `auto`. */
export function setDisplay(layout: Layout, card: Card, patch: CardDisplay): Layout {
  const key = targetKey(cardTarget(card.id));
  const merged = { ...layout.display[key], ...patch };
  const kept = Object.fromEntries(
    Object.entries(merged).filter(([field, value]) => !isDefault(field, value)),
  ) as CardDisplay;
  const { [key]: _old, ...rest } = layout.display;
  return { ...layout, display: Object.keys(kept).length === 0 ? rest : { ...rest, [key]: kept } };
}

const isDefault = (field: string, value: unknown) =>
  value === undefined || value === "auto" || (field === "showAddress" && value === true);

/** The display settings of a card, keyed like its slot. */
export const displayOf = (layout: Layout, card: Card): CardDisplay | undefined =>
  layout.display[targetKey(cardTarget(card.id))];
