// The Activity view: what happened, what caused it, and how each entry can be recovered. The entries are the History
// feed (`GET /api/history`); this module adds the cause and the recovery class of each one, in words for people.
import { DEPLOY_JOB_KINDS, type Graph, type JobKind } from "@kitshn/core/client";
import {
  FAILED_JOB_STATES,
  type HistoryCategory,
  type HistoryItem,
  type HistoryQuery,
} from "@kitshn/core/history";
import { memberName } from "../rooms/face.ts";
import type { TagTone } from "../primitives/Tag.tsx";

/** The lanes of the view. `recovery`: failed and lost Jobs, refused Asks: what someone should look at. */
export const ACTIVITY_LANES = ["recovery", "all", "deploys", "access", "map"] as const;
export type ActivityLane = (typeof ACTIVITY_LANES)[number];

export const LANE_LABEL: Readonly<Record<ActivityLane, string>> = {
  recovery: "Needs attention",
  all: "Everything",
  deploys: "Deploys",
  access: "Access",
  map: "Map & cards",
};

const LANE_CATEGORY: Readonly<Record<ActivityLane, HistoryCategory>> = {
  recovery: "failures",
  all: "all",
  deploys: "deploys",
  access: "access",
  map: "map",
};

export const ACTIVITY_PAGE = 50;

/** The History query of a lane, on one card or on all of them. */
export const laneQuery = (lane: ActivityLane, cardId: string | null): HistoryQuery => ({
  limit: ACTIVITY_PAGE,
  category: LANE_CATEGORY[lane],
  cardId,
});

/**
 * How an entry can be recovered (pillar "Tell the truth about state"). `reversible`: Undo restores the earlier rows.
 * `compensatable`: a new op reverses the effect, such as a rollback to the release before. `irreversible`: a command
 * ran on a machine, or data went away; kitshn cannot take it back. `none`: nothing changed (a refused Ask).
 */
type RecoveryClass = "reversible" | "compensatable" | "irreversible" | "undone" | "none";

export interface Recovery {
  readonly kind: RecoveryClass;
  readonly label: string;
  readonly tone: TagTone;
  /** One sentence on what the viewer can do about it. */
  readonly text: string;
}

const DEPLOYS: ReadonlySet<JobKind> = new Set(DEPLOY_JOB_KINDS);

export function recoveryOf(item: HistoryItem): Recovery {
  if (item.kind === "change") {
    if (item.undoneBy !== null)
      return { kind: "undone", label: "Undone", tone: "stone", text: "A later change undid it." };
    if (item.op === "release.deploy")
      return {
        kind: "compensatable",
        label: "Redeploy",
        tone: "info",
        text: "Check the revision in Releases. Finish any pending steps before you deploy earlier files. Undo cannot restore a retired workload.",
      };
    if (item.undoable)
      return {
        kind: "reversible",
        label: "Reversible",
        tone: "green",
        text: "Undo restores the rows as they were before it.",
      };
    return {
      kind: "irreversible",
      label: "Not undoable",
      tone: "stone",
      text: "A later change touched the same rows. Change them again to recover.",
    };
  }
  if (item.kind === "ask") {
    if (item.state === "pending")
      return {
        kind: "none",
        label: "Waiting",
        tone: "warning",
        text: `Nothing runs until ${item.approverName} answers.`,
      };
    if (item.state === "approved")
      return {
        kind: "none",
        label: "Approved",
        tone: "green",
        text: "The approver granted permission. Check Activity for the outcome.",
      };
    return {
      kind: "none",
      label: item.canceled ? "Withdrawn" : item.state === "expired" ? "Expired" : "Denied",
      tone: "stone",
      text: "Nothing ran. Ask again from the card if it is still needed.",
    };
  }
  const job = item.job;
  const failed = FAILED_JOB_STATES.has(job.state);
  if (DEPLOYS.has(job.kind)) {
    if (failed)
      return {
        kind: "compensatable",
        label: job.state === "lost" ? "Outcome unknown" : "Check release",
        tone: job.state === "lost" ? "warning" : "coral",
        text: "Check which version serves traffic before you retry. Releases shows the last report and any rollback options.",
      };
    return {
      kind: "compensatable",
      label: "Roll back",
      tone: "info",
      text: "Roll back to a release that the machine keeps, from Releases.",
    };
  }
  if (job.kind === "teardown")
    return {
      kind: "irreversible",
      label: "Irreversible",
      tone: "coral",
      text: "The app and its data on the edge are gone. Deploy it again to bring it back.",
    };
  if (job.kind === "backup")
    return failed
      ? {
          kind: "irreversible",
          label: "Run again",
          tone: "coral",
          text: "No new restore point exists. Run the backup again from the card.",
        }
      : { kind: "none", label: "Restore point", tone: "green", text: "Restore this point from Backups." };
  if (job.kind === "restore")
    return {
      kind: "compensatable",
      label: "Restore again",
      tone: "info",
      text: "The daemon kept the state before the restore as a run. Restore that run to go back.",
    };
  if (job.state === "lost")
    return {
      kind: "irreversible",
      label: "Outcome unknown",
      tone: "warning",
      text: "The machine lost the job, so kitshn cannot say what it did. Read its output and check by hand.",
    };
  return {
    kind: "irreversible",
    label: "Irreversible",
    tone: failed ? "coral" : "stone",
    text: failed
      ? "kitshn cannot undo a command. Read its output, then run it again from its card."
      : "kitshn cannot undo a command. Its effects stay.",
  };
}

/** Who or what started an entry, as one short phrase. */
export function causeOf(item: HistoryItem, graph: Graph): string {
  if (item.kind === "job") return `${memberName(graph, item.job.caller, item.job.callerName)} started it`;
  const actor = memberName(graph, item.actorId, item.actorName);
  if (item.kind === "change")
    return item.linkedAsk === null
      ? `${actor} changed the map`
      : `${actor} approved ${memberName(graph, item.linkedAsk.callerId, item.linkedAsk.callerName)}'s Ask${item.linkedAsk.intent === null ? "" : `: “${item.linkedAsk.intent}”`}`;
  return `${actor} asked ${memberName(graph, item.approverId, item.approverName)}${item.intent === null ? "" : `: “${item.intent}”`}`;
}
