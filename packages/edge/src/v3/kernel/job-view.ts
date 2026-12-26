import { cardTarget, type CardId, type Graph, type MemberId } from "@kitshn/core";
import type { Job } from "../db/store.ts";
import { READ_MAP, holdsTopRoom, seesTarget, visibleGraph } from "./state.ts";

/** Who reads Jobs. `cards`: the ones that they see, or null for a reader of the whole map. */
export interface JobReader {
  /** null: no Member, who sees no Job, also none that they started. */
  readonly viewer: MemberId | null;
  readonly cards: ReadonlySet<string> | null;
}

/** `showsJob` for the lists, which read many Jobs at once. */
export const jobReader = (graph: Graph, viewer: MemberId, now: number): JobReader => ({
  viewer: graph.members.has(viewer) ? viewer : null,
  cards: holdsTopRoom(graph, viewer, READ_MAP, now)
    ? null
    : new Set(visibleGraph(graph, viewer, now).cards.map((card) => card.id)),
});
/** `showsJob` as a condition on `jobs`, with the three bindings of `shownJobArgs`. */
export const SHOWN_JOB = "(? IS NULL OR card_id IN (SELECT value FROM json_each(?)) OR caller = ?)";
export function shownJobArgs({ viewer, cards }: JobReader) {
  const ids = cards === null ? null : JSON.stringify([...cards]);
  return [ids, ids, viewer] as const;
}

/**
 * Whether a Member may see a Job (`jobs/follow-card`): they see its card, or they started it. The machine that it ran on
 * gives nobody a Job. The text of a Job whose card is gone can still name that card, so it stays with its caller.
 */
export function showsJob(
  graph: Graph,
  job: Pick<Job, "cardId" | "caller">,
  viewer: MemberId,
  now: number,
): boolean {
  if (!graph.members.has(viewer)) return false;
  if (job.caller === viewer || holdsTopRoom(graph, viewer, READ_MAP, now)) return true;
  const cardId = job.cardId as CardId | null;
  return cardId !== null && graph.cards.has(cardId) && seesTarget(graph, viewer, cardTarget(cardId), now);
}
