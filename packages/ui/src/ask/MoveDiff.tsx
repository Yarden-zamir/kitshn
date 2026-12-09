// The matrix diff of an Ask that moves a card or Folder, for the standalone `/ask/<askId>` page. The page loads this
// module and the map state only for such an Ask, so the route-own code stays inside its budget (bundle-guard.ts).
import { buildGraph, type Graph } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { RoomColors } from "../rooms/EntityText.tsx";
import { roomColors } from "../rooms/model.ts";
import { PendingMoveDiff } from "../rooms/PendingMoves.tsx";
import { moveOfAsk } from "../rooms/pending-moves.ts";
import type { ViewerMap } from "../lib/map.ts";
import type { AskView } from "./model.ts";
// The diff and the deploy form show fields, switches, menus and entity chips: the page itself never loads them.
import "../styles/controls.css";

export interface MoveDiffProps {
  readonly ask: AskView;
  readonly now: number;
  /** Reads the map of the viewer (`GET /api/state`, or the demo map). The page passes one stable function. */
  readonly load: () => Promise<ViewerMap>;
}

/** Shows nothing while the map loads, when it fails, and when the move is not on the map of this viewer. */
export default function MoveDiff({ ask, now, load }: MoveDiffProps) {
  const [map, setMap] = useState<{ readonly graph: Graph; readonly complete: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    load().then(
      (read) => {
        if (live) setMap({ graph: buildGraph(read.graph), complete: read.complete });
      },
      (error: unknown) => console.warn("Could not read the map for the move", error),
    );
    return () => {
      live = false;
    };
  }, [load]);
  const move = map && moveOfAsk(map.graph, ask, false);
  if (!map || !move) return null;
  return (
    <RoomColors value={roomColors(map.graph)}>
      <PendingMoveDiff graph={map.graph} complete={map.complete} move={move} now={now} />
    </RoomColors>
  );
}

// The first-deploy parts load through this module too: two dynamic chunks that both reach the map modules make
// Rolldown split those modules out of the page chunk, which costs the /ask budget (bundle-guard.ts).
export { default as DeployAsk } from "./DeployAsk.tsx";
