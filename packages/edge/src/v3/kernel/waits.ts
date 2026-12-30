// What a machine or an app waits for, as the map of one viewer says it. Everything here is known already: the socket of
// the machine, its Jobs, the waiting deliveries and the change of time of an app. Nothing is stored for it.
import {
  cardTarget,
  jobExecution,
  type CardId,
  type Graph,
  type MemberId,
  type OpenWork,
  type UpdateWait,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import type { WaitingUpdate } from "../../../../daemon/src/v3/protocol.ts";
import { BEAM_OP, COPY_COMMAND } from "../../../../kitshn/src/beam.ts";
import * as store from "../db/store.ts";
import { cardTitle, nameOf } from "./graph.ts";
import { shownGraph } from "./shown-members.ts";
import { SERVICE_PUBLISH_OP } from "./workload-placement.ts";

/** What a machine says of its update, before `updateWait` leaves out what a viewer may not see. */
export interface MachineUpdate extends Pick<UpdateWait, "why" | "since" | "count" | "takesRuns"> {
  readonly open: WaitingUpdate["open"];
}

export function openWork({ kind, summary }: Pick<store.Job, "kind" | "summary">, follows: boolean): OpenWork {
  if (follows) return "logs";
  switch (kind) {
    case "exec.ssh":
      return "terminal";
    case "exec.run":
      return summary === COPY_COMMAND ? "transfer" : "command";
    case "action":
      return "action";
    case "session":
      if (summary === BEAM_OP) return "transfer";
      if (summary === SERVICE_PUBLISH_OP) return "deploy";
      return summary?.includes(".logs") ? "logs" : "connection";
    case "exec.forward":
    case "ports.connect":
      return "connection";
    default:
      return "deploy";
  }
}

/** Nothing stops a deploy: its app could stay half replaced. A `service.publish` ends with its client. */
export const goesOn = (job: Pick<store.Job, "kind"> | null) => job?.kind === "deploy";

/** An event started it, so it ends by the `timeout` of its subscription. */
const isRun = (job: store.Job | null) => job !== null && jobExecution(job).origin === "event";

/**
 * Whether all that is open on this machine ends by itself: runs of events and deploys. Then its update comes for sure once
 * nothing new starts (`machines/update-turn`). A run of a recipe function has no Job, so it only counts.
 */
export function endsByItself(
  sql: SqlStorage,
  placeId: CardId,
  { count, open }: Pick<MachineUpdate, "count" | "open">,
): boolean {
  const jobs = openJobs(sql, placeId, open).map(({ job }) => job);
  if (!jobs.every((job) => isRun(job) || goesOn(job))) return false;
  const unnamed = count - open.length;
  if (unnamed <= 0) return true;
  const { runs } = sql
    .exec<{ runs: number }>(
      `SELECT count(*) AS runs FROM deliveries INDEXED BY deliveries_lease
        WHERE state = 'leased' AND target = 'machine' AND place_id = ?`,
      placeId,
    )
    .one();
  return unnamed <= runs - jobs.filter(isRun).length;
}

/** The Jobs of `placeId` that its machine calls open. It can name no Job of another machine. */
export const openJobs = (sql: SqlStorage, placeId: CardId, open: MachineUpdate["open"]) =>
  open.map(({ jobId, follows }) => {
    const job = store.getJob(sql, jobId);
    return { jobId, follows: follows === true, job: job?.placeId === placeId ? job : null };
  });

/** Whether a viewer may see the work of a Job: it is their own, or `jobs.list` shows it to them. */
export const seesJob = (graph: Graph, viewer: MemberId, job: store.Job, now: number) =>
  job.caller === viewer ||
  (job.cardId !== null &&
    evaluateRule(
      graph,
      {
        caller: viewer,
        passkey: false,
        requirements: [{ ...cardTarget(job.cardId as CardId), level: "view", op: "jobs.list" }],
      },
      now,
    ).verdict === "run");

/** The wait as a viewer who sees the machine may know it: a name shows only with the work that it belongs to. */
export const updateWait = (
  { why, since, count, takesRuns }: MachineUpdate,
  jobs: ReturnType<typeof openJobs>,
  graph: Graph,
  viewer: MemberId,
  now: number,
): UpdateWait => ({
  why,
  since,
  count,
  ...(takesRuns === undefined ? {} : { takesRuns }),
  open: jobs.map(({ jobId, follows, job }) => {
    const seen = job !== null && seesJob(graph, viewer, job, now);
    const app = seen ? graph.cards.get(job.cardId as CardId) : undefined;
    return {
      jobId,
      ...(seen
        ? { what: openWork(job, follows), who: nameOf(shownGraph(graph, viewer, now), job.caller) }
        : { what: null, who: null }),
      ...(seen && isRun(job) && { run: true as const }),
      ...(goesOn(job) && { stays: app ? cardTitle(app) : null }),
    };
  }),
});
