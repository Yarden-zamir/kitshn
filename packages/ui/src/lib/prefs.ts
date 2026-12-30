// The UI preferences of this browser: global defaults that each card's display settings can override. They live in
// `localStorage`, so the Settings panel and the map read and write the same key.
import { isRecord, type ViewSettings } from "@kitshn/core/client";
import { createContext, use, useSyncExternalStore } from "react";

export const PAN_MODES = ["select", "hand"] as const;
export type PanMode = (typeof PAN_MODES)[number];
/** Zoom below which the names of cards turn into lines (`0` = Off): Overview mode. */
export const OVERVIEW_ZOOM_OPTIONS = [0, 0.45, 0.55, 0.65] as const;
export type OverviewZoom = (typeof OVERVIEW_ZOOM_OPTIONS)[number];
/** Zoom level at or above which large tiles mount live site iframes (`0` = Always). */
export const LIVE_PREVIEW_ZOOM_OPTIONS = [0, 0.65, 0.85, 1] as const;
export type LivePreviewZoom = (typeof LIVE_PREVIEW_ZOOM_OPTIONS)[number];

export interface UiPrefs extends ViewSettings {
  /** The Screen that somebody chose on this device. null: the one that every device starts with. */
  readonly screen: string | null;
  /** The view that somebody chose for a Screen: `map`, `list` or a card that brings one. None: the first one of the Screen. */
  readonly roomsViews: Readonly<Record<string, string>>;
  /** Somebody closed the hint of the switch, or used it. */
  readonly knowsViews: boolean;
  /** Card tiles show the favicon of their site in place of the type icon. */
  readonly favicons: boolean;
  /** Large card tiles show a live frame of their site. */
  readonly livePreviews: boolean;
  readonly tooltips: boolean;
  /** Room and Folder window drags snap to the canvas grid. */
  readonly snapRoomsToGrid: boolean;
  /** What a left drag on empty canvas does when the map opens. */
  readonly defaultPanMode: PanMode;
  /** The names of cards turn into lines below this zoom factor (`0` = Off). A phone keeps the names of the one Room that it shows. */
  readonly overviewBelow: OverviewZoom;
  /** Mount live `<iframe>` previews only at or above this zoom factor (`0` = Always). */
  readonly livePreviewsAbove: LivePreviewZoom;
  /** The map draws pending moves: ghost cards, connectors and the pending stickers on their origins. */
  readonly pendingOnMap: boolean;
  /** The map tags each app card whose env stops its next deploy (the Env alerts overlay of the lenses). */
  readonly envAlerts: boolean;
}

export const UI_PREFS_KEY = "kitshn.ui.prefs";
export const DEFAULT_UI_PREFS: UiPrefs = {
  screen: null,
  roomsViews: {},
  knowsViews: false,
  favicons: true,
  livePreviews: true,
  tooltips: true,
  snapRoomsToGrid: false,
  defaultPanMode: "select",
  overviewBelow: 0.65,
  livePreviewsAbove: 0.65,
  pendingOnMap: true,
  envAlerts: true,
};
/** `writeUiPrefs` fires it, because the `storage` event reaches only the other tabs. */
const CHANGE_EVENT = "kitshn-ui-prefs";

const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);

function readRaw(): string | null {
  try {
    return localStorage.getItem(UI_PREFS_KEY);
  } catch {
    // Blocked storage (a private window or a sandbox) reads as the defaults.
    return null;
  }
}

/** Decodes the stored JSON field by field: a missing or bad field takes its default. */
export function decodeUiPrefs(raw: string | null): UiPrefs {
  let value: unknown = null;
  try {
    value = raw === null ? null : JSON.parse(raw);
  } catch {
    value = null;
  }
  if (!isRecord(value)) return DEFAULT_UI_PREFS;
  return {
    screen: typeof value.screen === "string" ? value.screen : null,
    roomsViews: isRecord(value.roomsViews)
      ? Object.fromEntries(
          Object.entries(value.roomsViews).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {},
    knowsViews: flag(value.knowsViews, DEFAULT_UI_PREFS.knowsViews),
    favicons: flag(value.favicons, DEFAULT_UI_PREFS.favicons),
    livePreviews: flag(value.livePreviews, DEFAULT_UI_PREFS.livePreviews),
    tooltips: flag(value.tooltips, DEFAULT_UI_PREFS.tooltips),
    snapRoomsToGrid: flag(value.snapRoomsToGrid, DEFAULT_UI_PREFS.snapRoomsToGrid),
    defaultPanMode:
      PAN_MODES.find((mode) => mode === value.defaultPanMode) ?? DEFAULT_UI_PREFS.defaultPanMode,
    overviewBelow:
      OVERVIEW_ZOOM_OPTIONS.find((zoom) => zoom === value.overviewBelow) ?? DEFAULT_UI_PREFS.overviewBelow,
    livePreviewsAbove:
      LIVE_PREVIEW_ZOOM_OPTIONS.find((zoom) => zoom === value.livePreviewsAbove) ??
      DEFAULT_UI_PREFS.livePreviewsAbove,
    pendingOnMap: flag(value.pendingOnMap, DEFAULT_UI_PREFS.pendingOnMap),
    envAlerts: flag(value.envAlerts, DEFAULT_UI_PREFS.envAlerts),
  };
}

/** The decoded preferences, cached in memory so `useUiPrefs` avoids `localStorage.getItem` on every render. */
let cached: { readonly raw: string | null; readonly prefs: UiPrefs } = { raw: null, prefs: DEFAULT_UI_PREFS };
let subscribers = 0;

function refreshCache(): UiPrefs {
  const raw = readRaw();
  if (raw !== cached.raw) cached = { raw, prefs: decodeUiPrefs(raw) };
  return cached.prefs;
}

export const readUiPrefs = (): UiPrefs => refreshCache();

export function writeUiPrefs(patch: Partial<UiPrefs>): void {
  const next = { ...readUiPrefs(), ...patch };
  const raw = JSON.stringify(next);
  try {
    localStorage.setItem(UI_PREFS_KEY, raw);
  } catch {
    // Blocked storage loses the preference: the UI then keeps the defaults.
  }
  cached = { raw, prefs: next };
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  if (subscribers === 0) refreshCache();
  subscribers += 1;
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === UI_PREFS_KEY) {
      refreshCache();
      onChange();
    }
  };
  const onLocal = () => {
    refreshCache();
    onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onLocal);
  return () => {
    subscribers = Math.max(0, subscribers - 1);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onLocal);
  };
}

function snapshot(): UiPrefs {
  return subscribers === 0 ? refreshCache() : cached.prefs;
}

/** The preferences that a view got with its state. null: outside a view, the ones of this browser. */
export const TilePrefs = createContext<ViewSettings | null>(null);
/** The preferences for a tile or a mark, which stands in a view and in the panels. */
export const useTilePrefs = (): ViewSettings => {
  const own = useUiPrefs();
  return use(TilePrefs) ?? own;
};

/** The preferences, live: a change in this tab (`writeUiPrefs`) or in another tab renders again. */
export const useUiPrefs = (): UiPrefs => useSyncExternalStore(subscribe, snapshot, () => DEFAULT_UI_PREFS);
