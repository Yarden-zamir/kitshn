import type { Graph, MemberId } from "@kitshn/core";
import type { Job } from "../db/store.ts";
import { READ_MAP, holdsTopRoom, visibleGraph } from "./state.ts";

/** Who reads Jobs. `cards`: the ones that they see, or null for a reader of the whole map. */
export interface JobReader<Cards = ReadonlySet<string>> {
  readonly viewer: MemberId;
  readonly cards: Cards | null;
}

export const jobReader = (graph: Graph, viewer: MemberId, now: number): JobReader => ({
  viewer,
  cards: holdsTopRoom(graph, viewer, READ_MAP, now)
    ? null
    : new Set(visibleGraph(graph, viewer, now).cards.map((card) => card.id)),
});

/**
 * Whether somebody may see a Job (`jobs/follow-card`): they see its card, or they started it. The machine that it ran on
 * gives nobody a Job. The text of a Job whose card is gone can still name that card, so it stays with its caller.
 */
export const showsJob = (
  job: Pick<Job, "cardId" | "caller">,
  { viewer, cards }: JobReader<{ has(cardId: string): boolean }>,
): boolean => cards === null || job.caller === viewer || (job.cardId !== null && cards.has(job.cardId));

/** `showsJob` as a condition on `jobs`, with three bindings. */
export const SHOWN_JOB = "(? IS NULL OR card_id IN (SELECT value FROM json_each(?)) OR caller = ?)";
export function shownJobArgs({ viewer, cards }: JobReader) {
  const ids = cards === null ? null : JSON.stringify([...cards]);
  return [ids, ids, viewer] as const;
}
