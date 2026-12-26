import type { CardId, Graph, MemberId } from "@kitshn/core";
import type { Broadcast } from "./events.ts";
import { loadGraph } from "./graph.ts";
import { showsJob } from "./job-view.ts";
import { READ_MAP, holdsTopRoom, seesKey } from "./state.ts";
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
  const [heard, listed, unattended] = [once(pushGraph), once(loadGraph), once(unattendedGraph)];
  const showsJobIn = (
    graph: Graph,
    job: Extract<Audience, { job: unknown }>["job"],
    viewer: MemberId,
    now: number,
  ) =>
    showsJob(job, {
      viewer,
      cards: holdsTopRoom(graph, viewer, READ_MAP, now)
        ? null
        : { has: (id) => seesCard(graph, viewer, id as CardId, now) },
    });
  return {
    /** For what an event may name only to somebody who needs no passkey for it. */
    unattended,
    has(to: Audience, viewer: MemberId, now: number): boolean {
      // The list of Jobs leaves out a share that kitshn cannot check there, such as one with its own time limit.
      if ("job" in to) return [heard, listed].every((graph) => showsJobIn(graph(), to.job, viewer, now));
      const card = to.card as CardId;
      if (to.key === undefined) return seesCard(heard(), viewer, card, now);
      return (
        seesCard(unattended(), viewer, card, now) && seesKey(unattended(), viewer, card, to.key, now, true)
      );
    },
  };
}
