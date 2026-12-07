// The deploy state of an app card for the map (#384): the release that runs (`card.body.deploy`), the drift of its
// config (`card.body.configDrift`), and the deploy, rollback and restart Jobs that the Deployments section lists. The
// Worker writes both bodies (packages/edge/src/v3/kernel/drift.ts); the map only reads them.
import {
  DEPLOY_JOB_KINDS,
  DEPLOY_STRATEGIES,
  type Card,
  type CardConfigDrift,
  type CardDeployState,
  type JobKind,
  type JobView,
} from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";

const isDeployKind = (kind: JobKind) => (DEPLOY_JOB_KINDS as readonly string[]).includes(kind);
/** A deploy, rollback or restart Job: the Deployments section lists it, not the Jobs list. */
export const isDeployJob = (job: Pick<JobView, "kind">) => isDeployKind(job.kind);
const strings = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** The deploy, rollback and restart Jobs, which the Deployments section shows instead of the Jobs list. */
export const deployJobs = (jobs: readonly JobView[]) => jobs.filter((job) => isDeployKind(job.kind));

/** `card.body.deploy`, or null for a card that no deploy from #384 on reached. */
export function deployStateOf(card: Card): CardDeployState | null {
  const value = isRecord(card.body) ? card.body["deploy"] : undefined;
  if (!isRecord(value)) return null;
  const { activeRelease, retainedReleases, strategy, commit, at } = value;
  if (typeof activeRelease !== "string" || !strings(retainedReleases) || typeof at !== "number") return null;
  if (!(DEPLOY_STRATEGIES as readonly unknown[]).includes(strategy)) return null;
  return {
    activeRelease,
    retainedReleases,
    strategy: strategy as CardDeployState["strategy"],
    commit: typeof commit === "string" ? commit : null,
    at,
  };
}

/** `card.body.configDrift`: a store that the app reads changed after its last deploy. */
export function configDriftOf(card: Card): CardConfigDrift | null {
  const value = isRecord(card.body) ? card.body["configDrift"] : undefined;
  if (!isRecord(value) || typeof value["since"] !== "number" || !strings(value["stores"])) return null;
  return { since: value["since"], stores: value["stores"] as CardConfigDrift["stores"] };
}

/** One sentence for the drift of a card, naming its stores. */
export function driftText(drift: CardConfigDrift): string {
  const stores = drift.stores.length === 0 ? "its env bindings" : drift.stores.join(", ");
  return `Store values changed since the last deploy (${stores}). The app still runs with the old ones.`;
}

/**
 * Where a release stands on its machine: `active` runs now, `retained` can be rolled back to, `pruned` is gone. A Job
 * with no release (a restart, or a deploy from before #384) has none.
 */
export type ReleaseStanding = "active" | "retained" | "pruned" | "none";

export function standingOf(job: JobView, state: CardDeployState | null): ReleaseStanding {
  const tag = job.deploy?.releaseTag;
  if (tag === undefined || job.state !== "succeeded" || job.kind === "restart") return "none";
  if (state === null) return "none";
  if (tag === state.activeRelease) return "active";
  return state.retainedReleases.includes(tag) ? "retained" : "pruned";
}

/**
 * The rows of the Deployments section: newest first, and only the newest Job of a release shows it as active, so a
 * redeploy of the active release does not mark two rows.
 */
export function deploymentRows(
  jobs: readonly JobView[],
  state: CardDeployState | null,
): { readonly job: JobView; readonly standing: ReleaseStanding }[] {
  const seen = new Set<string>();
  return deployJobs(jobs).map((job) => {
    const standing = standingOf(job, state);
    const tag = job.deploy?.releaseTag;
    if (tag === undefined || standing === "none" || standing === "pruned") return { job, standing };
    if (seen.has(tag)) return { job, standing: "none" as const };
    seen.add(tag);
    return { job, standing };
  });
}

/** The short form of a commit, as Git prints it. */
export const shortCommit = (commit: string) => commit.slice(0, 7);

/** The tooltip of a release: its full commit, image digest, strategy and slot. */
export function releaseDetail(job: JobView): string {
  const meta = job.deploy;
  if (meta === undefined || meta === null) return "No release record.";
  return [
    `Release ${meta.releaseTag}`,
    `commit ${meta.commit ?? "unknown"}`,
    `image ${meta.imageDigest ?? "unknown"}`,
    `${meta.strategy}${meta.slot === null ? "" : ` · slot ${meta.slot}`}`,
  ].join(" · ");
}
