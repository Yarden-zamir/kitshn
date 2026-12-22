// How much a tile shows at each zoom. Pure functions, so RoomsMap writes the step to the DOM with no render.
import { MIN_ZOOM } from "./grid.ts";

/** The smallest text of the map, in screen pixels. */
export const TEXT_PX = 11;

/**
 * The lowest zoom of each step. Text grows in the world from step to step, so it stays at `TEXT_PX` or more on the
 * screen, and a tile drops parts to make room for its name (`data-lod` in rooms.css). A few fixed steps restyle the
 * tiles a few times over the whole zoom range, never on each frame.
 */
export const LOD_STEPS = [1, 0.85, 0.72, 0.6, 0.5, 0.42, 0.35, MIN_ZOOM] as const;

/** The lowest zoom at which every tile still shows its icon and its name on two lines: step 5. */
export const READABLE_ZOOM = LOD_STEPS[5];

export function lodStep(scale: number): number {
  const step = LOD_STEPS.findIndex((lowest) => scale >= lowest - 1e-6);
  return step === -1 ? LOD_STEPS.length - 1 : step;
}

/** The steps up to `step`, as a word list: `[data-lod~="3"]` in the CSS means "step 3 and every step further out". */
export const lodWords = (step: number): string =>
  Array.from({ length: step }, (_, index) => index + 1).join(" ");

/** The world size of `TEXT_PX` on the screen at the lowest zoom of `step`. */
export const lodText = (step: number): string => `${(TEXT_PX / LOD_STEPS[step]!).toFixed(2)}px`;

/** Deadband around the zooms of the two preferences, so hovering near one never flips the tiles back and forth. */
export const LOD_HYSTERESIS = 0.03;

/** Overview mode: whether the names of cards show as lines at zoom `scale` (`below` 0: never). */
export const resolveOverview = (scale: number, below: number, overview: boolean): boolean =>
  below > 0 && scale < (overview ? below + LOD_HYSTERESIS : below);

/** Whether large tiles mount live `<iframe>` previews at zoom `scale` (`above` 0: always). */
export const resolveLiveZoom = (scale: number, above: number, live: boolean): boolean =>
  above === 0 || scale >= (live ? above - LOD_HYSTERESIS : above);
