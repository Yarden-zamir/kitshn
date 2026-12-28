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

/** A pinch around a Room shakes the zoom a little, and that is not yet a look at more than this Room. */
const ONE_ROOM = 0.9;

/**
 * The zoom below which names turn into lines on a phone. It shows one Room at a time, a big one at a small zoom, and the
 * names stay at `roomZoom`, the zoom of that Room.
 */
export const phoneOverviewBelow = (below: number, roomZoom: number): number =>
  Math.min(below, roomZoom * ONE_ROOM);

/** Deadband below the zoom of live previews, so a zoom near it never mounts and unmounts them back and forth. */
const LOD_HYSTERESIS = 0.03;

/** Whether large tiles mount live `<iframe>` previews at zoom `scale` (`above` 0: always). */
export const resolveLiveZoom = (scale: number, above: number, live: boolean): boolean =>
  above === 0 || scale >= (live ? above - LOD_HYSTERESIS : above);
