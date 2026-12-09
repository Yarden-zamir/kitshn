// Card Actions beyond their manual runs: who may define them (`checkActions`, for `actions.configure` and Compose
// deploys) and their schedules. Each Action with a `schedule` in the body of a card on a machine has one row in
// `action_schedules`, which `syncSchedules` rebuilds from the card bodies after every graph change. The alarm starts the
// due rows as detached Jobs of the Member who defined the Actions (`grantedBy`), after it checks that Member's Wires
// again, so a revoked Wire stops the schedule.
import {
  EVERYONE_MEMBER_ID,
  PLACE_KIND,
  cardTarget,
  evaluateRule,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { actionProblems, type RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { getJob } from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { nextCronTime } from "../shared/active-site.ts";
import { COMPOSE_APP_KIND, SECRET_STORE, VALUE_STORE } from "../shared/kinds.ts";
import type { Broadcast } from "./events.ts";
import { actionsOf, startScheduledAction, type ExecRuntime } from "./exec.ts";
import { loadGraph } from "./graph.ts";
import { previewParent } from "./zones.ts";

export type Actions = Readonly<Record<string, RecipeAction>>;

/** The op whose `control` on the card a scheduled run checks: the Member who defined the Actions still could. */
export const CONFIGURE_OP = "actions.configure";
/** The most due runs that one alarm starts; the rest start at the next wake. */
export const SCHEDULE_BATCH = 20;
/** How long the alarm waits for a daemon to ack a detached scheduled Job start, so one silent daemon never stalls the alarm. */
export const SCHEDULE_START_TIMEOUT_MS = 15_000;

export type ScheduleOutcome =
  "started" | "failed" | "skipped:paused" | "skipped:unauthorized" | "skipped:offline" | "skipped:running";

/** One row of `action_schedules`, as `actions.schedules` answers it. */
export interface ScheduleView {
  readonly actionName: string;
  readonly schedule: string;
  readonly nextRunAt: number;
  readonly lastRunAt: number | null;
  readonly lastJobId: string | null;
  readonly lastOutcome: string | null;
}

/** A card as the graph or a store row holds it. */
type CardRef = {
  readonly id: string;
  readonly kind: string;
  readonly placeId: string | null;
  readonly body?: unknown;
};

/** The machine that runs a card: the card itself for a machine, else its place; null for a card on no machine. */
export const placeOf = (card: CardRef): CardId | null =>
  (card.kind === PLACE_KIND ? card.id : card.placeId) as CardId | null;

/**
 * What defining these Actions needs from a Member besides `control` on the card. A1: a host Action runs a command on
 * the machine, so it needs what `exec.run` needs there: `exec.run` or full control; a Wire for deploys only, such as
 * `deploy.compose_start`, is not enough. A Compose Action runs inside the project's containers, which the card's
 * controller controls already. A2: each store that an Action injects needs `use`, as `exec.run --secrets` does.
 */
export function actionGrants(graph: Graph, placeId: CardId, actions: Actions): Requirement[] {
  const all = Object.values(actions);
  const stores = [...new Set(all.flatMap((action) => action.secrets ?? []))];
  return [
    ...(all.some((action) => action.service === undefined)
      ? [{ ...cardTarget(placeId), level: "control" as const, op: "exec.run" }]
      : []),
    ...stores.map((storeId) => {
      const kind = graph.cards.get(storeId as CardId)?.kind;
      if (kind !== SECRET_STORE && kind !== VALUE_STORE)
        throw new PluginError(
          "invalid",
          `An Action injects ${storeId}, which is no secret-store or value-store card.`,
        );
      return { ...cardTarget(storeId as CardId), level: "use" as const, op: "stores.inject" };
    }),
  ];
}

/**
 * Checks Actions before a write to `card`: each Action keeps the rules of `actionProblems`, and the caller holds
 * `actionGrants` outright, with no Ask. Known limit: a passkey Wire does not count here, as a deploy comes from the CLI
 * or a workflow; revisit if a host Action needs a passkey owner.
 */
export function checkActions(
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean; readonly preview?: boolean },
  card: CardRef,
  actions: Actions,
  now: number,
): void {
  const entries = Object.entries(actions);
  if (entries.length === 0) return;
  if (caller.memberId === EVERYONE_MEMBER_ID)
    throw new PluginError("refused", "Only a signed-in Member defines Actions.");
  // Scheduled runs execute with `preview: false` and can inject production stores, so pull-request callers and
  // pull-request preview cards may never schedule Actions.
  if (
    entries.some(([, action]) => action.schedule !== undefined) &&
    (caller.preview === true || previewParent(card.body) !== null)
  )
    throw new PluginError("refused", "A pull request preview cannot schedule Actions.");
  const placeId = placeOf(card);
  if (placeId === null)
    throw new PluginError("invalid", `Card ${card.id} runs on no machine, so it has no Actions.`);
  for (const [name, action] of entries) {
    const [problem] = actionProblems(action, card.kind === COMPOSE_APP_KIND);
    if (problem !== undefined) throw new PluginError("invalid", `Action ${name}: ${problem.message}`);
  }
  for (const requirement of actionGrants(graph, placeId, actions)) {
    const request = { caller: caller.memberId, passkey: caller.passkey, requirements: [requirement] };
    if (evaluateRule(graph, request, now).verdict === "run") continue;
    const host = entries.filter(([, action]) => action.service === undefined).map(([name]) => name);
    throw new PluginError(
      "refused",
      requirement.op === "exec.run"
        ? `The Actions ${host.join(", ")} run on the host, so they need exec.run on the machine ${placeId}. Give them a service, or deploy as a member who may run commands on the machine.`
        : `An Action injects the store ${requirement.targetId}, so it needs use on that store.`,
    );
  }
}

/** The Actions with `grantedBy` set to the Member who defines them; any value that the caller sent is dropped. */
export const stampActions = (actions: Actions, memberId: MemberId): Actions =>
  Object.fromEntries(
    Object.entries(actions).map(([name, action]) => [name, { ...action, grantedBy: memberId }]),
  );

const keyOf = (cardId: string, actionName: string) => JSON.stringify([cardId, actionName]);

/** The scheduled Actions of the graph: each Action with a `schedule` on a card that runs on a machine. */
function wantedSchedules(
  graph: Graph,
): Map<string, { cardId: CardId; actionName: string; schedule: string }> {
  const wanted = new Map<string, { cardId: CardId; actionName: string; schedule: string }>();
  for (const card of graph.cards.values()) {
    if (placeOf(card) === null || previewParent(card.body) !== null) continue;
    for (const [actionName, action] of Object.entries(actionsOf(card.body)))
      if (action.schedule !== undefined)
        wanted.set(keyOf(card.id, actionName), { cardId: card.id, actionName, schedule: action.schedule });
  }
  return wanted;
}

/**
 * Brings `action_schedules` to the card bodies: a new scheduled Action gets its next time after `now`, a changed
 * schedule gets a new one, and the row of an Action that went (or of a card that left its machine) goes. Unchanged rows
 * keep their cursor. Returns whether a row changed.
 */
export function syncSchedules(sql: SqlStorage, graph: Graph, now: number): boolean {
  const wanted = wantedSchedules(graph);
  let changed = false;
  const rows = sql
    .exec<{ card_id: string; action_name: string; schedule: string }>(
      "SELECT card_id, action_name, schedule FROM action_schedules",
    )
    .toArray();
  for (const row of rows) {
    const key = keyOf(row.card_id, row.action_name);
    const want = wanted.get(key);
    wanted.delete(key);
    if (want !== undefined && want.schedule === row.schedule) continue;
    changed = true;
    const next = want === undefined ? null : nextCronTime(want.schedule, now);
    if (want === undefined || next === null)
      sql.exec(
        "DELETE FROM action_schedules WHERE card_id = ? AND action_name = ?",
        row.card_id,
        row.action_name,
      );
    else
      sql.exec(
        "UPDATE action_schedules SET schedule = ?, next_run_at = ? WHERE card_id = ? AND action_name = ?",
        want.schedule,
        next,
        row.card_id,
        row.action_name,
      );
  }
  for (const want of wanted.values()) {
    const next = nextCronTime(want.schedule, now);
    if (next === null) continue;
    changed = true;
    sql.exec(
      "INSERT INTO action_schedules (card_id, action_name, schedule, next_run_at) VALUES (?, ?, ?, ?)",
      want.cardId,
      want.actionName,
      want.schedule,
      next,
    );
  }
  return changed;
}

/** The earliest next run of any scheduled Action, for the alarm; null without one. */
export function nextScheduleAt(sql: SqlStorage): number | null {
  const [row] = sql
    .exec<{ next: number | null }>("SELECT MIN(next_run_at) AS next FROM action_schedules")
    .toArray();
  return row?.next ?? null;
}

/** The schedule rows of one card, by Action name. */
export function scheduleViews(sql: SqlStorage, cardId: CardId): ScheduleView[] {
  return sql
    .exec<{
      action_name: string;
      schedule: string;
      next_run_at: number;
      last_run_at: number | null;
      last_job_id: string | null;
      last_outcome: string | null;
    }>("SELECT * FROM action_schedules WHERE card_id = ? ORDER BY action_name", cardId)
    .toArray()
    .map((row) => ({
      actionName: row.action_name,
      schedule: row.schedule,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastJobId: row.last_job_id,
      lastOutcome: row.last_outcome,
    }));
}

/** What the alarm step needs from the Durable Object. */
export interface ScheduleDeps {
  readonly sql: SqlStorage;
  /** Checked per run so a Pause or Lockdown toggled mid-batch stops remaining runs immediately. */
  readonly isPaused: () => boolean;
  /** Undefined when this kitshn takes no machines. */
  readonly runtime: ExecRuntime | undefined;
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Override for tests; defaults to `SCHEDULE_START_TIMEOUT_MS`. */
  readonly startTimeoutMs?: number;
}

/**
 * The alarm step: starts each due scheduled Action, at most `SCHEDULE_BATCH`. Each due row moves to its next time
 * first, so a Pause, an offline machine or a failure waits for the next tick: no retry loop and no burst of missed
 * runs. Due runs dispatch concurrently with a bounded start timeout so one silent daemon never stalls the alarm.
 */
export async function runDueSchedules(deps: ScheduleDeps, now: number): Promise<void> {
  const { sql } = deps;
  syncSchedules(sql, loadGraph(sql), now);
  const due = sql
    .exec<{ card_id: string; action_name: string; schedule: string; last_job_id: string | null }>(
      "SELECT card_id, action_name, schedule, last_job_id FROM action_schedules WHERE next_run_at <= ? ORDER BY next_run_at LIMIT ?",
      now,
      SCHEDULE_BATCH,
    )
    .toArray();
  const ready: { readonly cardId: CardId; readonly actionName: string; readonly lastJobId: string | null }[] =
    [];
  for (const row of due) {
    const where = [row.card_id, row.action_name] as const;
    // `syncSchedules` keeps only schedules that run, so a null here means the row is stale; it goes.
    const next = nextCronTime(row.schedule, now);
    if (next === null) {
      sql.exec("DELETE FROM action_schedules WHERE card_id = ? AND action_name = ?", ...where);
      continue;
    }
    sql.exec(
      "UPDATE action_schedules SET next_run_at = ? WHERE card_id = ? AND action_name = ?",
      next,
      ...where,
    );
    ready.push({
      cardId: row.card_id as CardId,
      actionName: row.action_name,
      lastJobId: row.last_job_id,
    });
  }
  await Promise.allSettled(
    ready.map(async ({ cardId, actionName, lastJobId }) => {
      const where = [cardId, actionName] as const;
      const run = await runOne(deps, cardId, actionName, lastJobId, now);
      if (run === null) {
        sql.exec("DELETE FROM action_schedules WHERE card_id = ? AND action_name = ?", ...where);
        return;
      }
      if (run.outcome === "started" || run.outcome === "failed")
        sql.exec(
          "UPDATE action_schedules SET last_run_at = ?, last_job_id = COALESCE(?, last_job_id), last_outcome = ? WHERE card_id = ? AND action_name = ?",
          now,
          run.jobId ?? null,
          run.outcome,
          ...where,
        );
      else
        sql.exec(
          "UPDATE action_schedules SET last_outcome = ? WHERE card_id = ? AND action_name = ?",
          run.outcome,
          ...where,
        );
    }),
  );
}

/**
 * One due run. Null: the card, its machine or the schedule of the Action went, so the row is stale. The Member who
 * defined the Actions must still hold `control` on the card and `actionGrants` outright: no passkey (no session proves
 * one at fire time), and an Ask counts as no.
 */
async function runOne(
  deps: ScheduleDeps,
  cardId: CardId,
  actionName: string,
  lastJobId: string | null,
  now: number,
): Promise<{ readonly outcome: ScheduleOutcome; readonly jobId?: string } | null> {
  if (deps.isPaused()) return { outcome: "skipped:paused" };
  const graph = loadGraph(deps.sql);
  const card = graph.cards.get(cardId);
  if (card === undefined || previewParent(card.body) !== null) return null;
  const action = actionsOf(card.body)[actionName];
  const placeId = placeOf(card);
  if (action?.schedule === undefined || placeId === null) return null;
  // Overlap guard: skip this tick while the previous scheduled Job is still active.
  if (lastJobId !== null) {
    const previous = getJob(deps.sql, lastJobId);
    if (previous !== null && (previous.state === "queued" || previous.state === "running"))
      return { outcome: "skipped:running" };
  }
  const grantedBy = action.grantedBy as MemberId | undefined;
  let requirements: Requirement[];
  try {
    requirements = [
      { ...cardTarget(card.id), level: "control", op: CONFIGURE_OP },
      ...actionGrants(graph, placeId, { [actionName]: action }),
    ];
  } catch {
    // A store that went, or that is no store any more.
    return { outcome: "skipped:unauthorized" };
  }
  if (
    grantedBy === undefined ||
    grantedBy === EVERYONE_MEMBER_ID ||
    graph.members.get(grantedBy)?.kind !== "leaf" ||
    evaluateRule(graph, { caller: grantedBy, passkey: false, requirements }, now).verdict !== "run"
  )
    return { outcome: "skipped:unauthorized" };
  if (deps.runtime === undefined || !deps.runtime.connected(placeId)) return { outcome: "skipped:offline" };
  try {
    const jobId = await startScheduledAction({
      sql: deps.sql,
      card,
      name: actionName,
      action,
      grantedBy,
      requirements,
      now,
      runtime: deps.runtime,
      publish: deps.publish,
      startTimeoutMs: deps.startTimeoutMs ?? SCHEDULE_START_TIMEOUT_MS,
    });
    return { outcome: "started", jobId };
  } catch (error) {
    // The Job row (when there is one) ended as failed, which pushes like any failed Job.
    console.warn(`v3 scheduled Action ${actionName} of ${cardId} did not start`, error);
    return { outcome: "failed" };
  }
}
