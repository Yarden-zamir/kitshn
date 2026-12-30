import type { CardId, Graph, MemberId } from "@kitshn/core";
import type { Broadcast } from "./events.ts";
import { loadGraph, readingGraph } from "./graph.ts";
import { showsJob } from "./job-view.ts";
import { controlsCard, seesKey } from "./state.ts";
import { seesCard } from "./stats.ts";
import { pushGraph, unattendedGraph } from "./unattended.ts";

type Audience = Exclude<Broadcast["to"], "all" | readonly MemberId[]>;
export const isMembers = (to: Exclude<Broadcast["to"], "all">): to is readonly MemberId[] =>
  Array.isArray(to);

/**
 * Whose tabs get the events of one batch (`map/live-after-passkey`). It loads each graph at most once, however many tabs
 * and events there are.
 */
export function liveAudience(sql: SqlStorage) {
  const once = (load: (sql: SqlStorage) => Graph) => {
    let graph: Graph | undefined;
    return () => (graph ??= load(sql));
  };
  const heard = once(pushGraph);
  // As the pages read it, so an event never says less or more than they do.
  const listed = once((from) => readingGraph(from, loadGraph(from)));
  const mapped = once((from) => readingGraph(from, unattendedGraph(from), loadGraph(from)));
  return {
    /** As the map of the viewer decides it (`readState`), for what an event may not name to everybody who hears it. */
    mapped,
    controls: (viewer: MemberId, card: CardId, now: number) => controlsCard(mapped(), viewer, card, now),
    has(to: Audience, viewer: MemberId, now: number): boolean {
      // The list of Jobs leaves out a share that kitshn cannot check there, such as one of a Room with its own time limit.
      if ("job" in to) return [heard, listed].every((graph) => showsJob(graph(), to.job, viewer, now));
      const card = to.card as CardId;
      if (to.key === undefined) return seesCard(heard(), viewer, card, now);
      return seesCard(mapped(), viewer, card, now) && seesKey(mapped(), viewer, card, to.key, now, true);
    },
  };
}
