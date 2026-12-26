// The live events that the Durable Object pushes to open tabs over the Hibernatable WebSocket.
// Events carry ids only: a tab reads the details through `/op`, `/api/state` or the Ask API, which check access.
// `job.updated` also carries the job kind and its progress line, so a tab can draw the badge of a card it shows.
import type { AskId, CardHealth, CardIssue, ChangeId, MemberId, PlaceLive } from "@kitshn/core";
import { jobExecution, type Execution, type ExecutionOrigin } from "@kitshn/core";
import type { Job } from "../db/store.ts";
import type { JobKind, JobState } from "../db/schema.ts";

export type LiveEvent =
  | {
      readonly type: "place.connection";
      readonly placeId: string;
      readonly connection: import("@kitshn/core").MachineConnection;
    }
  /** `changeId: null` for a change outside History: a Pause or a Wire that expired. */
  | { readonly type: "graph.changed"; readonly changeId: ChangeId | null }
  /** A `ui_layout` scope changed. It never changes access. */
  | { readonly type: "layout.changed"; readonly scope: string }
  | { readonly type: "recipe.changed" }
  /** Another release of the Worker runs, so the tab compares its UI with `/ui.json` (`tellTabs`). */
  | { readonly type: "release.changed" }
  | { readonly type: "ask.created"; readonly askId: AskId }
  | { readonly type: "ask.used"; readonly askId: AskId }
  | { readonly type: "ask.answered"; readonly askId: AskId; readonly state: "approved" | "denied" }
  | {
      readonly type: "job.updated";
      readonly jobId: string;
      readonly state: JobState;
      /** null: the job runs on no card. */
      readonly cardId: string | null;
      readonly kind: JobKind;
      /** The progress line of the job; null when the op reports none. A failure reason stays in `GET /api/jobs`. */
      readonly progress: string | null;
    }
  /** The health of a Compose card changed (stats.ts); null when it is healthy again. */
  | { readonly type: "card.health"; readonly cardId: string; readonly health: CardHealth | null }
  /** The active issues of a card changed (`card-issue`, stats.ts); an empty list when it has none left. */
  | { readonly type: "card.issue"; readonly cardId: string; readonly issues: readonly CardIssue[] }
  /** The `cardAlerts` of a card may have changed (a key crossed a stage of its expiry, an Action failed or recovered). */
  | { readonly type: "card.alerts"; readonly cardId: string }
  /** A daemon reported its status, or its machine went offline (null). Only to the tabs that see the place card. */
  | { readonly type: "place.status"; readonly placeId: string; readonly status: PlaceLive | null };

/**
 * An event and the leaves whose tabs get it. Ask events go only to the caller and the approvers. `{ card }`: the
 * tabs whose viewer sees that card (`seesCard`); with `key`, only those whose viewer may also name that key of the card
 * (`seesKey`), so an event about a key tells no one else that the key exists.
 */
export interface Broadcast {
  readonly event: LiveEvent;
  readonly to: "all" | readonly MemberId[] | { readonly card: string; readonly key?: string };
}

/**
 * M3: who gets the `job.updated` events of a Job: the tabs that see its card, or the caller alone for a Job on no card,
 * so a Job never names a card, its kind or its progress to a tab that cannot see the card.
 */
export const jobAudience = (job: {
  readonly cardId: string | null;
  readonly caller: string;
}): Broadcast["to"] => (job.cardId === null ? [job.caller as MemberId] : { card: job.cardId });

export type ExecutionCause = Pick<Execution, "parentExecutionId" | "commandId">;

/** Freeze the originating attempt before a retry can change the delivery's current owner. */
export function deliveryCause(sql: SqlStorage, deliveryId: string): ExecutionCause {
  const [row] = sql
    .exec<{ command_id: string | null; attempt: number }>(
      "SELECT command_id, attempt FROM deliveries WHERE id = ?",
      deliveryId,
    )
    .toArray();
  return {
    commandId: row?.command_id ?? null,
    parentExecutionId: row ? deliveryExecutionId(deliveryId, row.attempt) : null,
  };
}

/**
 * What a Job says of a run that never started. Whoever sees the card reads its Jobs, and the reason can name a machine or
 * a vault, so it stays with the delivery.
 */
const NOT_STARTED = "it did not start.";
export const notStarted = (shown = "The Events of the card say why.") => `${NOT_STARTED} ${shown}`;
/** Why the program of this Job never started, or null. The Job of a run says it at the end of its summary. */
export const neverStarted = ({ summary, exitCode, signal }: Job): string | null => {
  const at = exitCode == null && signal == null ? (summary?.lastIndexOf(`: ${NOT_STARTED}`) ?? -1) : -1;
  return at < 0 ? null : summary!.slice(at + 2 + NOT_STARTED.length + 1);
};

/** The id of one attempt. It is also the id of the Job of that attempt, so it keeps to the characters of an id. */
export const deliveryExecutionId = (deliveryId: string, attempt: number) => `${deliveryId}_${attempt}`;

/**
 * The attempt of a delivery that a Job is the run of, or null for any other Job. kitshn makes every id: a delivery and
 * any other Job have a UUID or a number, so only the id of an attempt has this form.
 */
export function runOfJob(jobId: string): { readonly deliveryId: string; readonly attempt: number } | null {
  const [, deliveryId, attempt] = /^([0-9a-f-]{36})_([1-9]\d*)$/.exec(jobId) ?? [];
  return deliveryId === undefined ? null : { deliveryId, attempt: Number(attempt) };
}

export function jobCause(job: Job): ExecutionCause {
  return { commandId: jobExecution(job).commandId, parentExecutionId: job.id };
}

export function executionContext(
  sql: SqlStorage,
  caller: {
    readonly cause?: { readonly deliveryId: string } & Partial<ExecutionCause>;
    readonly commandId?: string;
  },
  origin?: ExecutionOrigin,
) {
  const cause = caller.cause;
  const parent =
    cause === undefined ? null : cause.parentExecutionId ? cause : deliveryCause(sql, cause.deliveryId);
  return {
    origin: origin ?? (cause ? "event" : "request"),
    commandId: caller.commandId ?? parent?.commandId ?? null,
    parentExecutionId: parent?.parentExecutionId ?? null,
  };
}
