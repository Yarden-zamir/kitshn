// What a machine or an app waits for, as the map of one viewer says it. Everything here is known already: the socket of
// the machine, its Jobs, the waiting deliveries and the change of time of an app. Nothing is stored for it.
import {
  cardTarget,
  evaluateRule,
  type CardId,
  type Graph,
  type MemberId,
  type OpenWork,
  type UpdateWait,
} from "@kitshn/core";
import type { WaitingUpdate } from "../../../../daemon/src/v3/protocol.ts";
import { BEAM_OP, COPY_COMMAND } from "../../../../kitshn/src/beam.ts";
import * as store from "../db/store.ts";
import { nameOf } from "./graph.ts";
import { SERVICE_PUBLISH_OP } from "./workload-placement.ts";

/** What a machine says of its update, before `updateWait` leaves out what a viewer may not see. */
export interface MachineUpdate extends Pick<UpdateWait, "why" | "since" | "count"> {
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
  { why, since, count }: MachineUpdate,
  jobs: ReturnType<typeof openJobs>,
  graph: Graph,
  viewer: MemberId,
  now: number,
): UpdateWait => ({
  why,
  since,
  count,
  open: jobs.map(({ jobId, follows, job }) =>
    job === null || !seesJob(graph, viewer, job, now)
      ? { jobId, what: null, who: null }
      : { jobId, what: openWork(job, follows), who: nameOf(graph, job.caller) },
  ),
});
