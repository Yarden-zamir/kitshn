// The map of the viewer for a page that is not the Rooms app. A module of its own, so the `/ask` page loads the
// state decoder only when it shows a move (bundle-guard.ts).
import type { GraphInput } from "@kitshn/core/client";
import { getJson } from "./kernel.ts";
import { decodeState, graphOf } from "./state.ts";

/** The map of a viewer. `complete`: the viewer reads the whole map, so a diff of it hides no Wire. */
export interface ViewerMap {
  readonly graph: GraphInput;
  readonly complete: boolean;
}

export const readMap = async (): Promise<ViewerMap> => {
  const state = decodeState(await getJson("/api/state"));
  return { graph: graphOf(state), complete: state.admin };
};
