// Which commit the Job of a run builds, for one viewer. The Job keeps it in `progress.builds`, so no read of a delivery is
// needed, and a list of Jobs costs no more rows.
import { isRecord, type Builds, type CardId, type Graph, type MemberId } from "@kitshn/core";
import type * as store from "../db/store.ts";
import { seesCommits } from "./pubsub.ts";

type Kept = Builds & { readonly repoId: string };

/** Answers the commit of a Job, and `progress` without it, because everybody who sees the card can read that. */
export function jobBuilds(graph: Graph, viewer: MemberId, now: number) {
  const seen = new Map<string, boolean>();
  return (job: Pick<store.Job, "cardId" | "progress">) => {
    if (!isRecord(job.progress)) return { builds: undefined, progress: null };
    const { builds: kept, ...progress } = job.progress;
    if (!isRecord(kept) || job.cardId === null) return { builds: undefined, progress };
    const { repoId, ...builds } = kept as unknown as Kept;
    const key = `${job.cardId} ${repoId}`;
    let may = seen.get(key);
    if (may === undefined)
      seen.set(key, (may = seesCommits(graph, viewer, job.cardId as CardId, repoId, now)));
    return { builds: may ? builds : undefined, progress };
  };
}
