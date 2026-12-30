// What a person reads of a Job. The Job of a run keeps the commit that it builds in `progress.builds`, so a list of Jobs
// costs no more rows. Everybody who sees the card reads the Job, and a share of an app says nothing about its commits
// (events/unlinked-app). So each answer to a person takes its Jobs from here, and never from the store.
import { isRecord, type Builds, type CardId, type Graph, type MemberId } from "@kitshn/core";
import type * as store from "../db/store.ts";
import { seesCommits } from "./pubsub.ts";

/** A Job for one viewer. `builds` always stands here, so a stored Job is none: an answer that takes one does not compile. */
export type ShownJob = Omit<store.Job, "progress"> & {
  readonly progress: Readonly<Record<string, store.Json>> | null;
  readonly builds: Builds | undefined;
};
type Kept = Builds & { readonly repoId: string };

export function jobsFor(graph: Graph, viewer: MemberId, now: number): (job: store.Job) => ShownJob {
  const seen = new Map<string, boolean>();
  return (job) => {
    if (!isRecord(job.progress)) return { ...job, progress: null, builds: undefined };
    const { builds: kept, ...progress } = job.progress as Readonly<Record<string, store.Json>>;
    if (!isRecord(kept) || job.cardId === null) return { ...job, progress, builds: undefined };
    const { repoId, ...builds } = kept as unknown as Kept;
    const key = `${job.cardId} ${repoId}`;
    let may = seen.get(key);
    if (may === undefined)
      seen.set(key, (may = seesCommits(graph, viewer, job.cardId as CardId, repoId, now)));
    return { ...job, progress, builds: may ? builds : undefined };
  };
}
