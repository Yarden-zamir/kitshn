// Semantic zoom detail levels (LOD) for the Rooms map. Pure functions so RoomsMap updates `data-lod` imperatively
// without re-rendering during continuous zoom, and only toggles live iframes when crossing the live-preview threshold.
import type { UiPrefs } from "../lib/prefs.ts";

export type MapLod = "overview" | "compact" | "full";

/** Deadband around each zoom threshold so hovering near a boundary never flickers between detail levels. */
export const LOD_HYSTERESIS = 0.03;

export interface LodState {
  readonly lod: MapLod;
  /** True when the current zoom is high enough to mount live `<iframe>` previews on large tiles. */
  readonly liveZoom: boolean;
}

export const INITIAL_LOD: LodState = { lod: "compact", liveZoom: false };

/** Resolves the active detail level and whether live tile iframes should mount at zoom scale `scale`. */
export function resolveMapLod(
  scale: number,
  prefs: Pick<UiPrefs, "overviewBelow" | "livePreviewsAbove">,
  current: LodState,
): LodState {
  const overview =
    prefs.overviewBelow > 0 &&
    (current.lod === "overview" ? scale < prefs.overviewBelow + LOD_HYSTERESIS : scale < prefs.overviewBelow);

  if (overview) return { lod: "overview", liveZoom: false };

  const liveZoom =
    prefs.livePreviewsAbove === 0
      ? true
      : current.liveZoom
        ? scale >= prefs.livePreviewsAbove - LOD_HYSTERESIS
        : scale >= prefs.livePreviewsAbove;

  return { lod: liveZoom ? "full" : "compact", liveZoom };
}
