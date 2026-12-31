// Card Actions beyond their manual runs: who may define them (`checkActions`, for `actions.configure` and Compose
// deploys), their schedules and their triggers. Each Action with a `schedule` or a `trigger` in the `actions` capability
// of a card on a machine has one row in `action_schedules`, which `syncSchedules` rebuilds from the cards after every
// graph change; the daily backup has one row too (`BACKUP_SCHEDULE`, K-1817). The alarm starts the due rows, and the
// connection of a machine its `login` and `wake` rows, as detached Jobs of the Member who defined the Actions
// (`grantedBy`), after it checks that Member's Wires again, so a revoked Wire stops them. An `http` Action fits any
// card and runs in the Worker itself (http-action.ts). Each row also keeps the health of its Action (`recordHealth`):
// its last pass or failure, and the failures in a row that make it `failing`.
import { buttonNeed, isOfApp } from "./app-rights.ts";
import { usesPreview, type Asking } from "./preview-access.ts";
import {
  CAPABILITY_CONFIG_MAX_CHARS,
  EVERYONE_MEMBER_ID,
  canonicalJson,
  isRecord,
  hidesKey,
  cardTarget,
  secretReadOp,
  valueReadOp,
  previewOf,
  workloadDriver,
  type Card,
  withoutStamps,
  type CardId,
  type Graph,
  type JobId,
  type MemberId,
  type Requirement,
  PLACE_EDGE_ID,
  machinePlace,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import {
  actionProblems,
  isCommandAction,
  isHttpAction,
  type ActionKind,
  type ActionTrigger,
  type RecipeAction,
} from "../../../../kitshn/src/v3/recipe.ts";
import { Option, Schema } from "effect";
import { getCard, getJob, type JobCause } from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { nextCronTime } from "@kitshn/core/active-site";
import { readAllNeed } from "../plugins/stores.ts";
import type { Broadcast } from "./events.ts";
import {
  activeServiceAction,
  actionsOf,
  requestJobStop,
  clearJobStop,
  sendJobStop,
  stopGotLost,
  observedExit,
  UnconfirmedJobRequest,
  START_SETTLED_MS,
  definitionOf,
  endUnknown,
  isUnanswered,
  jobEvent,
  startHttpAction,
  startScheduledAction,
  type ExecRuntime,
} from "./exec.ts";
import {
  httpActionGrants,
  httpActionUrlProblem,
  type HttpActionRuntime,
  type ReservedTargets,
} from "./http-action.ts";
import { OpFailure } from "./op.ts";
import { OWN_SHARES, type Basis, type Holds } from "./passes.ts";
import {
  approvalCovers,
  approvalStands,
  runsAlone,
  approvalView,
  whenOf,
  type ApprovalView,
  type StandingNeeds,
} from "./standing.ts";
import { unattendedGraph } from "./unattended.ts";

export type Actions = Readonly<Record<string, RecipeAction>>;

/** The op whose `control` on the card a scheduled run checks: the Member who defined the Actions still could. */
export const CONFIGURE_OP = "actions.configure";
/** The most due runs that one alarm starts; the rest start at the next wake. */
export const SCHEDULE_BATCH = 20;
/** How long the alarm waits for a daemon to ack a detached scheduled Job start, so one silent daemon never stalls the alarm. */
export const SCHEDULE_START_TIMEOUT_MS = 15_000;

export type ScheduleOutcome =
  | "started"
  | "unconfirmed"
  | "failed"
  | "skipped:paused"
  | "skipped:unauthorized"
  /** Its approvals ended, on purpose or with a share. That is no failure. */
  | "skipped:ended"
  | "skipped:offline"
  | "skipped:running"
  /** Its last run has no answer from the machine, so it can still run. */
  | "skipped:unanswered"
  | "skipped:off";

/**
 * What started a run that no caller asked for: its cron `schedule`, one of its `trigger`s, or `retest`: a production
 * write of a key whose `testAction` it is (`runRetest`).
 */
export type RunOrigin = "schedule" | ActionTrigger | "retest";

/**
 * K-1817: the daily backup, in the same table as the scheduled Actions, on the built-in place-edge card (which runs no
 * Action of its own). Its cron is UTC, as every schedule.
 */
export const BACKUP_SCHEDULE = {
  cardId: PLACE_EDGE_ID,
  actionName: "backup",
  schedule: "0 3 * * *",
} as const;

/** The health of an Action that starts on its own: null until its first run ended. */
export type HealthStatus = "ok" | "failing";

/**
 * Who gets the pushes of the failing Actions of a card: whoever controls it. `anybody`: one of them has a device. `you`:
 * whether the viewer is one of them, and what they muted themselves. It never says that somebody else muted something.
 */
export interface FailureTells {
  readonly anybody: boolean;
  readonly you: "hears" | "muted" | "muted-everywhere" | "no";
}

/** When an Action that starts by itself tells people: `on-fail` until it says something else. */
export const notifyWhen = (action: Pick<RecipeAction, "notify">) => action.notify ?? "on-fail";

/** One row of `action_schedules`, as `actions.schedules` answers it. */
export interface ScheduleView {
  readonly actionName: string;
  readonly schedule: string | null;
  readonly trigger: ActionTrigger | null;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
  readonly lastJobId: string | null;
  readonly lastOutcome: string | null;
  readonly lastStatus: HealthStatus | null;
  readonly lastCheckedAt: number | null;
  readonly consecutiveFailures: number;
  /** Why the last run failed, with no secret of the card; null after a pass. */
  readonly lastError: string | null;
  /** Who gets a push when it fails, as this viewer may know it. Null: nobody, because it says `notify: "never"`. */
  readonly tells: FailureTells | null;
  /** The people who approved that it runs by itself, and how that ended. Null: it needs none. */
  readonly approval: ApprovalView | null;
}

/** Failures in a row that make an Action `failing`: one 401 or 403 of an `http` Action, else 2 (flap protection). */
export const FAILING_AFTER = 2;
/** The longest `last_error` that a row keeps. */
export const LAST_ERROR_MAX = 500;

/** A card as the graph or a store row holds it. */
type CardRef = Pick<Card, "capabilities" | "links"> & {
  readonly id: string;
  readonly placeId: string | null;
};

/** The machine that runs a card: the card itself for a machine, else its place; null for a card on no machine. */
export const placeOf = (
  card: Pick<Card, "capabilities"> & { readonly id: string; readonly placeId: string | null },
): CardId | null => machinePlace(card);

/**
 * What defining these Actions needs from a Member besides `control` on the card. A1: a host Action runs a command on
 * the machine, so it needs what `exec.run` needs there: `exec.run` or full control; a Wire for deploys only, such as
 * `deploy.start`, is not enough. The right of a service covers the Actions of its own card (`buttonNeed`). A Compose Action runs inside the project's containers, which the card's
 * controller controls already. A2: each card whose values an Action injects needs `secrets.read.*` (`readAllNeed`), as
 * `exec.run --secrets` does.
 */
export function actionGrants(
  graph: Graph,
  placeId: CardId,
  actions: Actions,
  /** The card of the Actions, and who sets them up. */
  { card, who, now }: { readonly card?: CardRef; readonly who: MemberId | null; readonly now: number } = {
    who: null,
    now: 0,
  },
): Requirement[] {
  const all = Object.values(actions).filter((action) => action.kind !== "http");
  const stores = [...new Set(all.flatMap((action) => action.secrets ?? []))];
  return [
    ...(all.some((action) => action.service === undefined)
      ? [
          who === null || !card
            ? { ...cardTarget(placeId), level: "control" as const, op: "exec.run" }
            : buttonNeed(graph, who, placeId, { id: card.id as CardId }, now),
        ]
      : []),
    ...stores.map((storeId): Requirement => {
      if (!graph.cards.has(storeId as CardId))
        throw new PluginError("invalid", `An Action injects the values of ${storeId}, which is no card.`);
      return readAllNeed(storeId as CardId);
    }),
  ];
}

/**
 * Checks Actions before a write to `card`: each Action keeps the rules of `actionProblems`, an `http` Action calls no
 * host of kitshn (`reserved`), and the caller holds `actionGrants` and `httpActionGrants` outright, with no Ask. Known
 * limit: a passkey Wire does not count here, as a deploy comes from the CLI or a workflow; revisit if a host Action
 * needs a passkey owner.
 */
export function checkActions(
  graph: Graph,
  caller: Asking & { readonly passkey: boolean },
  card: CardRef,
  actions: Actions,
  now: number,
  reserved: ReservedTargets,
  /** Collects what the caller lacks and several people can give, instead of refusing it. */
  lacks?: Requirement[],
): void {
  const { passkey } = caller;
  // Nobody is at a page when it runs, so a yes to this change is none for the caller's own share.
  const page = undefined;
  const entries = Object.entries(actions);
  if (entries.length === 0) return;
  if (caller.memberId === EVERYONE_MEMBER_ID)
    throw new PluginError("refused", "Only a signed-in Member defines Actions.");
  // Scheduled and triggered runs execute with `preview: false` and can inject production stores, so pull-request
  // callers and pull-request preview cards may never schedule or trigger Actions.
  if (
    entries.some(([, action]) => action.schedule !== undefined || action.trigger !== undefined) &&
    (caller.preview === true || previewOf(card) !== null)
  )
    throw new PluginError("refused", "A pull request preview cannot schedule or trigger Actions.");
  for (const [name, action] of entries) {
    const [problem] = actionProblems(action, workloadDriver(card) === "compose");
    if (problem !== undefined)
      throw new PluginError("invalid", `Action ${name}: ${problem.field}: ${problem.message}`);
    if (isHttpAction(action)) {
      // A card shows a name like this to a person who may not see it (`shownCard`). Written back, it would lose the key.
      if ([...Object.values(action.headers ?? {}), action.body ?? ""].some(hidesKey))
        throw new PluginError(
          "invalid",
          `The Action ${name} sends a key whose name you do not see. Write the name of the key, or change it with somebody who sees it.`,
        );
      const urlProblem = httpActionUrlProblem(action.url, reserved);
      if (urlProblem !== null) throw new PluginError("invalid", `Action ${name}: url: ${urlProblem}`);
    }
  }
  for (const [name, action] of entries) {
    if (!isHttpAction(action)) continue;
    for (const requirement of httpActionGrants(card.id as CardId, action)) {
      const request = { caller: caller.memberId, passkey, page, requirements: [requirement] };
      if (evaluateRule(graph, request, now).verdict === "run") continue;
      if (lacks) lacks.push(requirement);
      else
        throw new PluginError(
          "refused",
          `The Action ${name} sends a key of ${card.id}, so it needs ${requirement.op} there.`,
        );
    }
  }
  const commands = entries.filter(([, action]) => !isHttpAction(action));
  if (commands.length === 0) return;
  const placeId = placeOf(card);
  if (placeId === null)
    throw new PluginError(
      "invalid",
      `Card ${card.id} runs on no machine, so its Actions ${commands.map(([name]) => name).join(", ")} need kind: "http".`,
    );
  const grants = actionGrants(graph, placeId, actions, { card, who: caller.memberId, now });
  if (usesPreview(graph, caller, card.id, grants, now))
    throw new PluginError("refused", "An Action cannot inject the values of a preview into another card.");
  for (const requirement of grants) {
    const request = { caller: caller.memberId, passkey, page, requirements: [requirement] };
    if (evaluateRule(graph, request, now).verdict === "run") continue;
    if (lacks) {
      lacks.push(requirement);
      continue;
    }
    const host = commands.filter(([, action]) => action.service === undefined).map(([name]) => name);
    throw new PluginError(
      "refused",
      requirement.op === "exec.run"
        ? `The Actions ${host.join(", ")} run on the host, so they need exec.run on the machine ${placeId}. Give them a service, or deploy as a member who may run commands on the machine.`
        : `An Action injects the values of ${requirement.targetId}, so it needs ${requirement.op} there.`,
    );
  }
}

/** An Action as its definer wrote it: without the fields that kitshn stamps. */
const definition = (action: RecipeAction) => canonicalJson(withoutStamps(action));

/**
 * The Actions with `grantedBy` set to the Member who defines them, and a `webhookNonce` on each webhook Action: the one
 * that `previous` (the Actions on the card now) holds for it, so a deploy keeps its token, else a new one. Any value
 * that the caller sent is dropped. An Action that stays as `previous` holds it keeps its `grantedBy` and token while
 * that Member still holds what its runs need (`keeps`, `definerHolds`): a write of another Action, such as a one-click
 * key test, neither takes over the runs of an Action that someone else defined nor ends its webhook token. An unchanged
 * Action whose definer lost access goes to the caller, who `checkActions` checked for every Action of the write.
 */
export function stampActions(
  actions: Actions,
  memberId: MemberId,
  previous: Actions,
  keeps: (name: string, action: RecipeAction) => boolean,
  /** The request that several people approved for this write, if it runs on one. A plain button takes none along. */
  approval?: string,
  /** Whether this Member may run this one only because they deploy its service. */
  ofApp: (action: RecipeAction, who: MemberId) => boolean = () => false,
): Actions {
  return Object.fromEntries(
    Object.entries(actions).map(([name, action]) => {
      const before = previous[name];
      // A webhook Action stored with no token yet gets one below, as `actions.webhook_token` tells its owner.
      if (
        before !== undefined &&
        definition(before) === definition(action) &&
        (before.trigger !== "webhook" || before.webhookNonce !== undefined) &&
        keeps(name, before)
      )
        // Whoever set it up could run any command there then, and has only the right of the service now.
        return [
          name,
          before.approval === undefined && !before.ofApp && ofApp(before, before.grantedBy as MemberId)
            ? { ...before, ofApp: true as const }
            : before,
        ];
      const rest = withoutStamps(action);
      const kept = before?.trigger === "webhook" ? before.webhookNonce : undefined;
      return [
        name,
        {
          ...rest,
          grantedBy: memberId,
          ...(ofApp(rest, memberId) ? { ofApp: true as const } : {}),
          ...(approval === undefined || !runsAlone(rest) ? {} : { approval }),
          ...(action.trigger === "webhook" ? { webhookNonce: kept ?? newWebhookNonce() } : {}),
        },
      ];
    }),
  );
}

/**
 * What the Member who defined an Action (`grantedBy`) holds for each run that no caller asked for: `control` on the
 * card, and `httpActionGrants` for an `http` Action or `actionGrants` for a command Action. Throws for a store that
 * went, or a command Action of a card on no machine.
 */
function definerNeeds(
  graph: Graph,
  card: CardRef,
  name: string,
  action: RecipeAction,
  now = Date.now(),
): Requirement[] {
  const control: Requirement = { ...cardTarget(card.id as CardId), level: "control", op: CONFIGURE_OP };
  if (isHttpAction(action)) return [control, ...httpActionGrants(card.id as CardId, action)];
  const placeId = placeOf(card);
  if (placeId === null) throw new PluginError("invalid", `Card ${card.id} runs on no machine.`);
  return [
    control,
    ...actionGrants(graph, placeId, { [name]: action }, { card, who: definerOf(graph, action), now }),
  ];
}

/**
 * Whether the Member who defined an Action of `card` still holds what its runs need (`definerNeeds`). One with approvals
 * keeps them, also after they ended: a write of another Action never starts again what somebody ended.
 */
export function definerHolds(graph: Graph, card: CardRef, now: number) {
  return (name: string, action: RecipeAction): boolean => {
    if (action.approval !== undefined) return true;
    const grantedBy = definerOf(graph, action);
    if (grantedBy === null) return false;
    try {
      const requirements = definerNeeds(graph, card, name, action);
      return holdsAlone(graph, grantedBy, card, requirements, now);
    } catch {
      return false;
    }
  };
}
/**
 * For `stampActions`: the commands that a Member may run on the machine only because they deploy the service there.
 * `started`: whose deploy began with that right. It can go while the deploy runs, and then the button has to stop too.
 */
export const ofItsApp =
  (graph: Graph, card: CardRef, now: number, started?: MemberId) =>
  (action: RecipeAction, who: MemberId): boolean =>
    !isHttpAction(action) &&
    action.service === undefined &&
    (who === started || ofService(graph, card, who, now));
/** Whether what this Member sets up on this card rests on the right of its service. */
export function ofService(graph: Graph, card: CardRef, who: MemberId, now: number): boolean {
  const place = placeOf(card);
  return place !== null && isOfApp(graph, who, place, { id: card.id as CardId }, now);
}
const holdsAlone = (
  graph: Graph,
  memberId: MemberId,
  card: CardRef,
  requirements: readonly Requirement[],
  now: number,
) =>
  evaluateRule(graph, { caller: memberId, passkey: false, requirements }, now).verdict === "run" &&
  !usesPreview(graph, { memberId }, card.id, requirements, now);
/** One person or machine that still exists, or null. */
function definerOf(graph: Graph, action: RecipeAction): MemberId | null {
  const id = action.grantedBy as MemberId | undefined;
  return id !== undefined && id !== EVERYONE_MEMBER_ID && graph.members.get(id)?.kind === "leaf" ? id : null;
}

/** Whether an Action with approvals has all that it needs now. Whether its people still stand by it is `Holds`. */
export function approvalRuns(
  sql: SqlStorage,
  graph: Graph,
  { cardId, name, action }: { cardId: CardId; name: string; action: RecipeAction },
  now: number,
): boolean {
  const card = graph.cards.get(cardId);
  const caller = definerOf(graph, action);
  if (!card || caller === null || action.approval === undefined) return false;
  let needs: Requirement[];
  try {
    needs = definerNeeds(graph, card, name, action);
  } catch (error) {
    // A store or the machine went. Any other error says nothing about the approvals.
    if (error instanceof PluginError) return false;
    throw error;
  }
  return approvalCovers(sql, graph, caller, action.approval, name, needs, now);
}
/** The Actions that rest on this request, with what each of them needs. */
export const standingActions = (
  graph: Graph,
  card: CardRef,
  actions: Actions,
  request: string,
): StandingNeeds[] =>
  Object.entries(actions).flatMap(([name, action]) =>
    action.approval === request ? [{ name, needs: definerNeeds(graph, card, name, action) }] : [],
  );
/** The Actions of the map with approvals, by their request. */
export const approvedActions = (sql: SqlStorage, graph: Graph, now: number) => {
  let unattended: Graph | undefined;
  return [...graph.cards.values()].flatMap((card) =>
    Object.entries(actionsOf(card)).flatMap(([name, action]) => {
      const each = { cardId: card.id, name, action };
      const covers = () => approvalRuns(sql, (unattended ??= unattendedGraph(sql)), each, now);
      return action.approval === undefined ? [] : [{ request: action.approval, name, covers }];
    }),
  );
};

/** An Action once more, as whoever set it up wrote it, with its token. It starts only on purpose. */
export function againAction(
  card: CardRef,
  name: string,
  memberId: MemberId,
  approval?: string,
  ofApp?: ReturnType<typeof ofItsApp>,
): Actions {
  const before = actionsOf(card);
  const action = Object.hasOwn(before, name) ? before[name] : undefined;
  if (action === undefined) throw new PluginError("not-found", `Card ${card.id} has no Action ${name}.`);
  if (!runsAlone(action))
    throw new PluginError(
      "invalid",
      `The Action ${name} has no schedule and no trigger, so it never runs by itself.`,
    );
  return stampActions({ [name]: action }, memberId, before, () => false, approval, ofApp);
}

/** What the Actions of a card still do by themselves, for whoever stops its service. */
export const stillStarts = (sql: SqlStorage, graph: Graph, card: Card): string[] =>
  Object.entries(actionsOf(card)).flatMap(([name, action]) =>
    runsAlone(action) && stillRuns(sql, graph, card, name, Date.now())
      ? [
          `Its Action "${name}" still runs by itself, ${whenOf(action)}. ${action.approval ? "End it" : "Change it"} on the card.`,
        ]
      : [],
  );

/** Refuses Actions that a card cannot hold, before anything starts. */
export function checkSize(card: CardRef, actions: Actions, memberId: MemberId): void {
  const all = stampActions(actions, memberId, actionsOf(card), () => false, crypto.randomUUID());
  if (JSON.stringify(all).length > CAPABILITY_CONFIG_MAX_CHARS)
    throw new PluginError(
      "invalid",
      `The Actions of ${card.id} are too large for its card, which holds ${CAPABILITY_CONFIG_MAX_CHARS} characters of them.`,
    );
}

/** What these Actions need for each run that nobody starts, as `memberId` would define them. */
export const laterNeeds = (
  graph: Graph,
  card: CardRef,
  changed: Actions,
  memberId: MemberId,
): Requirement[] =>
  Object.entries(changed).flatMap(([name, action]) =>
    runsAlone(action) ? definerNeeds(graph, card, name, { ...action, grantedBy: memberId }) : [],
  );

/** The Actions that a deploy changes, and what they need: what the caller lacks (`lacks`), and to set them up. */
export function actionsOfDeploy(
  graph: Graph,
  card: Card,
  actions: Actions,
  caller: Parameters<typeof checkActions>[1],
  reserved: ReservedTargets,
) {
  const lacks: Requirement[] = [];
  checkActions(graph, caller, card, actions, Date.now(), reserved, lacks);
  const configure: Requirement = { ...cardTarget(card.id), level: "control", op: CONFIGURE_OP };
  return { changed: changedActions(graph, card, { actions }, caller.memberId), lacks, configure };
}

/** Whether an Action of the card still runs by itself, so nothing has to start it again. */
export function stillRuns(sql: SqlStorage, graph: Graph, card: CardRef, name: string, now: number): boolean {
  const all = actionsOf(card);
  const action = Object.hasOwn(all, name) ? all[name]! : undefined;
  if (action === undefined) return false;
  return action.approval === undefined
    ? definerHolds(graph, card, now)(name, action)
    : approvalStands(sql, action.approval, name);
}

/** Those of a write that stay as they are, and that do not run by themselves any more. */
export function stoppedActions(sql: SqlStorage, card: CardRef, actions: Actions): string[] {
  const before = actionsOf(card);
  return Object.keys(actions).filter((name) => {
    const old = Object.hasOwn(before, name) ? before[name]! : undefined;
    return (
      old?.approval !== undefined &&
      definition(old) === definition(actions[name]!) &&
      !approvalStands(sql, old.approval, name)
    );
  });
}

/** The Actions that a write of `actions.configure` adds or changes, as this Member would define them on approvals. */
export function changedActions(
  graph: Graph,
  card: Card,
  {
    actions,
    append,
    again,
  }: {
    readonly actions?: Actions | null | undefined;
    readonly append?: Actions | undefined;
    readonly again?: string | undefined;
  },
  memberId: MemberId,
): Actions {
  if (append) return append;
  if (again !== undefined) return againAction(card, again, memberId);
  const before = actionsOf(card);
  const kept = definerHolds(graph, card, Date.now());
  const after = stampActions(actions ?? {}, memberId, before, kept, "asked");
  return Object.fromEntries(
    Object.entries(after).filter(([name, action]) => canonicalJson(action) !== canonicalJson(before[name])),
  );
}

/** 128 random bits for the token of a webhook Action. */
export const newWebhookNonce = () => crypto.randomUUID().replaceAll("-", "");

const keyOf = (cardId: string, actionName: string) => JSON.stringify([cardId, actionName]);

interface Wanted {
  readonly cardId: CardId;
  readonly actionName: string;
  readonly schedule: string | null;
  readonly trigger: ActionTrigger | null;
}

/** The Actions of the graph that start on their own: a `schedule` or a `trigger`. */
function wantedSchedules(graph: Graph): Map<string, Wanted> {
  const wanted = new Map<string, Wanted>();
  for (const card of graph.cards.values()) {
    if (previewOf(card) !== null) continue;
    const placed = placeOf(card) !== null;
    for (const [actionName, action] of Object.entries(actionsOf(card)))
      // A command Action of a card that left its machine has nowhere to run; an `http` Action runs in the Worker.
      if (
        (placed || action.kind === "http") &&
        (action.schedule !== undefined || action.trigger !== undefined)
      )
        wanted.set(keyOf(card.id, actionName), {
          cardId: card.id,
          actionName,
          schedule: action.schedule ?? null,
          trigger: action.trigger ?? null,
        });
  }
  return wanted;
}

/**
 * Brings `action_schedules` to the card bodies: a new scheduled Action gets its next time after `now`, a changed
 * schedule gets a new one, a changed trigger is written, and the row of an Action that went (or of a card that left its
 * machine) goes. Unchanged rows keep their cursor and last run. Returns whether a row changed.
 */
export function syncSchedules(sql: SqlStorage, graph: Graph, now: number): boolean {
  const wanted = wantedSchedules(graph);
  let changed = false;
  const rows = sql
    .exec<{ card_id: string; action_name: string; schedule: string | null; trigger: string | null }>(
      "SELECT card_id, action_name, schedule, trigger FROM action_schedules",
    )
    .toArray();
  const nextOf = (want: Wanted) => (want.schedule === null ? null : nextCronTime(want.schedule, now));
  /** A row that neither runs on a cron nor has a trigger has nothing to do. */
  const idle = (want: Wanted, next: number | null) => next === null && want.trigger === null;
  for (const row of rows) {
    // The daily backup has its own sync (`syncBackupSchedule`).
    if (row.card_id === BACKUP_SCHEDULE.cardId && row.action_name === BACKUP_SCHEDULE.actionName) continue;
    const key = keyOf(row.card_id, row.action_name);
    const want = wanted.get(key);
    wanted.delete(key);
    if (want !== undefined && want.schedule === row.schedule && want.trigger === row.trigger) continue;
    changed = true;
    const next = want === undefined ? null : want.schedule === row.schedule ? undefined : nextOf(want);
    if (want === undefined || (next !== undefined && idle(want, next))) {
      sql.exec(
        "DELETE FROM action_schedules WHERE card_id = ? AND action_name = ?",
        row.card_id,
        row.action_name,
      );
      continue;
    }
    if (next === undefined)
      sql.exec(
        "UPDATE action_schedules SET trigger = ? WHERE card_id = ? AND action_name = ?",
        want.trigger,
        row.card_id,
        row.action_name,
      );
    else
      sql.exec(
        "UPDATE action_schedules SET schedule = ?, next_run_at = ?, trigger = ? WHERE card_id = ? AND action_name = ?",
        next === null ? null : want.schedule,
        next,
        want.trigger,
        row.card_id,
        row.action_name,
      );
  }
  for (const want of wanted.values()) {
    const next = nextOf(want);
    if (idle(want, next)) continue;
    changed = true;
    sql.exec(
      "INSERT INTO action_schedules (card_id, action_name, schedule, next_run_at, trigger) VALUES (?, ?, ?, ?, ?)",
      want.cardId,
      want.actionName,
      next === null ? null : want.schedule,
      next,
      want.trigger,
    );
  }
  return changed;
}

/**
 * K-1817: the row of the daily backup exists while backups are on and a card has something to back up, so an object
 * without backups never wakes for it. A row that stays keeps its cursor.
 */
export function syncBackupSchedule(sql: SqlStorage, wanted: boolean, now: number): void {
  const where = [BACKUP_SCHEDULE.cardId, BACKUP_SCHEDULE.actionName] as const;
  const [row] = sql
    .exec("SELECT 1 FROM action_schedules WHERE card_id = ? AND action_name = ?", ...where)
    .toArray();
  if (!wanted) {
    if (row !== undefined)
      sql.exec("DELETE FROM action_schedules WHERE card_id = ? AND action_name = ?", ...where);
    return;
  }
  if (row !== undefined) return;
  sql.exec(
    "INSERT INTO action_schedules (card_id, action_name, schedule, next_run_at) VALUES (?, ?, ?, ?)",
    ...where,
    BACKUP_SCHEDULE.schedule,
    nextCronTime(BACKUP_SCHEDULE.schedule, now),
  );
}

/** The earliest next run of any scheduled Action, for the alarm; null without one. */
export function nextScheduleAt(sql: SqlStorage): number | null {
  const [row] = sql
    .exec<{ next: number | null }>("SELECT MIN(next_run_at) AS next FROM action_schedules")
    .toArray();
  return row?.next ?? null;
}

/** The schedule rows of one card, by Action name. */
export function scheduleViews(sql: SqlStorage, cardId: CardId, tells: () => FailureTells): ScheduleView[] {
  const card = getCard(sql, cardId);
  const actions = card === null ? {} : actionsOf(card);
  const holds = card && definerHolds(unattendedGraph(sql), card, Date.now());
  // Another Member can set it up again with an ordinary share, and then it carries no request.
  const approvalOf = (name: string) => {
    const request = Object.hasOwn(actions, name) ? actions[name]!.approval : undefined;
    if (request !== undefined) return approvalView(sql, request, name);
    // It needs one: whoever set it up does not hold alone what its runs need.
    return !Object.hasOwn(actions, name) || holds!(name, actions[name]!)
      ? null
      : { request: "", at: 0, by: [], people: 0, ended: { at: 0, why: "share" } as const };
  };
  const rows = sql
    .exec<{
      action_name: string;
      schedule: string | null;
      trigger: ActionTrigger | null;
      next_run_at: number | null;
      last_run_at: number | null;
      last_job_id: string | null;
      last_outcome: string | null;
      last_status: HealthStatus | null;
      last_checked_at: number | null;
      consecutive_failures: number;
      last_error: string | null;
    }>("SELECT * FROM action_schedules WHERE card_id = ? ORDER BY action_name", cardId)
    .toArray();
  const told = rows.length === 0 ? null : tells();
  return rows.map((row) => ({
    actionName: row.action_name,
    schedule: row.schedule,
    trigger: row.trigger,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastJobId: row.last_job_id,
    lastOutcome: row.last_outcome,
    lastStatus: row.last_status,
    lastCheckedAt: row.last_checked_at,
    consecutiveFailures: row.consecutive_failures,
    lastError: row.last_error,
    tells:
      Object.hasOwn(actions, row.action_name) && notifyWhen(actions[row.action_name]!) === "never"
        ? null
        : told,
    approval: approvalOf(row.action_name),
  }));
}

const LOST =
  "It does not run by itself: whoever set it up lost a right for it, or has it only with a passkey. Press Ask again on its card.";

/** How one run of an Action ended, for its health. */
export interface ActionRunEnd {
  readonly cardId: CardId;
  readonly actionName: string;
  readonly kind: ActionKind;
  /** Somebody started it, so its failed Job tells people as any other. */
  readonly byHand: boolean;
  readonly passed: boolean;
  /** An `http` Action got 401 or 403: it fails at once, with no second try. */
  readonly authError: boolean;
  /** Why it failed, with no secret of the card. */
  readonly error: string | null;
  /** When the run ended. A result older than the one that the row holds changes nothing. */
  readonly at: number;
}

/** What a run changed in the health of its Action: it started failing, it recovered, or neither. */
export type HealthChange =
  | { readonly kind: "failed"; readonly consecutiveFailures: number; readonly error: string | null }
  | { readonly kind: "recovered" }
  | null;

/** `rings`: whoever did not hear of this failure yet hears of it now (`tellOnce`). A command may before it is `failing`. */
export interface HealthStep {
  readonly change: HealthChange;
  readonly rings: boolean;
}
const NO_STEP: HealthStep = { change: null, rings: false };

/**
 * Writes the end of one run into the health of its row, which only an Action that starts on its own has; a run by
 * hand counts too. A pass makes it `ok` at once. A failure counts, and the Action becomes `failing` only at
 * `FAILING_AFTER` failures in a row, or at the first auth error, so one network blip never alerts anybody. The row
 * keeps `failing` until a pass. People hear of a command at its first failure, because a nightly one runs again only a
 * day later, and of a lost right at once. An `http` Action waits until it is `failing`.
 */
export function recordHealth(sql: SqlStorage, end: ActionRunEnd): HealthStep {
  const where = [end.cardId, end.actionName] as const;
  const [row] = sql
    .exec<{
      last_status: HealthStatus | null;
      last_checked_at: number | null;
      consecutive_failures: number;
    }>(
      "SELECT last_status, last_checked_at, consecutive_failures FROM action_schedules WHERE card_id = ? AND action_name = ?",
      ...where,
    )
    .toArray();
  if (row === undefined || (row.last_checked_at !== null && row.last_checked_at > end.at)) return NO_STEP;
  if (end.passed) {
    sql.exec(
      "UPDATE action_schedules SET last_status = 'ok', consecutive_failures = 0, last_error = NULL, told = NULL, last_checked_at = ? WHERE card_id = ? AND action_name = ?",
      end.at,
      ...where,
    );
    return row.last_status === "failing" ? { change: { kind: "recovered" }, rings: false } : NO_STEP;
  }
  const failures = row.consecutive_failures + 1;
  const starts = row.last_status !== "failing" && failures >= (end.authError ? 1 : FAILING_AFTER);
  const error = end.error === null ? null : end.error.slice(0, LAST_ERROR_MAX);
  sql.exec(
    // The first one after a pass forgets who heard, also when an older kitshn, which does not know it, saw that pass.
    `UPDATE action_schedules SET last_status = ?, consecutive_failures = ?, last_error = ?, last_checked_at = ?${failures === 1 ? ", told = NULL" : ""} WHERE card_id = ? AND action_name = ?`,
    starts ? "failing" : row.last_status,
    failures,
    error,
    end.at,
    ...where,
  );
  return {
    change: starts ? { kind: "failed", consecutiveFailures: failures, error } : null,
    rings: end.kind === "http" || end.authError ? starts || row.last_status === "failing" : !end.byHand,
  };
}

const Told = Schema.fromJsonString(Schema.Struct({ of: Schema.String, who: Schema.Array(Schema.String) }));
/**
 * Those of `who` who did not hear yet that this Action fails, and keeps that they did now. A pass or a retest forgets
 * it, and so does another definition: whoever repaired the Action has to hear that it still fails. It writes only for
 * somebody new, so an Action that fails each hour costs no row.
 */
export function tellOnce(
  sql: SqlStorage,
  cardId: CardId,
  actionName: string,
  action: RecipeAction,
  who: readonly MemberId[],
): readonly MemberId[] {
  const where = [cardId, actionName] as const;
  const [row] = sql
    .exec<{ told: string | null }>(
      "SELECT told FROM action_schedules WHERE card_id = ? AND action_name = ?",
      ...where,
    )
    .toArray();
  if (row === undefined) return [];
  const of = definitionOf(action);
  const told = row.told === null ? null : Option.getOrNull(Schema.decodeUnknownOption(Told)(row.told));
  const known = told?.of === of ? told.who : [];
  const fresh = who.filter((each) => !known.includes(each));
  if (fresh.length > 0)
    sql.exec(
      "UPDATE action_schedules SET told = ? WHERE card_id = ? AND action_name = ?",
      JSON.stringify({ of, who: [...known, ...fresh] }),
      ...where,
    );
  return fresh;
}

/** Whether an Action has a row, so its runs keep a health. */
export const hasScheduleRow = (sql: SqlStorage, cardId: string, actionName: string): boolean =>
  sql
    .exec("SELECT 1 FROM action_schedules WHERE card_id = ? AND action_name = ?", cardId, actionName)
    .toArray().length > 0;

/** The kind of an Action, as its events name it. */
export const actionKindOf = (action: RecipeAction): ActionKind => action.kind ?? "command";

/** What the alarm step needs from the Durable Object. */
export interface ScheduleDeps {
  readonly sql: SqlStorage;
  readonly onOperation?: (name: "action.run" | "backup.run") => void;
  /** Checked per run so a Pause or Lockdown toggled mid-batch stops remaining runs immediately. */
  readonly isPaused: () => boolean;
  /** Undefined when this kitshn takes no machines. */
  readonly runtime: ExecRuntime | undefined;
  /** What an `http` Action needs: it runs also on a kitshn with no machines. */
  readonly http: HttpActionRuntime;
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Override for tests; defaults to `SCHEDULE_START_TIMEOUT_MS`. */
  readonly startTimeoutMs?: number;
  /** K-1817: starts the daily backups; null when backups are off. Answers the cards whose backup started. */
  /** Whether the approvals of an Action hold now, asked again at the start of each run. Missing: this kitshn has none. */
  readonly holds?: () => Promise<Holds>;
  readonly dailyBackups?: ((now: number) => Promise<readonly CardId[] | null>) | null;
  /** Announces what a run without a Job did to the health (such as `skipped:unauthorized`). */
  readonly onHealth?: (
    card: Card,
    actionName: string,
    action: RecipeAction,
    step: HealthStep,
    authError: boolean,
  ) => void;
}

/**
 * The alarm step: starts each due scheduled Action, at most `SCHEDULE_BATCH`. Each due row moves to its next time
 * first, so a Pause, an offline machine or a failure waits for the next tick: no retry loop and no burst of missed
 * runs. Due runs dispatch concurrently with a bounded start timeout so one silent daemon never stalls the alarm.
 */
export async function runDueSchedules(deps: ScheduleDeps, now: number): Promise<void> {
  const { sql } = deps;
  syncSchedules(sql, unattendedGraph(sql), now);
  const due = sql
    .exec<{ card_id: string; action_name: string; schedule: string }>(
      "SELECT card_id, action_name, schedule FROM action_schedules WHERE next_run_at <= ? ORDER BY next_run_at LIMIT ?",
      now,
      SCHEDULE_BATCH,
    )
    .toArray();
  const ready: { readonly cardId: CardId; readonly actionName: string }[] = [];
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
    ready.push({ cardId: row.card_id as CardId, actionName: row.action_name });
  }
  await Promise.allSettled(
    ready.map(async ({ cardId, actionName }) => {
      const run =
        cardId === BACKUP_SCHEDULE.cardId && actionName === BACKUP_SCHEDULE.actionName
          ? await runBackups(deps, now)
          : await runOne(deps, cardId, actionName, now, "schedule");
      record(sql, cardId, actionName, run, now);
    }),
  );
}

/**
 * Starts every Action of the cards of `placeId` whose trigger is `trigger` (`login` when its daemon started, `wake` when
 * it connected again). Each run checks its Member's Wires, as a scheduled one.
 */
export async function runTriggers(
  deps: ScheduleDeps,
  placeId: CardId,
  trigger: Exclude<ActionTrigger, "webhook">,
  now: number,
): Promise<void> {
  const { sql } = deps;
  const graph = unattendedGraph(sql);
  syncSchedules(sql, graph, now);
  const rows = sql
    .exec<{ card_id: string; action_name: string }>(
      "SELECT card_id, action_name FROM action_schedules WHERE trigger = ?",
      trigger,
    )
    .toArray()
    .filter((row) => {
      const card = graph.cards.get(row.card_id as CardId);
      return card !== undefined && placeOf(card) === placeId;
    });
  await Promise.allSettled(
    rows.map(async (row) => {
      const cardId = row.card_id as CardId;
      record(sql, cardId, row.action_name, await runOne(deps, cardId, row.action_name, now, trigger), now);
    }),
  );
}

/** A `webhook` run of one Action, after the route checked its token. Null: the card has no such webhook Action. */
export async function runWebhook(
  deps: ScheduleDeps,
  cardId: CardId,
  actionName: string,
  now: number,
): Promise<{ readonly outcome: ScheduleOutcome; readonly jobId?: string } | null> {
  const { sql } = deps;
  syncSchedules(sql, unattendedGraph(sql), now);
  const [row] = sql
    .exec(
      "SELECT 1 FROM action_schedules WHERE card_id = ? AND action_name = ? AND trigger = 'webhook'",
      cardId,
      actionName,
    )
    .toArray();
  if (row === undefined) return null;
  const run = await runOne(deps, cardId, actionName, now, "webhook");
  record(sql, cardId, actionName, run, now);
  return run;
}

/**
 * The test of a key after a production write of it (`secrets.set`, `values.set`): its `testAction` runs once now, as a
 * detached Job of the Member who defined it, with the checks of a scheduled run (Pause, that Member's Wires, an offline
 * machine, a run that still runs). Only what that Member holds alone counts: nobody approved that a key starts it. An `http` test runs only when it sends the key, so a link to another Action never
 * makes a key write start it. Once the run starts, its row forgets its failures in a row, so the new key needs one pass
 * to turn `ok` and one failure counts as the first; a skipped run keeps them. `cause` is the delivery of an `op`
 * handler behind the write (K-2106). Answers what the run did; null when the card has no such Action.
 */
export async function runRetest(
  deps: ScheduleDeps,
  cardId: CardId,
  key: string,
  actionName: string,
  now: number,
  cause: JobCause | null,
  commandId?: string,
): Promise<{ readonly outcome: ScheduleOutcome; readonly jobId?: string } | null> {
  const { sql } = deps;
  const where = [cardId, actionName] as const;
  const card = unattendedGraph(sql).cards.get(cardId);
  const actions = card === undefined ? {} : actionsOf(card);
  const action = Object.hasOwn(actions, actionName) ? actions[actionName] : undefined;
  if (action === undefined) return null;
  if (isHttpAction(action)) {
    const reads = new Set(httpActionGrants(cardId, action).map((requirement) => requirement.op));
    if (!reads.has(secretReadOp(key)) && !reads.has(valueReadOp(key))) return null;
  }
  const [row] = sql
    .exec("SELECT 1 FROM action_schedules WHERE card_id = ? AND action_name = ?", ...where)
    .toArray();
  const run = await runOne(deps, cardId, actionName, now, "retest", {
    cause,
    ...(commandId === undefined ? {} : { commandId }),
    onStart: () =>
      sql.exec(
        "UPDATE action_schedules SET consecutive_failures = 0, last_error = NULL, told = NULL WHERE card_id = ? AND action_name = ?",
        ...where,
      ),
  });
  // A retest never deletes a row: `syncSchedules` owns which Actions have one.
  // Approvals are for its own time and its own trigger, so this says nothing about it.
  const notCovered = run?.outcome === "skipped:unauthorized" && action.approval !== undefined;
  if (row !== undefined && run !== null && !notCovered) record(sql, cardId, actionName, run, now);
  return run;
}

/** Writes what a run did into its row; a stale row (null) goes. `runOne` wrote `last_job_id` when the Job began. */
function record(
  sql: SqlStorage,
  cardId: string,
  actionName: string,
  run: { readonly outcome: ScheduleOutcome; readonly jobId?: string } | null,
  now: number,
): void {
  const where = [cardId, actionName] as const;
  if (run === null) {
    sql.exec("DELETE FROM action_schedules WHERE card_id = ? AND action_name = ?", ...where);
    return;
  }
  if (run.outcome === "started" || run.outcome === "unconfirmed" || run.outcome === "failed")
    sql.exec(
      "UPDATE action_schedules SET last_run_at = ?, last_outcome = ? WHERE card_id = ? AND action_name = ?",
      now,
      run.outcome,
      ...where,
    );
  else
    sql.exec(
      "UPDATE action_schedules SET last_outcome = ? WHERE card_id = ? AND action_name = ?",
      run.outcome,
      ...where,
    );
}

/** K-1817: the daily backup run of its row. A pause skips that day; backups that are off skip every day. */
async function runBackups(deps: ScheduleDeps, now: number): Promise<{ readonly outcome: ScheduleOutcome }> {
  if (deps.dailyBackups === undefined || deps.dailyBackups === null) return { outcome: "skipped:off" };
  deps.onOperation?.("backup.run");
  if (deps.isPaused()) return { outcome: "skipped:paused" };
  try {
    await deps.dailyBackups(now);
    return { outcome: "started" };
  } catch (error) {
    console.error("v3 daily backups failed", error);
    return { outcome: "failed" };
  }
}

/** Whether `origin` starts this Action: its cron for a scheduled run, its trigger, or any write of its key. */
const startsFrom = (action: RecipeAction, origin: RunOrigin) =>
  origin === "retest"
    ? true
    : origin === "schedule"
      ? action.schedule !== undefined
      : action.trigger === origin;

/**
 * One run that no caller asked for. Null: the card, its machine or the schedule or trigger of the Action went, so the
 * row is stale. The Member who defined the Actions must still hold `control` on the card and `actionGrants` (or, for an
 * `http` Action, `httpActionGrants`) outright: no passkey (no session proves one at fire time), and an Ask counts as
 * no. While the last such run still runs, `concurrency: "forbid"` skips this one and `"replace"` stops the last one
 * first; an `http` call cannot be stopped, so `replace` skips it too, and so does a run that finds the last one
 * stopping already (another `replace` waits on its stop). The new Job is the row's `last_job_id` from the write of its
 * row, before any wait, so a run that starts meanwhile (a webhook during the daemon's start of a scheduled run) sees it
 * busy.
 */
async function runOne(
  deps: ScheduleDeps,
  cardId: CardId,
  actionName: string,
  now: number,
  origin: RunOrigin,
  /** `cause`: the delivery behind the run (K-2106). `onStart`: runs once, just before the Job starts. */
  options: {
    readonly cause?: JobCause | null;
    readonly commandId?: string;
    readonly onStart?: () => void;
  } = {},
): Promise<{ readonly outcome: ScheduleOutcome; readonly jobId?: string } | null> {
  deps.onOperation?.("action.run");
  if (deps.isPaused()) return { outcome: "skipped:paused" };
  const graph = unattendedGraph(deps.sql);
  const card = graph.cards.get(cardId);
  if (card === undefined || previewOf(card) !== null) return null;
  const actions = actionsOf(card);
  const action = Object.hasOwn(actions, actionName) ? actions[actionName] : undefined;
  if (action === undefined || !startsFrom(action, origin)) return null;
  const http = isHttpAction(action) ? action : null;
  const placeId = placeOf(card);
  if (http === null && placeId === null) return null;
  const { approval } = action;
  const ended = { outcome: "skipped:ended" } as const;
  // Also when its owner could do it alone by now: somebody ended it on purpose.
  if (approval !== undefined && !approvalRuns(deps.sql, graph, { cardId, name: actionName, action }, now))
    return ended;
  const grantedBy = definerOf(graph, action);
  const fails = (error: string, authError: boolean) => {
    const step = recordHealth(deps.sql, {
      cardId: card.id,
      actionName,
      kind: actionKindOf(action),
      byHand: false,
      passed: false,
      authError,
      error,
      at: now,
    });
    deps.onHealth?.(card, actionName, action, step, authError);
  };
  const unauthorized = (): { readonly outcome: ScheduleOutcome } => {
    fails(LOST, true);
    return { outcome: "skipped:unauthorized" };
  };
  let requirements: Requirement[];
  try {
    requirements = definerNeeds(graph, card, actionName, action);
  } catch {
    // A store that went, or that is no store any more.
    return unauthorized();
  }
  if (grantedBy === null) return unauthorized();
  let basis: Basis = OWN_SHARES;
  if (approval === undefined || origin === "retest") {
    if (!holdsAlone(graph, grantedBy, card, requirements, now))
      return approval === undefined ? unauthorized() : { outcome: "skipped:unauthorized" };
  } else {
    try {
      const holds = await deps.holds?.();
      // The Action can change, or end, while kitshn prepares the check.
      const fresh = unattendedGraph(deps.sql).cards.get(cardId);
      if (!fresh || canonicalJson(actionsOf(fresh)[actionName]) !== canonicalJson(action)) return ended;
      if (deps.isPaused()) return { outcome: "skipped:paused" };
      if (
        !approvalStands(deps.sql, approval, actionName) ||
        holds?.({ request: approval, part: actionName }, Date.now()) !== true
      )
        return ended;
    } catch (error) {
      // Nobody knows whether they still stand by it, so this run does not start, and the approvals stay.
      console.error(`v3 approvals of Action ${actionName} of ${cardId} not checked`, error);
      fails("kitshn could not check its approvals.", false);
      return { outcome: "failed" };
    }
    basis = { kind: "request", id: approval, part: actionName };
  }
  // Read here, after the rule and before any wait, so a run that started meanwhile counts.
  const lastJobId = currentLastJob(deps.sql, cardId, actionName);
  const previous = lastJobId === null ? null : getJob(deps.sql, lastJobId);
  const busy = previous !== null && (previous.state === "queued" || previous.state === "running");
  const onJob = (jobId: JobId) =>
    deps.sql.exec(
      "UPDATE action_schedules SET last_job_id = ? WHERE card_id = ? AND action_name = ?",
      jobId,
      cardId,
      actionName,
    );
  const label = `${origin === "schedule" ? "scheduled" : origin}: ${action.title}`;
  if (http !== null) {
    if (busy) return { outcome: "skipped:running" };
    options.onStart?.();
    const run = await startHttpAction({
      sql: deps.sql,
      card,
      name: actionName,
      action: http,
      origin,
      caller: { memberId: grantedBy, passkey: false, preview: false, ...causeOf(options) },
      requirements,
      notify: action.notify ?? "never",
      summary: label,
      now,
      runtime: deps.http,
      publish: deps.publish,
      onJob,
      basis,
    });
    return { outcome: "started", jobId: run.jobId };
  }
  if (!isCommandAction(action) || placeId === null) return null;
  if (deps.runtime === undefined || !deps.runtime.connected(placeId)) return { outcome: "skipped:offline" };
  if (!busy && activeServiceAction(deps.sql, card, actionName, now)) return { outcome: "skipped:running" };
  if (previous !== null && busy) {
    const prevId = previous.id as JobId;
    const again = () => runOne(deps, cardId, actionName, Math.max(Date.now(), now), origin, options);
    const waited = Date.now() - previous.createdAt;
    const unanswered = isUnanswered(previous, Date.now());
    const ran = isRecord(previous.progress) ? previous.progress["definition"] : undefined;
    // Nobody waits for it any more. It may still run, so it is stopped first, as with `replace`.
    const givenUp =
      unanswered &&
      ((typeof ran === "string" && ran !== definitionOf(action)) ||
        (action.timeoutMs !== undefined && waited > action.timeoutMs + START_SETTLED_MS));
    /** A run without an answer must not hold back the others in silence, whatever keeps it from its stop. */
    const waits = (): { readonly outcome: ScheduleOutcome } => {
      if (!unanswered) return { outcome: "skipped:running" };
      fails(
        "The machine did not say whether the last run started. Stop that Job, and the next run starts.",
        false,
      );
      return { outcome: "skipped:unanswered" };
    };
    if (
      (!givenUp && (action.concurrency ?? "forbid") === "forbid") ||
      previous.placeId !== placeId ||
      !(requestJobStop(deps.sql, prevId) || stopGotLost(deps.sql, prevId))
    )
      return waits();
    try {
      await sendJobStop(deps.sql, deps.runtime, placeId, prevId);
    } catch (error) {
      const ended = endUnknown(deps.sql, prevId, error, Date.now());
      if (ended !== null) {
        deps.publish([jobEvent(ended)]);
        return again();
      }
      if (!(error instanceof UnconfirmedJobRequest)) clearJobStop(deps.sql, prevId);
      console.warn(`v3 ${origin} run of ${actionName} of ${cardId} could not stop its last run`, error);
      return waits();
    }
    // A signal acknowledgement says nothing about process exit. Recheck the owner and rule after both waits.
    if (
      !(await observedExit(deps.sql, prevId, deps.startTimeoutMs ?? SCHEDULE_START_TIMEOUT_MS)) ||
      currentLastJob(deps.sql, cardId, actionName) !== prevId
    )
      return { outcome: "skipped:running" };
    const fresh = unattendedGraph(deps.sql).cards.get(cardId);
    if (!fresh || canonicalJson(actionsOf(fresh)[actionName]) !== canonicalJson(action))
      return { outcome: "skipped:running" };
    return again();
  }
  options.onStart?.();
  let made = false;
  try {
    const jobId = await startScheduledAction({
      sql: deps.sql,
      card,
      name: actionName,
      action,
      origin,
      grantedBy,
      ...causeOf(options),
      requirements,
      now,
      runtime: deps.runtime,
      publish: deps.publish,
      startTimeoutMs: deps.startTimeoutMs ?? SCHEDULE_START_TIMEOUT_MS,
      onJob: (jobId) => {
        made = true;
        onJob(jobId);
      },
      basis,
    });
    return { outcome: "started", jobId };
  } catch (error) {
    // Its Job waits for a word of the machine, and counts as lost when none came for a day or two (`pruneHistory`).
    if (error instanceof UnconfirmedJobRequest) return { outcome: "unconfirmed" };
    // The end of its Job says that it failed. Without a Job, nothing else would.
    if (!made) fails(error instanceof OpFailure ? error.message : "kitshn could not start it.", false);
    console.warn(`v3 ${origin} run of Action ${actionName} of ${cardId} did not start`, error);
    return { outcome: "failed" };
  }
}

const currentLastJob = (sql: SqlStorage, cardId: CardId, actionName: string): string | null =>
  sql
    .exec<{ last_job_id: string | null }>(
      "SELECT last_job_id FROM action_schedules WHERE card_id = ? AND action_name = ?",
      cardId,
      actionName,
    )
    .toArray()[0]?.last_job_id ?? null;

/** The `cause` field of a Job caller, which a run with no cause leaves out. */
const causeOf = ({
  cause,
  commandId,
}: {
  readonly cause?: JobCause | null;
  readonly commandId?: string;
}) => ({
  ...(cause == null ? {} : { cause }),
  ...(commandId === undefined ? {} : { commandId }),
});
