// The map of the viewer for a page that is not the Rooms app. A module of its own, so the `/ask` page loads the
// state decoder only when it shows a move (bundle-guard.ts).
import type { GraphInput } from "@kitshn/core/client";
import { decodeState, getJson, graphOf } from "./kernel.ts";

export const readMap = async (): Promise<GraphInput> => graphOf(decodeState(await getJson("/api/state")));
