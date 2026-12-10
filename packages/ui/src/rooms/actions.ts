// The Actions of a card (K-1781): named commands that a recipe deploy or `actions.configure` writes to the `actions`
// key of the body of a card. A command Action runs on the machine of its card; an `http` Action is a call that kitshn
// makes itself, so any card holds one. A caller runs one with `action.<name>` and typed params; the argv stays in the
// body, so the map never sends one. Each Action runs detached, so an approval of its Ask starts it with no
// second click. An Action with a `schedule` also runs on that UTC cron; `actions.schedules` says when.
import type { Card, CardId, Graph, MemberId, Requirement } from "@kitshn/core/client";
import {
  SECRETS_READ_ALL,
  capabilityConfig,
  cardTarget,
  httpActionKeyRefs,
  secretReadOp,
  valueReadOp,
} from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import { callPluginOp, pluginData, type CallOpOptions, type PluginOpResult } from "../lib/op.ts";
import { gateOf, type Gate, type GateOptions } from "./impact.ts";

/** A param of an Action: `ActionParam` of packages/kitshn/src/v3/recipe.ts, which imports `effect`. */
export type ActionParam =
  | { readonly type: "int"; readonly min: number; readonly max: number }
  | { readonly type: "enum"; readonly values: readonly string[] }
  | { readonly type: "string"; readonly pattern: string; readonly maxLength?: number };

/** When a run pushes its caller: `ACTION_NOTIFY` of packages/kitshn/src/v3/recipe.ts. */
export const ACTION_NOTIFY = ["on-fail", "always", "never"] as const;
export type ActionNotify = (typeof ACTION_NOTIFY)[number];

/** One Action of a card: `RecipeAction` of packages/kitshn/src/v3/recipe.ts, with its name. */
export interface CardAction {
  readonly name: string;
  /** `command` runs on the machine of the card; `http` is a call that kitshn makes itself. */
  readonly kind: "command" | "http";
  readonly title: string;
  readonly level: "use" | "control";
  /** No button on the card; it still runs by name, and its schedule and Jobs still show. */
  readonly hidden: boolean;
  /** The argv of a command Action; empty for an `http` Action. */
  readonly run: readonly string[];
  /** The call of an `http` Action; null for a command Action. */
  readonly http: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string | null;
  } | null;
  /** The Compose service that runs it; null: it runs on the host of the card. */
  readonly service: string | null;
  readonly params: Readonly<Record<string, ActionParam>>;
  /** A 5-field UTC cron on which kitshn runs it too; null: it runs only when someone runs it. */
  readonly schedule: string | null;
  /** What else starts it on its own (`login`, `wake`, `webhook`); null for none. */
  readonly trigger: string | null;
  /** When a run pushes its caller; null: the default, `never`. */
  readonly notify: ActionNotify | null;
  /** The folder that a host Action runs in; null: the default folder of the machine. */
  readonly cwd: string | null;
  /** The store cards whose keys the process gets as variables. */
  readonly secrets: readonly CardId[];
}

/** The op of one Action (`actionOp` of the core exec ops, which import `effect`). */
export const actionOp = (name: string) => `action.${name}` as const;

const isNotify = (value: unknown): value is ActionNotify => ACTION_NOTIFY.some((each) => each === value);
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");
const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((each) => typeof each === "string");

/** The call of an `http` Action, or null when the entry is none. */
const httpOf = (value: Record<string, unknown>): CardAction["http"] =>
  value.kind === "http" && typeof value.url === "string"
    ? {
        method: typeof value.method === "string" ? value.method : "GET",
        url: value.url,
        headers: isStringRecord(value.headers) ? value.headers : {},
        body: typeof value.body === "string" ? value.body : null,
      }
    : null;

const isParam = (value: unknown): value is ActionParam => {
  if (!isRecord(value)) return false;
  if (value.type === "int") return Number.isInteger(value.min) && Number.isInteger(value.max);
  if (value.type === "enum")
    return Array.isArray(value.values) && value.values.every((each) => typeof each === "string");
  return value.type === "string" && typeof value.pattern === "string";
};

/**
 * The Actions in the body of a card, in body order. An entry that does not have the shape of a deploy drops out: the
 * Worker checks every run again, so the map shows only what it can read.
 */
export function actionsOf(card: Card): readonly CardAction[] {
  const actions = capabilityConfig(card, "actions") ?? undefined;
  if (!isRecord(actions)) return [];
  return Object.entries(actions).flatMap(([name, value]): CardAction[] => {
    if (!isRecord(value) || typeof value.title !== "string") return [];
    if (value.level !== "use" && value.level !== "control") return [];
    const http = httpOf(value);
    if (http === null && (value.kind === "http" || !isStringList(value.run))) return [];
    const params = isRecord(value.params) ? value.params : {};
    if (!Object.values(params).every(isParam)) return [];
    return [
      {
        name,
        kind: http === null ? "command" : "http",
        title: value.title,
        level: value.level,
        hidden: value.hidden === true,
        run: isStringList(value.run) ? value.run : [],
        http,
        service: typeof value.service === "string" ? value.service : null,
        params: params as Record<string, ActionParam>,
        schedule: typeof value.schedule === "string" ? value.schedule : null,
        trigger: typeof value.trigger === "string" ? value.trigger : null,
        notify: isNotify(value.notify) ? value.notify : null,
        cwd: typeof value.cwd === "string" ? value.cwd : null,
        secrets: isStringList(value.secrets) ? (value.secrets as CardId[]) : [],
      },
    ];
  });
}

/**
 * What the rule needs for `action.<name>`: the level of the Action on the card, plus `control` with
 * `secrets.read.*` on each card whose keys the Action injects, or for an `http` Action the read of each key that it
 * sends (matching `actionPlan` on the Worker). Defining a host Action requires machine `exec.run` at configure/deploy
 * time, not at manual run time (safe delegation).
 */
export function actionRequirements(card: Card, action: CardAction): Requirement[] {
  const op = actionOp(action.name);
  const needs: Requirement[] = [{ ...cardTarget(card.id), level: action.level, op }];
  for (const storeId of action.secrets)
    needs.push({ ...cardTarget(storeId), level: "control", op: SECRETS_READ_ALL });
  if (action.http !== null)
    for (const ref of httpActionKeyRefs({
      headers: action.http.headers,
      ...(action.http.body === null ? {} : { body: action.http.body }),
    }))
      needs.push({
        ...cardTarget(card.id),
        level: "control",
        op: ref.kind === "secret" ? secretReadOp(ref.key) : valueReadOp(ref.key),
      });
  return needs;
}

/** A key reference that `shownCard` hid from a viewer who may not name the key (`{secret:[hidden]}`). */
export const HIDDEN_KEY_REF = ":[hidden]}";

/**
 * Whether the viewer may run an Action. An `http` Action that sends a key the viewer may not name shows it masked, and
 * a masked reference names no key that the rule could check, so the Action never runs from this viewer.
 */
export function actionGate(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  action: CardAction,
  now: number,
  options?: GateOptions,
): Gate {
  if (
    action.http !== null &&
    JSON.stringify([action.http.headers, action.http.body]).includes(HIDDEN_KEY_REF)
  )
    return { kind: "deny", reason: "It sends a key that you may not read." };
  return gateOf(graph, viewer, actionRequirements(card, action), now, options);
}

/** A value of a param as the dialog holds it: the text of its field, or the picked word. */
export type ParamDrafts = Readonly<Record<string, string>>;

const DECIMAL = /^-?[0-9]{1,15}$/;
/** The longest text param unless the Action sets `maxLength` (`ACTION_TEXT_MAX` of the recipe). */
const TEXT_MAX = 256;

/**
 * The value of one param, or why it does not fit. The same rules as `buildActionArgv` of the recipe, so the dialog
 * says what the Worker would refuse before it sends.
 */
export function paramValue(param: ActionParam, draft: string): string | number | { readonly error: string } {
  switch (param.type) {
    case "int": {
      const number = DECIMAL.test(draft.trim()) ? Number(draft.trim()) : Number.NaN;
      return Number.isSafeInteger(number) && number >= param.min && number <= param.max
        ? number
        : { error: `A whole number from ${param.min} to ${param.max}.` };
    }
    case "enum":
      return param.values.includes(draft) ? draft : { error: `One of ${param.values.join(", ")}.` };
    case "string": {
      const max = param.maxLength ?? TEXT_MAX;
      if (draft.length > max) return { error: `At most ${max} characters.` };
      if (draft.startsWith("-") || draft.includes("\0")) return { error: "It cannot start with -." };
      let pattern: RegExp;
      try {
        pattern = new RegExp(`^(?:${param.pattern})$`, "u");
      } catch {
        return { error: "The recipe gives this param a pattern that the map cannot read." };
      }
      return pattern.test(draft) ? draft : { error: `It must match ${param.pattern}.` };
    }
  }
}

/** The first draft of each param: the first word of an enum, else empty. */
export const firstDrafts = (action: CardAction): ParamDrafts =>
  Object.fromEntries(
    Object.entries(action.params).map(([name, param]) => [
      name,
      param.type === "enum" ? (param.values[0] ?? "") : "",
    ]),
  );

/** The params to send, or the error of each param that does not fit. */
export function paramsOf(
  action: CardAction,
  drafts: ParamDrafts,
):
  | { readonly ok: true; readonly params: Readonly<Record<string, string | number>> }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> } {
  const params: Record<string, string | number> = {};
  const errors: Record<string, string> = {};
  for (const [name, param] of Object.entries(action.params)) {
    const value = paramValue(param, drafts[name] ?? "");
    if (typeof value === "object") errors[name] = value.error;
    else params[name] = value;
  }
  return Object.keys(errors).length === 0 ? { ok: true, params } : { ok: false, errors };
}

/** Runs an Action, detached: the answer names the started Job, or the Ask that it waits on. */
export type RunAction = (
  cardId: CardId,
  action: CardAction,
  params: Readonly<Record<string, string | number>>,
  opts: Pick<CallOpOptions, "passkey" | "intent">,
) => Promise<PluginOpResult>;

export const httpRunAction: RunAction = (cardId, action, params, opts) =>
  callPluginOp(actionOp(action.name), { cardId, params, detach: true }, null, opts);

/** What the last scheduled run did: `ScheduleOutcome` of packages/edge/src/v3/kernel/schedules.ts. */
export type ScheduleOutcome =
  "started" | "failed" | "skipped:paused" | "skipped:unauthorized" | "skipped:offline" | "skipped:running";

/**
 * One row of `actions.schedules`: an Action of the card that starts on its own (a cron, a trigger or both), its next
 * run, its last one and its health.
 */
export interface ActionSchedule {
  readonly actionName: string;
  /** Null for an Action that only a trigger starts. */
  readonly schedule: string | null;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
  readonly lastJobId: string | null;
  /** A `ScheduleOutcome`; a newer Worker may send one that this map does not know. */
  readonly lastOutcome: string | null;
  /** Null until a run ended, and on an older Worker. `failing` holds until a run passes. */
  readonly lastStatus: "ok" | "failing" | null;
  readonly lastCheckedAt: number | null;
  /** 0 on an older Worker. */
  readonly consecutiveFailures: number;
  /** Why the last run failed, with no secret in it. */
  readonly lastError: string | null;
}

/** `actions.schedules` of a card; null when the Worker has no such op yet (an older Worker). */
export type ActionSchedulesSource = (cardId: CardId) => Promise<readonly ActionSchedule[] | null>;

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);

/** One row as the map reads it, or null when it has no Action name. Fields that an older Worker omits default. */
const scheduleOf = (value: unknown): ActionSchedule | null =>
  isRecord(value) && typeof value.actionName === "string"
    ? {
        actionName: value.actionName,
        schedule: textOrNull(value.schedule),
        nextRunAt: numberOrNull(value.nextRunAt),
        lastRunAt: numberOrNull(value.lastRunAt),
        lastJobId: textOrNull(value.lastJobId),
        lastOutcome: textOrNull(value.lastOutcome),
        lastStatus: value.lastStatus === "ok" || value.lastStatus === "failing" ? value.lastStatus : null,
        lastCheckedAt: numberOrNull(value.lastCheckedAt),
        consecutiveFailures: typeof value.consecutiveFailures === "number" ? value.consecutiveFailures : 0,
        lastError: textOrNull(value.lastError),
      }
    : null;

export const httpActionSchedules: ActionSchedulesSource = async (cardId) => {
  const result = await callPluginOp("actions.schedules", { cardId });
  // An older Worker answers `not-found` for an op that it does not have; a card that went answers the same.
  if (!result.ok && "error" in result && result.error.code === "not-found") return null;
  const data = pluginData(result);
  if (!isRecord(data) || !Array.isArray(data.schedules))
    throw new Error("actions.schedules sent an answer that the map cannot read.");
  return data.schedules.flatMap((row) => scheduleOf(row) ?? []);
};

const OUTCOME_TEXT: Readonly<Record<ScheduleOutcome, string>> = {
  started: "started",
  failed: "did not start",
  "skipped:paused": "skipped, kitshn was paused",
  "skipped:unauthorized": "skipped, whoever scheduled it lost access",
  "skipped:offline": "skipped, the machine was offline",
  "skipped:running": "skipped, previous run still active",
};

/** The last scheduled run of an Action in words, such as `started` or `skipped, the machine was offline`. */
export const outcomeText = (outcome: string): string =>
  Object.hasOwn(OUTCOME_TEXT, outcome) ? OUTCOME_TEXT[outcome as ScheduleOutcome] : outcome;

/** The notify policy of an Action in words; null for the default, which needs no word. */
export const notifyText = (notify: ActionNotify | null): string | null =>
  notify === "on-fail" ? "Notify on fail" : notify === "always" ? "Notify always" : null;
