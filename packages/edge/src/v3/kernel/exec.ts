// The exec ops (docs/v3/architecture.md sections 3 and 4): `exec.run`, `exec.ssh`, `exec.forward`,
// `action.<name>` (and its MCP form `action.run`), `ports.connect` and `jobs.*`. They are `call` ops of the kernel
// itself, declared in `@kitshn/core` (exec-ops.ts), and they pass the same rule, Pause and Ask lifecycle as every op.
// An op that moves bytes answers a Pass (passes.ts): the daemon runs a Job only from a spec that the Worker stored.
import { publicName } from "./shown-members.ts";
import { openerOf } from "./openers.ts";
import { buttonStopped, storeRequirements } from "./action-needs.ts";
import {
  type AskNames,
  askText,
  type AskText,
  ACTION_NAME,
  EVERYONE_MEMBER_ID,
  JOB_OUTPUT_MAX_BYTES,
  jobExecution,
  capabilityConfig,
  canonicalJson,
  withoutStamps,
  isPlaceCard,
  workloadDriver,
  WAIT_OUTPUT_MAX_BYTES,
  WAIT_TIMEOUT_MS,
  actionAfter,
  actionAsk,
  actionShowsAt,
  addressText,
  paramWords,
  said,
  actionOp,
  actionOpInput,
  DeployMetaSchema,
  type DeployMeta,
  askBinding,
  cardTarget,
  decodeExecOpInput,
  execOps,
  isExecOpName,
  showValue,
  type AskId,
  type Card,
  type CardId,
  type Execution,
  type ExecutionOrigin,
  type ExecOpInput,
  type Graph,
  type JobId,
  type Builds,
  type JobView,
  type Level,
  type MemberId,
  type Requirement,
  type RunsAt,
  machinePlace,
  openText,
  PLACE_EDGE_ID,
  afterOf,
  isRecord,
  lookMs,
  isTerminal,
  leavesOf,
  line,
  utcTime,
  NO_SCRIPT_NAME,
  SCRIPT_ASK,
  programName,
  programText,
  scriptLines,
  scriptProgram,
  type SshAgain,
  sshAgainSteps,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Option, Schema } from "effect";
import {
  RecipeActions,
  buildActionArgv,
  isCommandAction,
  isHttpAction,
  type ActionNotify,
  type CommandAction,
  type HttpAction,
  type RecipeAction,
} from "../../../../kitshn/src/v3/recipe.ts";
import {
  noSuchJob,
  type JobOutput,
  type JobSpec,
  type WaitResult,
} from "../../../../daemon/src/v3/protocol.ts";
import { ACTIVE_JOB_STATES, type JobKind } from "../db/schema.ts";
import * as store from "../db/store.ts";
import type { Found } from "../plugins/contract.ts";
import { RequirementSchema, requirementsText, type AskSpec } from "./asks.ts";
import { digest } from "../identity/session.ts";
import { computerOf, connectedAgain } from "./same-computer.ts";
import { checkView } from "./commit-checks.ts";
import { jobBuilds } from "./job-builds.ts";
import { checkUngated } from "./through-view.ts";
import { decodeOr } from "./decode.ts";
import { executionContext, neverStarted, runOfJob, type Broadcast } from "./events.ts";
import { httpActionGrants, runHttpCheck, type HttpActionRuntime } from "./http-action.ts";
import { cardTitle, loadGraph, nameOf } from "./graph.ts";
import { shownGraph } from "./shown-members.ts";
import { identitySwitchedOn } from "./identity-switch.ts";
import { limitedShare } from "./limited-share.ts";
import { notifyTargets } from "./parity.ts";
import { unattendedGraph } from "./unattended.ts";
import {
  OpFailure,
  PAUSED_MESSAGE,
  gate,
  type Allowed,
  pauseModeOf,
  refused,
  renderCardText,
  siteButtonRefusal,
  type Caller,
  type OpOutcome,
  asksNobody,
  severalOf,
  type PluginRun,
  withoutFields,
} from "./op.ts";
import { openLooks } from "./looks.ts";
import { approvalCovers, approvalStands } from "./standing.ts";
import { inputsOf, type Inputs } from "./ask-names.ts";
import { keyStays, keyUse, sshKeySays, terminalPage, type Terminal } from "./terminal-page.ts";
import { SSH_SIGN_OP, type SshIdentity } from "../../../../kitshn/src/ssh-agent.ts";
import { linkJob, requestCommand } from "./operation-requests.ts";
import { commandPage, httpPage, stillCovered, type ShownCommand } from "./command-page.ts";
import {
  preparePass,
  processEnv,
  sessionUrls,
  storePass,
  type PreparedPass,
  type Basis,
  OWN_SHARES,
  EXACT_INPUT_UPDATE,
  type Holds,
  type RedeemDeps,
  type SessionHosts,
} from "./passes.ts";
import { parsePublicKey } from "./ssh.ts";
import { seesCard } from "./stats.ts";
import { goesOn, openJobs, openWork, seesJob, type MachineUpdate } from "./waits.ts";

/** The card kind of the `ports` machine plugin, which `ports.connect` targets. */
export const PORT_KIND = "port";
/** K-638: `exec.ssh` dials sshd on this loopback port of the machine. */
export const SSH_PORT = 22;
/** An SSH user certificate of `exec.ssh` holds this long. */
export const SSH_CERT_TTL_MS = 5 * 60_000;
/** An SSH certificate starts this much before its signing, so a machine clock that runs a little behind takes it. */
const SSH_CLOCK_SKEW_MS = 60_000;
/** The input fields that each call sends anew, which an approval does not bind (K-1714). */
const PER_CALL_FIELDS = ["key", "sshPublicKey", "stdinByDefault"];

/** The call has to wait for approvals, and its client offers input only because it always does. */
class WithoutInput extends Error {}
/** The newest Jobs that `jobs.list` answers. */
export const JOBS_LIST_MAX = 50;

/** What the exec ops need from the Durable Object: the daemons, the stores and the SSH CA. */
export interface ExecRuntime extends SessionHosts, Pick<RedeemDeps, "inject" | "holds"> {
  /** Whether a daemon of the place is connected now. */
  readonly connected: (placeId: CardId) => boolean;
  /** `job-start`: resolves with the `result` data of the daemon (`WaitResult` with `wait`). */
  readonly startJob: (
    placeId: CardId,
    jobId: JobId,
    spec: JobSpec,
    wait: { readonly timeoutMs: number; readonly maxBytes: number } | null,
    startTimeoutMs?: number,
  ) => Promise<unknown>;
  readonly stopJob: (placeId: CardId, jobId: JobId) => Promise<unknown>;
  readonly jobOutput: (
    placeId: CardId,
    jobId: JobId,
    from: { readonly out: number; readonly err: number },
    maxBytes: number,
  ) => Promise<JobOutput>;
  /** K-638: the OS user of the daemon of a place, the only principal of `exec.ssh`; null when it reported none. */
  readonly osUser: (placeId: CardId) => string | null;
  /** What the SSH server of the machine needs before kitshn can log in there again, or null. */
  readonly sshAgain: (placeId: CardId) => SshAgain | null;
  /** Whether the machine checks an input before it starts a command (`speaksExactInput`). */
  readonly checksInput: (placeId: CardId) => boolean;
  /** Why the connected machine takes no script, or null. */
  readonly scriptProblem: (placeId: CardId) => string | null;
  /** Why the machine still runs an older version, or null. */
  readonly update: (placeId: CardId) => MachineUpdate | null;
  /** Closes what "Update now" names. False: the machine is offline. */
  readonly closeForUpdate: (placeId: CardId, jobIds: readonly JobId[]) => boolean;
  /** The SSH keys that a machine offers (`ssh-agent.identities`). */
  readonly sshKeys: (placeId: CardId, memberId: MemberId) => Promise<readonly SshIdentity[]>;
  /** Signs an SSH user certificate (ssh.ts); null when kitshn has no SSH CA (no KITSHN_STORES_KEY). */
  readonly sshCertificate: ((request: SshCertRequest) => Promise<string>) | null;
}

/** The machine may have acted already. Only its later report can settle this Job. */
export class UnconfirmedJobRequest extends Error {}

export interface SshCertRequest {
  /** The machine whose CA signs. No other one accepts it. */
  readonly placeId: CardId;
  readonly publicKey: string;
  readonly principal: string;
  readonly keyId: string;
  readonly validAfter: number;
  readonly validBefore: number;
}

/** Whether `name` is an exec op: a static one of `execOps`, or `action.<name>` of a card's Action. */
export const isExecOp = (name: string) =>
  isExecOpName(name) || (name.startsWith("action.") && ACTION_NAME.test(name.slice("action.".length)));

const invalid = (message: string) => new OpFailure("invalid", message);
const offline = (placeId: CardId) =>
  new OpFailure("offline", `The machine ${placeId} is offline, or its daemon is older than Sessions.`);

/** A card of an exec op that exists. Only its existence is checked: the kind, Actions and Jobs wait for `seenBy`. */
function existingCard(graph: Graph, cardId: CardId): Card {
  const card = graph.cards.get(cardId);
  if (card === undefined) throw new OpFailure("not-found", `No card ${cardId}.`);
  return card;
}

/**
 * Before the gate, a caller with no Wire on a card learns nothing more of it: not its kind, nor whether an Action or a
 * Job exists, nor the params of an Action. The gate still checks the level and the op of the call.
 */
function seenBy(sql: SqlStorage, graph: Graph, caller: Caller, call: Requirement, now: number): void {
  const cardId = call.targetId as CardId;
  if (seesCard(graph, caller.memberId, cardId, now)) return;
  // A share that waits for approvals shows the card too. The gate asks for them, at the level that the call needs.
  const any = { ...call, level: "view" } as const;
  const waits = limitedShare(sql, graph, caller.memberId, [any], now, call.op ?? "") !== null;
  // The gate checks the open look itself.
  const looks = () =>
    openLooks(sql, now).some(
      (look) =>
        !look.terminal &&
        look.caller === caller.memberId &&
        look.cardId === cardId &&
        look.ops.includes(call.op ?? ""),
    );
  if (waits && identitySwitchedOn(sql) && (!asksNobody(call.op ?? "", caller) || looks())) return;
  const limit = limitedShare(sql, graph, caller.memberId, [call], now, call.op ?? "");
  throw new OpFailure("refused", `Refused: ${limit ?? `you hold no Wire on ${cardId}.`}`);
}

/** The card of an exec op: it exists, the caller holds a Wire on it, and it is of the kind that the op targets. */
function targetCard(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  cardId: CardId,
  target: "place" | "port" | "any",
  level: Level,
  op: string,
  now: number,
): Card {
  const card = existingCard(graph, cardId);
  seenBy(sql, graph, caller, need(cardId, level, op), now);
  if (target === "place" && !isPlaceCard(card)) throw invalid(`Card ${cardId} is no machine.`);
  if (target === "port" && workloadDriver(card) !== "port")
    throw invalid(`Card ${cardId} is no port workload.`);
  return card;
}

/** The machine that runs a card: the card itself for a machine. */
function machineOf(card: Card): CardId {
  const placeId = machinePlace(card);
  if (placeId === null) throw invalid(`Card ${card.id} runs on no machine.`);
  return placeId;
}

const decodeActions = Schema.decodeUnknownOption(RecipeActions);

/** The Actions of a card (its `actions` capability), as a deploy or `actions.configure` wrote them; none without valid ones. */
export const actionsOf = (card: Pick<Card, "capabilities">): Readonly<Record<string, RecipeAction>> =>
  Option.match(decodeActions(capabilityConfig(card, "actions") ?? {}), {
    onNone: () => ({}),
    onSome: (actions) => actions,
  });

/**
 * The Action `name` of a card, as its deploy wrote it to the card. Only a Compose app runs an Action in a
 * service: `actions.configure` refuses one elsewhere, so this only catches an older or imported body.
 */
function actionOf(card: Card, name: string): RecipeAction {
  const action = actionsOf(card)[name];
  if (action === undefined) throw new OpFailure("not-found", `Card ${card.id} has no Action ${name}.`);
  if (action.service !== undefined && workloadDriver(card) !== "compose")
    throw invalid(`Card ${card.id} is no Compose app, so no Action runs in a service.`);
  return action;
}

/** The notify policy of a run: the caller's `notify` when it sends one, else the Action's own, else none. */
const notifyOf = (requested: boolean | undefined, own: ActionNotify | undefined): ActionNotify =>
  requested === undefined ? (own ?? "never") : requested ? "always" : "never";

const need = (cardId: CardId, level: Level, op: string): Requirement => ({
  ...cardTarget(cardId),
  level,
  op,
});

/** One `jobs` row as `jobs.list` and `jobs.get` answer it. Never the argv, the environment or the output. */
export const jobView = (graph: Graph, job: store.Job, builds?: Builds): JobView & { execution: Execution } =>
  ({
    jobId: job.id,
    execution: jobExecution(job),
    kind: job.kind,
    state: job.state,
    cardId: job.cardId,
    placeId: job.placeId,
    caller: job.caller,
    callerName: nameOf(graph, job.caller),
    summary: job.summary,
    exitCode: job.exitCode ?? null,
    signal: job.signal ?? null,
    createdAt: job.createdAt,
    endedAt: job.endedAt ?? null,
    deploy: deployOf(job.progress),
    ...(builds && { builds }),
  }) as JobView & { execution: Execution };

/** The release record that a deploy, rollback or restart Job keeps in `progress.deploy`, or null. */
export const deployOf = (progress: store.Json | null): DeployMeta | null => {
  if (typeof progress !== "object" || progress === null || Array.isArray(progress)) return null;
  const decoded = Schema.decodeUnknownOption(DeployMetaSchema)(
    (progress as Record<string, store.Json>)["deploy"],
  );
  return Option.isSome(decoded) ? decoded.value : null;
};

/** The live event of a Job. */
export const jobEvent = (job: store.Job): Broadcast => ({
  event: {
    type: "job.updated",
    jobId: job.id,
    state: job.state,
    cardId: job.cardId,
    kind: job.kind,
    progress: null,
  },
  to: { job },
});

/** The requirements that started a Job: its caller still needs them to attach to it. */
const StartRequirements = Schema.Struct({ requirements: Schema.Array(RequirementSchema) });
const startRequirements = (job: store.Job): readonly Requirement[] | null =>
  Option.match(Schema.decodeUnknownOption(StartRequirements)(job.progress), {
    onNone: () => null,
    onSome: (value) => value.requirements as readonly Requirement[],
  });

/** Cancels the delivery that a Job is the run of. False for any other Job, and for a run that ended. */
function stopRun(plugins: Pick<PluginRun, "events">, jobId: string, now: number): boolean {
  const run = runOfJob(jobId);
  const engine = plugins.events?.engine;
  return (
    run !== null &&
    engine?.leasedJob(jobId) === true &&
    engine.cancel(run.deliveryId, now, "Somebody stopped its Job.")
  );
}

/** Stop records intent only. The owner reports the exit or a lost process separately. */
export function requestJobStop(sql: SqlStorage, jobId: string): boolean {
  const job = store.getJob(sql, jobId);
  if (!job || (job.state !== "queued" && job.state !== "running") || jobExecution(job).state === "stopping")
    return false;
  store.putJob(sql, { ...job, progress: { ...(isRecord(job.progress) ? job.progress : {}), stopped: true } });
  return true;
}

/** A start that has no answer after this time gets none by itself: the machine starts a program within 15 seconds. */
export const START_SETTLED_MS = 60_000;
/** Whether the start of a Job has no answer, so nobody knows whether it runs. */
export const isUnanswered = (job: store.Job, now: number) =>
  job.state === "queued" && now - job.createdAt > START_SETTLED_MS;

/**
 * Ends a Job that never told whether it started. `why` says what kitshn knows. It says nothing yet about the health of
 * its Action: a run that starts at the same moment decides (`missedStarts` of the kernel).
 */
export function endUnheard(sql: SqlStorage, jobId: string, why: string, now: number): store.Job | null {
  const job = store.getJob(sql, jobId);
  if (job?.state !== "queued") return null;
  const progress = { ...(isRecord(job.progress) ? job.progress : {}), health: true, error: why };
  const summary = `${job.summary === null ? "" : `${job.summary}: `}${why}`.slice(0, 2000);
  const ended: store.Job = {
    ...job,
    state: isStopping(job) ? "canceled" : "lost",
    endedAt: now,
    progress,
    summary,
  };
  store.putJob(sql, ended);
  waitingForExit.get(sql)?.get(job.id)?.();
  return ended;
}
export const NEVER_CAME = "The machine never got it, so it did not run.";
export const OTHER_COMPUTER =
  "It went to the computer that this card had before, and nobody knows whether it ran there.";

/** Ends a Job that its machine does not run, as the machine answered to its stop. Null: it said something else. */
export function endUnknown(sql: SqlStorage, jobId: string, error: unknown, now: number): store.Job | null {
  if (!(error instanceof Error) || !error.message.includes(noSuchJob(jobId))) return null;
  const job = store.getJob(sql, jobId);
  if (job?.state === "running") return endJob(sql, jobId, "lost", now);
  // It can still be about to start.
  return job !== null && isUnanswered(job, now)
    ? endUnheard(sql, jobId, "The machine does not run it, and never said that it started.", now)
    : null;
}

/** The stops that wait for the answer of a machine. A restart of kitshn ends those calls too. */
const stopsOut = new Set<string>();

/** Sends the stop of a Job and keeps that its machine heard it. */
export async function sendJobStop(
  sql: SqlStorage,
  runtime: Pick<ExecRuntime, "stopJob">,
  placeId: CardId,
  jobId: JobId,
) {
  stopsOut.add(jobId);
  try {
    await runtime.stopJob(placeId, jobId);
  } finally {
    stopsOut.delete(jobId);
  }
  const job = store.getJob(sql, jobId);
  if (job && isRecord(job.progress) && jobExecution(job).state === "stopping")
    store.putJob(sql, { ...job, progress: { ...job.progress, stopHeard: true } });
}

const isStopping = (job: store.Job | null) => job !== null && jobExecution(job).state === "stopping";

/** Whether somebody stopped this Job, and no machine heard it and none will. */
export function stopGotLost(sql: SqlStorage, jobId: string): boolean {
  const job = store.getJob(sql, jobId);
  return (
    isStopping(job) && isRecord(job!.progress) && job!.progress["stopHeard"] !== true && !stopsOut.has(jobId)
  );
}

export function clearJobStop(sql: SqlStorage, jobId: string) {
  const job = store.getJob(sql, jobId);
  if (!job || !isRecord(job.progress) || jobExecution(job).state !== "stopping") return;
  const { stopped: _stopped, stopHeard: _heard, ...rest } = job.progress;
  store.putJob(sql, { ...job, progress: Object.keys(rest).length === 0 ? null : rest });
}

/**
 * The end of the process of a Job, as its row keeps it: `succeeded` for exit code 0, `canceled` when somebody stopped
 * it, however it ended, else `failed`; `lost` when its daemon lost it. Only an active row changes, so a late report
 * cannot rewrite an end. Returns the new row, or null when nothing changed.
 */
export function endJob(
  sql: SqlStorage,
  jobId: string,
  end: { readonly code: number | null; readonly signal: string | null } | "lost" | { readonly error: string },
  now: number,
): store.Job | null {
  const job = store.getJob(sql, jobId);
  if (job === null || !(ACTIVE_JOB_STATES as readonly string[]).includes(job.state)) return null;
  const unfinished = jobExecution(job).state === "stopping" ? "canceled" : "failed";
  const next: store.Job =
    end === "lost"
      ? { ...job, state: "lost", endedAt: now }
      : "error" in end
        ? { ...job, state: unfinished, summary: end.error.slice(0, 2000), endedAt: now }
        : {
            ...job,
            state: end.code === 0 ? "succeeded" : unfinished,
            exitCode: end.code,
            signal: end.signal,
            endedAt: now,
          };
  store.putJob(sql, next);
  waitingForExit.get(sql)?.get(job.id)?.();
  return next;
}

// Only a replacement waits for the exit. A restart drops the waiter and leaves the old Job as the schedule owner.
const waitingForExit = new WeakMap<SqlStorage, Map<string, () => void>>();
export async function observedExit(sql: SqlStorage, id: string, timeoutMs: number): Promise<boolean> {
  const active = () => {
    const job = store.getJob(sql, id);
    return job?.state === "queued" || job?.state === "running";
  };
  if (active()) {
    const waiters = waitingForExit.get(sql) ?? new Map<string, () => void>();
    waitingForExit.set(sql, waiters);
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        waiters.delete(id);
        resolve();
      };
      const timeout = setTimeout(finish, timeoutMs);
      waiters.set(id, finish);
    });
  }
  const job = store.getJob(sql, id);
  return !!job && job.state !== "lost" && job.state !== "running" && job.state !== "queued";
}

/** A Job that a daemon reports as running. Only a queued row changes. */
export function startedJob(sql: SqlStorage, jobId: string): store.Job | null {
  const job = store.getJob(sql, jobId);
  if (job === null || job.state !== "queued") return null;
  // It is confirmed now.
  const { unconfirmed: _unconfirmed, ...progress } = isRecord(job.progress) ? job.progress : {};
  const next: store.Job = {
    ...job,
    state: "running",
    progress: isRecord(job.progress) ? progress : job.progress,
  };
  store.putJob(sql, next);
  return next;
}

/** One exec call, after its decode and before the rule. */
interface Plan {
  /** The op that the rule checks and an Ask names: `exec.run`, `action.<name>`, `jobs.stop`... */
  readonly op: string;
  /** Empty for the caller of a Job on `jobs.get`, `jobs.output` and `jobs.stop`: they need no Wire. */
  readonly requirements: readonly Requirement[];
  /** What a view needs all the same, where its person needs nothing. */
  readonly ofView?: readonly Requirement[];
  readonly text: AskText;
  /** The input that an approval binds (K-1714). */
  readonly bound: unknown;
  /** The text that it binds, where the text of the page changes by itself. */
  readonly boundText?: string;
  /** Its `check` runs before anybody is asked, also where one person approves. */
  readonly checksFirst?: true;
  readonly read: boolean;
  readonly lowersAccess: boolean;
  /** K-1780: an approval starts the call, so its Ask keeps the call. */
  readonly runsOnApproval: { readonly placeId: CardId } | null;
  /** A command: the computer that would run it now. */
  readonly computer?: AskSpec["computer"];
  /** Where the command of an Action runs. An `http` Action has no such place. */
  readonly runsAt?: RunsAt;
  /** The stores that an Action reads: its own and those of the call. */
  readonly stores?: readonly string[];
  /** The spec of the Pass of a `session` call. */
  readonly session: JobSpec | null;
  /** Checks after the rule, before any write: the machine is connected, the SSH user is the daemon's. */
  readonly check: (asks?: true) => void;
  /** What the page of a request with several approvals says about it, or why nobody can approve it. */
  readonly found?: (readers: readonly MemberId[]) => Found;
  /** The title of that page, where the operation alone does not say enough. */
  readonly headline?: string;
  /** More of that page, which says by name only what everybody sees who approves. */
  readonly inputs?: Inputs | undefined;
  /** What an approved call opens for a while, where its card alone does not say it (`OpenLook.from`). */
  readonly from?: string;
  /** The writes of the call, in the transaction that uses its approval. */
  readonly write: (
    pass: PreparedPass | null,
    /** What it runs on. */
    basis: Basis,
  ) => void;
  /** The command, or the call of an `http` Action, and all that decides how it runs, as a page shows it. */
  readonly command?: (names: AskNames) => ShownCommand;
  /** After the write: what the call answers. It may wait for the daemon. */
  readonly finish: () => Promise<unknown>;
}

/**
 * The stored call of an Ask that an approval starts (K-1780): the op that the rule checks and the input that the
 * approval binds, as the Worker decoded it. No raw input, no raw variable, only store references.
 */
export interface ApprovedRun {
  readonly op: string;
  readonly input: unknown;
  readonly placeId: CardId;
  readonly passkey: boolean;
  readonly preview: boolean;
}

/** What kitshn starts by itself runs once, because it uses up its request. Another share has nothing to use up. */
export const ANOTHER_SHARE =
  "The one who asked has another share now, so the approvals do not count. They have to send it again.";

/** One exec call. Under approvals it gets only the input that somebody asked for, so the page warns only then. */
export async function runExec(...call: Parameters<typeof runOnce>): Promise<OpOutcome> {
  try {
    return await runOnce(...call);
  } catch (error) {
    if (!(error instanceof WithoutInput)) throw error;
    const [storage, caller, name, rawInput, ...rest] = call;
    if ((rawInput as ExecOpInput<"exec.run">).stdinByDefault === "refuse")
      throw invalid(
        "This command needs approvals, and then it gets no input by itself, so your file would be lost. Nobody was asked. Send the file with --stdin-file <path> instead of <.",
      );
    const outcome = await runOnce(storage, caller, name, { ...(rawInput as object), stdin: false }, ...rest);
    const { result } = outcome;
    return !result.ok && "askId" in result && "identityRequest" in result
      ? { ...outcome, result: { ...result, withoutInput: true } }
      : outcome;
  }
}

/**
 * Runs one exec op. With `approved`, `ask.answer` starts the detached Job of an approved Ask (K-1780): the Ask is decided
 * and used already, so only a refusal of the rule, or a call that no longer gives the binding of the Ask, stops it.
 */
async function runOnce(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
  approved: {
    readonly askId: AskId;
    readonly argsHash: string;
    readonly recheck?: (graph: Graph) => void;
  } | null = null,
): Promise<OpOutcome> {
  const sql = storage.sql;
  const offered =
    isRecord(rawInput) && rawInput["stdinByDefault"] !== undefined && rawInput["stdin"] === true;
  const plan =
    name === "exec.ssh_key"
      ? await sshKeyPlan(sql, caller, rawInput, now, plugins)
      : planOf(sql, loadGraph(sql), caller, name, rawInput, now, plugins);
  if (plan.session !== null) openerOf(caller);
  // Each call sends its own Session key and SSH key: the Pass binds them, the approval does not.
  const bound = withoutFields(plan.bound, PER_CALL_FIELDS);
  const [pass, hash] = await Promise.all([
    plan.session === null ? null : preparePass(plan.session),
    askBinding(plugins.askKey, plan.boundText ?? plan.text.text, bound),
  ]);
  const command = approved === null ? plugins.command : undefined;
  const replay = command?.replay();
  if (replay) return replay;
  // No await from here to the write: the rule, the approval and the rows see one graph.
  const graph = loadGraph(sql);
  const paused = pauseModeOf(sql) !== "off";
  if (paused && !plan.read && !plan.lowersAccess) throw new OpFailure("paused", PAUSED_MESSAGE);
  let gated: Allowed | null = null;
  // A call with no requirement skips `gate`, so a site button checks its scope here.
  if (plan.requirements.length === 0) {
    const scoped = siteButtonRefusal(graph, caller, null, now);
    if (scoped !== null) throw scoped;
    checkUngated(graph, caller, plan.op, plan.ofView ?? [], now, plan.read ? "only looks" : undefined);
  }
  if (approved !== null) {
    approved.recheck?.(graph);
    // The text or the input changed since the Ask: a card title, the body of an Action, or the stored call itself.
    if (hash !== approved.argsHash) throw refused({ reason: "request-closed", state: "stale" });
    const request = { caller: caller.memberId, passkey: caller.passkey, requirements: plan.requirements };
    if (plan.requirements.length > 0 && evaluateRule(graph, request, now).verdict === "refuse")
      throw refused({ reason: "asker-lost-access" });
  } else if (plan.requirements.length > 0) {
    const run =
      plan.runsOnApproval === null
        ? undefined
        : {
            op: plan.op,
            input: bound,
            placeId: plan.runsOnApproval.placeId,
            passkey: caller.passkey,
            preview: caller.preview,
          };
    const several = severalOf(sql, plan.op, graph, caller, plugins);
    const after = afterOf<never>(
      isExecOpName(plan.op) ? execOps[plan.op].after : actionAfter,
      bound as never,
    );
    const inputs = inputsOf(
      isExecOpName(plan.op)
        ? execOps[plan.op]
        : { shows: actionShowsAt(plan.runsAt ?? null, plan.stores), ask: actionAsk },
      bound,
    );
    /** Several people approve a terminal for an hour, and their page says what it can reach. */
    const page = {
      ...(isTerminal(plan.op) ? { after: { ...after, access: { ms: lookMs(plan.op) } } } : {}),
      ...(plan.headline === undefined ? {} : { headline: plan.headline }),
      ...(plan.inputs
        ? { inputs: ((...of) => [...inputs(of[0], of[1]), ...plan.inputs!(...of)]) satisfies Inputs }
        : {}),
    };
    const answer = gate(
      storage,
      graph,
      caller,
      {
        op: plan.op,
        ...plan.text,
        hash,
        requirements: plan.requirements,
        after,
        inputs,
        ...(run === undefined ? {} : { run }),
        ...(plan.computer === undefined ? {} : { computer: plan.computer }),
        ...(plan.command === undefined ? {} : { command: plan.command }),
        ...(plan.checksFirst ? { beforeAsk: () => plan.check(true) } : {}),
      },
      paused,
      now,
      // A private Session binds its per-call key in the Pass, outside the Ask.
      plan.session === null ? command : undefined,
      several &&
        ((call, rule) => {
          const combined = plugins.identityRequest?.enabled() || plugins.combined?.();
          if (offered && combined) throw new WithoutInput();
          return several({ ...call, ...page, finds: plan.found, beforeAsk: () => plan.check(true) }, rule);
        }),
    );
    if (answer.kind === "ask") return answer.outcome;
    gated = answer;
  }
  plan.check();
  const askId = approved?.askId ?? (gated?.approval?.id as AskId | undefined);
  const basis: Basis = askId
    ? { kind: "ask", id: askId }
    : gated?.id
      ? { kind: "request", id: gated.id }
      : OWN_SHARES;
  if (caller.onlyOn !== undefined) {
    if (gated?.id !== caller.onlyOn) throw new OpFailure("refused", ANOTHER_SHARE);
    if (caller.current?.() === false) throw refused({ reason: "request-closed", state: "expired" });
  }
  const endsAt = storage.transactionSync(() => {
    gated?.use(now);
    command?.dispatch(gated?.id ?? undefined);
    plan.write(pass, basis);
    return basis.kind === "request" && isTerminal(plan.op)
      ? plugins.combined!()!.openLook(basis.id, plan.from)
      : null;
  });
  // "Who has access" names a terminal from now on.
  const events: OpOutcome["events"] =
    endsAt === null ? [] : [{ event: { type: "graph.changed", changeId: null }, to: "all" }];
  try {
    const data = await plan.finish();
    return { result: { ok: true, data: endsAt === null ? data : { ...(data as object), endsAt } }, events };
  } catch (error) {
    if (endsAt !== null) {
      console.error("v3 approved terminal not opened", error);
      const why = error instanceof OpFailure ? `${error.message.replace(/\.?$/, ".")} ` : "";
      const message = `${why}Nothing opened. The approvals count until ${utcTime(endsAt)}, so try the same command again.`;
      return { result: { ok: false, error: { code: "internal", message } }, events };
    }
    if (error instanceof UnconfirmedJobRequest) {
      const failure = { code: "internal", message: error.message, unconfirmed: true } as const;
      return { result: { ok: false, error: failure }, events: [] };
    }
    const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : null;
    if (
      basis.kind === "request" &&
      requestCommand(sql, basis.id).ran === "refused" &&
      error instanceof Error &&
      code
    )
      throw new OpFailure(
        code as OpFailure["code"],
        `${error.message.replace(/\.?$/, ".")} It did not start, and its approvals are used. The next call asks again.`,
      );
    throw error;
  }
}

/** Waits for the daemon; an error of its own answer becomes a refusal that names it. */
async function fromDaemon<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof OpFailure || error instanceof UnconfirmedJobRequest) throw error;
    throw new OpFailure("internal", error instanceof Error ? error.message : String(error));
  }
}

/** The exec ops on a kitshn that takes no machines: only an `http` Action runs there. */
const noMachines = (name: string) =>
  new OpFailure("not-found", `No op ${name}: this kitshn takes no machines.`);

/** A login and a signature are two things to give away, so the title of the page says which one it is. */
const KEY_FOR = {
  "ssh-auth": {
    title: "Log in elsewhere with an SSH key",
    ask: { text: "log in elsewhere with an SSH key of {card}" },
  },
  sshsig: { title: "Sign with an SSH key", ask: { text: "sign with an SSH key of {card}" } },
};
/**
 * One SSH key of a machine, for one purpose. The machine names the key for the page, and the caller learns of it only
 * after the approvals, or with a share that lets them sign already.
 */
async function sshKeyPlan(
  sql: SqlStorage,
  caller: Caller,
  rawInput: unknown,
  now: number,
  plugins: Pick<PluginRun, "exec" | "combined">,
): Promise<Plan> {
  const { exec: runtime } = plugins;
  if (runtime === undefined) throw noMachines("exec.ssh_key");
  const input = decodeOr(() => decodeExecOpInput("exec.ssh_key", rawInput));
  const graph = loadGraph(sql);
  const card = targetCard(sql, graph, caller, input.cardId, "place", "control", SSH_SIGN_OP, now);
  const requirements = [need(card.id, "control", SSH_SIGN_OP)];
  // Only for somebody whom the rule or the approvals can let through, so nobody else learns whether there are keys.
  const asker = { caller: caller.memberId, passkey: caller.passkey, requirements };
  const may =
    evaluateRule(graph, asker, now).verdict !== "refuse" ||
    plugins.combined?.()?.readers(caller.memberId, requirements) != null;
  const keys = may && runtime.connected(card.id) ? await runtime.sshKeys(card.id, caller.memberId) : [];
  const named = keys.filter(({ fingerprint }) => !input.fingerprint || fingerprint === input.fingerprint);
  const key = named.length === 1 ? named[0] : undefined;
  const shows = "Its owner sees them with kitshn ssh-agent list --target <machine>";
  const problem = !runtime.connected(card.id)
    ? "This machine is offline, so nobody was asked. Try again when it is back."
    : key
      ? null
      : named.length > 1
        ? `This machine offers several SSH keys. Name the right one with --key <fingerprint>. ${shows}.`
        : input.fingerprint
          ? `This machine offers no SSH key with this fingerprint. ${shows}. A key with a certificate has another one there than in ssh-add -l.`
          : "This machine offers no SSH key.";
  const check = (asks?: true) => {
    // `kitshn ssh-agent` stops on `invalid`. Whoever signs without approvals needs no single key, and goes on.
    if (asks && problem) throw invalid(problem);
    if (!runtime.connected(card.id)) throw offline(card.id);
    if (problem) throw new OpFailure("not-found", problem);
  };
  const { cardId, purpose } = input;
  return {
    op: "exec.ssh_key",
    requirements,
    text: renderCardText(KEY_FOR[purpose].ask, input, {}, graph, card.id),
    headline: KEY_FOR[purpose].title,
    bound: { cardId, purpose, fingerprint: key?.fingerprint ?? null },
    read: false,
    lowersAccess: false,
    runsOnApproval: null,
    session: null,
    check,
    found: () => (
      check(true),
      sshKeySays(publicName(graph, caller.memberId), cardTitle(card), purpose, key!)
    ),
    from: keyUse(purpose, key?.fingerprint ?? ""),
    write: () => {},
    finish: () => Promise.resolve(key),
  };
}

/** A script of a call: `words` is its command, with `word` where the script stands. */
function scriptCall({
  text,
  name = NO_SCRIPT_NAME,
  args = [],
}: NonNullable<ExecOpInput<"exec.run">["script"]>) {
  const program = scriptProgram(text);
  const count = scriptLines(text).length;
  return {
    text,
    name,
    at: program.length,
    // Never the name of a program alone, which can stand for something else, such as a copy of files.
    summary: `script with ${programName(program)}`,
    words: (word: string) => [...program, word, ...args],
    says: {
      lines: count === 1 ? "1 line" : `${count} lines`,
      program: showValue(program),
      args: args.length === 0 ? "" : showValue(args),
      name,
      script: programText(text),
    },
  };
}

function planOf(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: Pick<PluginRun, "exec" | "events" | "httpActions" | "publish">,
): Plan {
  const { publish } = plugins;
  if (name.startsWith("action.")) return actionPlan(sql, graph, caller, name, rawInput, now, plugins);
  // A kitshn with no machines still lists the Jobs of its `http` Actions.
  const machines = (): ExecRuntime => {
    if (plugins.exec === undefined) throw noMachines(name);
    return plugins.exec;
  };
  // The key has a plan of its own (`sshKeyPlan`).
  if (!isExecOpName(name) || name === "action.run" || name === "exec.ssh_key")
    throw new OpFailure("not-found", `No op ${name}.`);
  const op = name;
  const def = execOps[op];
  const textOf = (
    input: unknown,
    card: Card,
    requirements: readonly Requirement[],
    context: Readonly<Record<string, string>> = {},
  ): AskText =>
    def.ask === undefined
      ? askText(requirementsText(op, requirements), [])
      : renderCardText(def.ask, input, context, graph, card.id);
  switch (op) {
    case "exec.run": {
      const runtime = machines();
      const input = decodeOr(() => decodeExecOpInput("exec.run", rawInput));
      const card = targetCard(sql, graph, caller, input.cardId, "place", def.level, op, now);
      const requirements = [need(card.id, def.level, op), ...storeRequirements(graph, input.secrets)];
      const script = input.script === undefined ? null : scriptCall(input.script);
      // Before anybody is asked. An offline machine is refused later, by its own reason.
      const problem = script && runtime.connected(card.id) ? runtime.scriptProblem(card.id) : null;
      if (problem) throw invalid(problem);
      const argv = script?.words(script.text) ?? input.argv ?? [];
      const variables = Object.keys(input.env).sort();
      const envNames = variables.join(" ");
      return launchPlan({
        sql,
        caller,
        kind: "exec.run",
        op,
        card,
        placeId: card.id,
        spec: {
          kind: "run",
          argv: script?.words(script.name) ?? argv,
          ...(script ? { script: { at: script.at, text: script.text } } : {}),
          cwd: input.cwd,
          env: { ...input.env },
          tty: false,
          stdin: input.stdin,
          ...(input.input ? { input: input.input } : {}),
        },
        options: input,
        requirements,
        // A7: the Ask names each variable, never its value.
        text: script
          ? renderCardText(SCRIPT_ASK, input, { ...script.says, envNames }, graph, card.id)
          : textOf(input, card, requirements, {
              envNames,
              // Describe the executable the machine will receive, including the wrapper used by run --sync.
              ...((argv[0] === "/bin/sh" || argv[0] === "sh") && argv[1] === "-c"
                ? { argv: "the shell " + showValue(argv) }
                : {}),
            }),
        bound: input,
        command: commandPage(sql, argv, variables, input, {
          machine: card.id,
          ...(script ? { script } : {}),
          user: runtime.osUser(card.id),
          folder: input.cwd,
          home: "the home folder",
          app: null,
          notify: notifyOf(input.notify, undefined),
        }),
        summary: script?.summary ?? argv[0] ?? op,
        now,
        runtime,
        publish,
      });
    }
    case "exec.ssh":
    case "exec.forward":
    case "ports.connect": {
      const runtime = machines();
      const input = decodeOr(() => decodeExecOpInput(op, rawInput));
      const card = targetCard(
        sql,
        graph,
        caller,
        input.cardId,
        def.target === "any" || def.target === "app" ? "any" : def.target,
        def.level,
        op,
        now,
      );
      const placeId = machineOf(card);
      const requirements = [need(card.id, def.level, op)];
      let bound: unknown = input;
      let spec: JobSpec;
      let summary: string;
      let check = () => {};
      let extra = async (_jobId: JobId): Promise<Record<string, unknown>> => ({});
      const page = (to: Parameters<typeof terminalPage>[3]) =>
        terminalPage(graph, caller.memberId, graph.cards.get(placeId) ?? card, to);
      let terminal: Terminal;
      if (op === "exec.ssh") {
        const requested = input as ExecOpInput<"exec.ssh">;
        // Before the rule, so nobody approves a call that can only fail. The Ask text and the binding take the user
        // that the call gets, so the approver sees the user that the approval binds when the call names none.
        const ssh = { ...requested, user: sshUser(runtime, placeId, requested) };
        bound = ssh;
        spec = { kind: "ssh", ports: [SSH_PORT] };
        summary = `ssh as ${ssh.user}`;
        terminal = page({ user: ssh.user });
        check = () => void sshUser(runtime, placeId, ssh);
        extra = async (jobId) => ({
          cert: await sshCertificate(runtime, placeId, ssh, jobId, now),
          user: ssh.user,
        });
      } else if (op === "exec.forward") {
        const port = (input as ExecOpInput<"exec.forward">).port;
        spec = { kind: "forward", ports: [port] };
        terminal = page({ port });
        summary = `port ${port}`;
      } else {
        const port = capabilityConfig(card, "workload")?.["port"];
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
          throw invalid(`The port card ${card.id} names no port.`);
        spec = { kind: "connect", ports: [port] };
        terminal = page({ port });
        summary = `port ${port}`;
      }
      return sessionPlan({
        sql,
        caller,
        op,
        kind: op,
        card,
        placeId,
        spec,
        requirements,
        text: textOf(bound, card, requirements),
        terminal,
        bound,
        summary,
        keyThumbprint: input.key,
        job: null,
        check,
        extra,
        now,
        runtime,
        publish,
      });
    }
    case "place.update": {
      const runtime = machines();
      const input = decodeOr(() => decodeExecOpInput(op, rawInput));
      const card = targetCard(sql, graph, caller, input.cardId, "place", def.level, op, now);
      const requirements = [need(card.id, def.level, op)];
      // Only what the machine itself calls open now: the caller names no other Job, and closes nothing that they did
      // not read about. What ended meanwhile needs no close.
      const asked = () =>
        openJobs(sql, card.id, runtime.update(card.id)?.open ?? []).filter(({ jobId }) =>
          input.jobIds.includes(jobId as JobId),
        );
      const closing = () => asked().filter(({ job }) => !goesOn(job));
      const work = closing();
      // No name of a person: whoever approves may not see their work. What the caller cannot see only counts.
      const named = work.flatMap(({ jobId, job, follows }) =>
        job !== null && seesJob(graph, caller.memberId, job, now)
          ? [{ jobId, what: openWork(job, follows), who: null }]
          : [],
      );
      // A Job that the machine does not call open yet can be open once somebody approved, so it counts too.
      const listed = work.length + input.jobIds.length - asked().length;
      const said =
        listed === 0
          ? "what is open"
          : named.length === listed
            ? openText({ count: named.length, open: named })
            : `${listed} open ${listed === 1 ? "thing" : "things"}`;
      let jobIds: JobId[] = [];
      let marked: JobId[] = [];
      return {
        op,
        requirements,
        text: textOf(input, card, requirements, { work: said }),
        // The approvals go on while something of it closes by itself. They hold its exact Jobs.
        boundText: textOf(input, card, requirements, { work: "what is open" }).text,
        headline: "Start the waiting update now",
        checksFirst: true,
        bound: input,
        read: false,
        lowersAccess: false,
        runsOnApproval: null,
        session: null,
        check: () => {
          if (!runtime.connected(card.id)) throw offline(card.id);
          const why = runtime.update(card.id)?.why;
          if (why === "unsaid") throw invalid("This machine is too old to say what its update waits for.");
          if (why === undefined || why === "failed") throw invalid("No update waits on this machine.");
          if (closing().length === 0 && asked().length > 0)
            throw invalid("Only a deploy runs there. It goes on, and the update starts by itself after it.");
        },
        write: () => {
          const sent = closing();
          jobIds = sent.map(({ jobId }) => jobId as JobId);
          // A command that this ends was stopped. It did not fail. Only a Job of this machine gets that mark.
          marked = sent.flatMap(({ job, follows }) =>
            job !== null && !follows && (stopRun(plugins, job.id, now) || requestJobStop(sql, job.id))
              ? [job.id as JobId]
              : [],
          );
        },
        finish: async () => {
          if (jobIds.length > 0 && !runtime.closeForUpdate(card.id, jobIds)) {
            for (const jobId of marked) if (runOfJob(jobId) === null) clearJobStop(sql, jobId);
            throw offline(card.id);
          }
          return { closed: jobIds.length };
        },
      };
    }
    case "jobs.list":
    case "jobs.get": {
      const input = decodeOr(() => decodeExecOpInput(op, rawInput));
      // As `actions.schedules`: the Jobs of a card are not for the public, even of a public card.
      if (caller.memberId === EVERYONE_MEMBER_ID)
        throw new OpFailure("refused", "Sign in to read the Jobs of a card.");
      const jobId = "jobId" in input ? input.jobId : null;
      const found = jobId === null ? null : store.getJob(sql, jobId);
      // The caller of a Job may follow it with no Wire (`jobs.output`), so they also read how it ended.
      const own = found !== null && found.cardId === input.cardId && found.caller === caller.memberId;
      const card = own
        ? existingCard(graph, input.cardId)
        : targetCard(sql, graph, caller, input.cardId, "any", def.level, op, now);
      const needed = [need(card.id, def.level, op)];
      return {
        op,
        requirements: own ? [] : needed,
        ofView: needed,
        text: askText(requirementsText(op, needed), []),
        bound: input,
        read: true,
        lowersAccess: false,
        runsOnApproval: null,
        session: null,
        check: () => {},
        write: () => {},
        finish: async () => {
          const map = loadGraph(sql);
          const at = Date.now();
          const shown = shownGraph(map, caller.memberId, at);
          const buildsOf = jobBuilds(map, caller.memberId, at);
          if (jobId === null) {
            const ids = sql
              .exec<{ id: string }>(
                "SELECT id FROM jobs WHERE card_id = ? ORDER BY created_at DESC, id LIMIT ?",
                card.id,
                JOBS_LIST_MAX,
              )
              .toArray();
            return {
              jobs: ids.flatMap(({ id }) => {
                const job = store.getJob(sql, id);
                return job === null ? [] : [jobView(shown, job, buildsOf(job).builds)];
              }),
            };
          }
          const job = store.getJob(sql, jobId);
          if (job === null || job.cardId !== card.id)
            throw new OpFailure("not-found", `Card ${card.id} has no Job ${jobId}.`);
          return jobView(shown, job, buildsOf(job).builds);
        },
      };
    }
    case "jobs.output":
    case "jobs.stop":
    case "jobs.attach": {
      const input = decodeOr(() => decodeExecOpInput(op, rawInput));
      const card = existingCard(graph, input.cardId);
      const found = store.getJob(sql, input.jobId);
      const job = found !== null && found.cardId === card.id ? found : null;
      // The caller of a Job reaches it with no Wire; anyone else holds one before the Job shows.
      if (job === null || job.caller !== caller.memberId || caller.memberId === EVERYONE_MEMBER_ID)
        seenBy(sql, graph, caller, need(card.id, def.level, op), now);
      if (job === null) throw new OpFailure("not-found", `Card ${card.id} has no Job ${input.jobId}.`);
      if (job.placeId === null) throw invalid(`The Job ${job.id} runs on no machine.`);
      if (job.placeId === PLACE_EDGE_ID) {
        // An `http` Action: the call ended inside the Worker, and its summary is all of its output. A run of GitHub
        // Actions keeps its log there, and a stop cancels it there.
        const run = runOfJob(job.id);
        const check = run === null ? null : checkView(sql, run.deliveryId, run.attempt);
        if (op === "jobs.attach" || (op === "jobs.stop" && check === null))
          throw invalid(`The Job ${job.id} ran in kitshn itself: it has no process.`);
        const requirements: readonly Requirement[] =
          job.caller === caller.memberId && caller.memberId !== EVERYONE_MEMBER_ID
            ? []
            : [need(card.id, def.level, op)];
        const from = op === "jobs.output" ? (input as ExecOpInput<"jobs.output">).from : 0;
        const read = typeof from === "number" ? from : from.out;
        const out = check === null || read > 0 ? "" : `${check.title}\n${check.url ?? ""}\n`;
        return {
          op,
          requirements,
          ofView: [need(card.id, def.level, op)],
          text: textOf(input, card, [need(card.id, def.level, op)]),
          bound: input,
          read: op === "jobs.output",
          lowersAccess: op === "jobs.stop",
          runsOnApproval: null,
          session: null,
          check: () => {},
          ...(op === "jobs.stop"
            ? { found: (readers: readonly MemberId[]) => stopSays(graph, job, readers, now) }
            : {}),
          write: () => {
            if (op === "jobs.stop") stopRun(plugins, job.id, now);
          },
          finish: async () =>
            op === "jobs.stop"
              ? {}
              : { out, err: "", next: { out: read + out.length, err: 0 }, done: job.endedAt !== null },
        };
      }
      const runtime = machines();
      const placeId = job.placeId as CardId;
      const jobId = job.id as JobId;
      // Every visitor with no login is `everyone`, so none of them owns a Job that `everyone` started.
      const own = job.caller === caller.memberId && caller.memberId !== EVERYONE_MEMBER_ID;
      // The caller of a Job reads and stops it with no Wire (a detached Job outlives its Wire). An attach opens a
      // Session, so its caller still needs what started the Job, and a revoked Wire blocks it (plan section 9).
      const requirements: readonly Requirement[] = !own
        ? [need(card.id, def.level, op)]
        : op === "jobs.attach"
          ? (startRequirements(job) ?? [need(card.id, def.level, op)])
          : [];
      const text = textOf(
        input,
        card,
        requirements.length > 0 ? requirements : [need(card.id, def.level, op)],
      );
      if (op === "jobs.attach") {
        if (job.state !== "running")
          throw invalid(`The Job ${job.id} is ${job.state}: nothing attaches to it.`);
        return sessionPlan({
          sql,
          caller,
          op,
          kind: job.kind,
          card,
          placeId,
          spec: { kind: "attach", jobId },
          terminal: terminalPage(graph, caller.memberId, card, {
            job(readers) {
              // The other kinds are connections, or run in kitshn.
              if (job.kind !== "exec.run" && job.kind !== "action")
                throw invalid(`The Job ${job.id} has no output that somebody could follow.`);
              return allRead(graph, readers, job, now) ? (job.summary ?? job.kind) : null;
            },
            id: job.id,
          }),
          requirements,
          text,
          bound: input,
          summary: job.summary ?? op,
          keyThumbprint: (input as ExecOpInput<"jobs.attach">).key,
          job,
          check: () => {},
          extra: async () => ({}),
          now,
          runtime,
          publish,
        });
      }
      // The machine keeps no log of a program that never started, and kitshn knows why it did not.
      const never = job.endedAt == null ? null : neverStarted(job);
      let sendStop = false;
      let first = false;
      // A run stops in kitshn first, so no other machine starts it, and its own machine hears it also after a cut.
      const run = runOfJob(jobId);
      return {
        op,
        requirements,
        ofView: [need(card.id, def.level, op)],
        text,
        bound: input,
        read: op === "jobs.output",
        lowersAccess: op === "jobs.stop",
        runsOnApproval: null,
        session: null,
        check: () => {
          if (never !== null && op === "jobs.output") return;
          if (!runtime.connected(placeId) && (op !== "jobs.stop" || run === null)) throw offline(placeId);
          if (op === "jobs.stop" && goesOn(job) && ACTIVE_JOB_STATES.some((state) => state === job.state))
            throw invalid(
              "A deploy does not stop, because its app could stay half replaced. Wait for its end.",
            );
        },
        ...(op === "jobs.stop"
          ? { found: (readers: readonly MemberId[]) => stopSays(graph, job, readers, now) }
          : {}),
        write: () => {
          if (op !== "jobs.stop") return;
          first = stopRun(plugins, jobId, now) || requestJobStop(sql, jobId);
          // The machine may not have heard the last one, and only the person knows that they want it once more.
          sendStop = first || isStopping(store.getJob(sql, jobId));
        },
        finish: async () => {
          if (op === "jobs.stop") {
            if (!sendStop) return {};
            try {
              await fromDaemon(() => sendJobStop(sql, runtime, placeId, jobId));
            } catch (error) {
              // The machine also learns it at its next heartbeat.
              if (run !== null) return {};
              // Its start or its end was never reported, and the machine does not know it.
              const ended = endUnknown(sql, jobId, error, Date.now());
              if (ended !== null) {
                publish([jobEvent(ended)]);
                return {};
              }
              if (first && !(error instanceof UnconfirmedJobRequest)) clearJobStop(sql, jobId);
              throw error;
            }
            return {};
          }
          const from = (input as ExecOpInput<"jobs.output">).from;
          if (never !== null) {
            const err = from.err > 0 ? "" : `kitshn: The program never started. ${never}\n`;
            return {
              out: "",
              err,
              next: { out: from.out, err: from.err + new TextEncoder().encode(err).length },
              done: true,
            };
          }
          const output = await fromDaemon(() =>
            runtime.jobOutput(placeId, jobId, from, JOB_OUTPUT_MAX_BYTES),
          );
          return { out: output.out, err: output.err, next: output.next, done: output.done };
        },
      };
    }
  }
}

/**
 * `action.<name>` and `action.run`: the argv (or the call of an `http` Action) comes from the card body, and the caller
 * sends only params.
 */
function actionPlan(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  name: string,
  rawInput: unknown,
  now: number,
  plugins: Pick<PluginRun, "exec" | "httpActions" | "publish">,
): Plan {
  const { publish } = plugins;
  const staticForm = name === "action.run";
  if (
    isRecord(rawInput) &&
    ["body", "destination", "definitionRevision", "expectedRevision"].some((field) =>
      Object.hasOwn(rawInput, field),
    )
  )
    throw invalid("This Action route cannot accept a structured edit.");
  // A2: an Action gets variables only from its stores. Decoding would drop the field without a word.
  if (isRecord(rawInput) && Object.hasOwn(rawInput, "env"))
    throw invalid("An Action takes no env: put the variables in a store and name it in secrets.");
  const decoded = decodeOr(() =>
    staticForm
      ? decodeExecOpInput("action.run", rawInput)
      : { ...Schema.decodeUnknownSync(actionOpInput)(rawInput), action: name.slice("action.".length) },
  );
  // `action.run` and `action.<name>` are one call: the rule, the Ask and the binding see `action.<name>`.
  const { action: actionName, ...requested } = decoded;
  const op = actionOp(actionName);
  // The level of the Action shows only to a caller who sees the card, so the highest level stands in for it.
  const card = targetCard(sql, graph, caller, requested.cardId, "any", "control", op, now);
  const action = actionOf(card, actionName);
  if (isHttpAction(action)) {
    if (plugins.httpActions === undefined) throw noMachines(name);
    return httpActionPlan(sql, graph, caller, card, actionName, action, requested, now, {
      runtime: plugins.httpActions,
      publish,
    });
  }
  const runtime = plugins.exec;
  if (runtime === undefined) throw noMachines(name);
  if (!isCommandAction(action)) throw invalid(`The Action ${actionName} of ${card.id} has no run.`);
  const built = buildActionArgv(action, requested.params);
  if (!built.ok) throw invalid(built.error);
  if (workloadDriver(card) === "service" && requested.cwd !== null && requested.cwd !== action.cwd)
    throw invalid("Set cwd in the service Action definition or omit it to use the service directory.");
  // The caller needs `use` on the Action's own stores too: an interactive run never borrows `grantedBy`.
  const input = {
    ...requested,
    cwd: action.cwd ?? requested.cwd,
    secrets: [...new Set([...(action.secrets ?? []), ...requested.secrets])],
  };
  const requirements = [need(card.id, action.level, op), ...storeRequirements(graph, input.secrets)];
  const params = Object.keys(requested.params).length === 0 ? null : said`${paramWords(requested.params)}`;
  const words = {
    action: showValue(actionName),
    ...(params === null ? {} : { params: params.text }),
    argv: showValue(built.argv),
  };
  const text = renderCardText(actionAsk, input, words, graph, card.id);
  const runsAt = {
    service: action.service ?? null,
    supervised: workloadDriver(card) === "service",
    cwd: input.cwd,
  };
  const plan = launchPlan({
    sql,
    caller,
    kind: "action",
    op,
    card,
    placeId: machineOf(card),
    spec: {
      kind: "action",
      cardId: card.id,
      service: runsAt.service,
      ...(runsAt.supervised ? { supervised: true } : {}),
      ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
      argv: [...built.argv],
      cwd: runsAt.cwd,
      env: {},
      tty: false,
      stdin: input.stdin,
      ...(input.input ? { input: input.input } : {}),
    },
    options: input,
    notify: notifyOf(requested.notify, action.notify),
    requirements,
    text,
    bound: requested,
    command: commandPage(sql, built.argv, [], input, {
      machine: machineOf(card),
      user: runsAt.service === null ? runtime.osUser(machineOf(card)) : "the one that the service sets",
      service: runsAt.service,
      folder: runsAt.cwd,
      home:
        runsAt.service !== null
          ? "the one that the service sets"
          : runsAt.supervised
            ? "the folder of the app"
            : "the home folder",
      // A command in a running app sees what the app sees.
      inherits: runsAt.service !== null || runsAt.supervised,
      app: card.id,
      action: { name: actionName, title: action.title },
      limit: action.timeoutMs,
      notify: notifyOf(requested.notify, action.notify),
    }),
    summary: op,
    actionName,
    now,
    runtime,
    publish,
  });
  // It rests on the right of its service, so each press looks at that again.
  const check: typeof plan.check = (asks) => {
    const fresh = loadGraph(sql);
    const why = buttonStopped(fresh, fresh.cards.get(card.id) ?? card, action, Date.now());
    if (why !== null) throw new OpFailure("refused", `The button ${action.title} does not run. ${why}`);
    plan.check(asks);
  };
  return { ...plan, check, runsAt, stores: input.secrets };
}

/**
 * A manual run of an `http` Action: the Worker makes the call itself and answers its end, with no Session, no Pass and
 * no machine. The caller needs the level of the Action and the read of each key that it sends on the card: a manual
 * run never borrows `grantedBy`. An approval grants a Wire; the caller then runs the Action again.
 */
function httpActionPlan(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  card: Card,
  actionName: string,
  action: HttpAction,
  requested: Omit<ExecOpInput<"action.run">, "action">,
  now: number,
  deps: { readonly runtime: HttpActionRuntime; readonly publish: (events: readonly Broadcast[]) => void },
): Plan {
  if (Object.keys(requested.params).length > 0) throw invalid("An http Action takes no params.");
  if (requested.stdin) throw invalid("An http Action takes no stdin.");
  if (requested.cwd !== null || requested.secrets.length > 0)
    throw invalid("An http Action runs on no machine: it takes no cwd and no stores.");
  const op = actionOp(actionName);
  const requirements = [need(card.id, action.level, op), ...httpActionGrants(card.id, action)];
  const words = {
    action: showValue(actionName),
    argv: said`${action.method ?? "GET"} ${addressText(action.url)}`.text,
  };
  const text = renderCardText(actionAsk, requested, words, graph, card.id);
  let run: Promise<HttpActionRun> | null = null;
  return {
    op,
    requirements,
    text,
    bound: requested,
    read: false,
    lowersAccess: false,
    runsOnApproval: null,
    session: null,
    command: httpPage(sql, card.id, actionName, action, notifyOf(requested.notify, action.notify)),
    check: () => {},
    write: (_pass, basis) => {
      run = startHttpAction({
        basis,
        sql,
        card,
        name: actionName,
        action,
        caller,
        requirements,
        notify: notifyOf(requested.notify, action.notify),
        summary: op,
        now,
        runtime: deps.runtime,
        publish: deps.publish,
      });
    },
    finish: async () => {
      if (run === null) throw new Error("An http Action plan finished before its write");
      const { jobId, check } = await run;
      return {
        kind: "done",
        jobId,
        exitCode: check.ok ? 0 : 1,
        signal: null,
        stdout: check.ok ? `${check.message}\n` : "",
        stderr: check.ok ? "" : `${check.message}\n`,
        truncated: false,
      };
    },
  };
}

/** The end of one run of an `http` Action: its Job, and the scrubbed answer of the call. */
export interface HttpActionRun {
  readonly jobId: JobId;
  readonly check: Awaited<ReturnType<typeof runHttpCheck>>;
}

/**
 * Runs an `http` Action as a Job of `caller` on `place-edge`, whose rule (or `grantedBy` check) passed already: a
 * `running` row, the call, then the end with its scrubbed answer as the summary. The broadcast of the end publishes
 * `job.ended`, pushes, and writes the health of the Action (kernel/do.ts). If the Durable Object restarts during the
 * call, the alarm marks any `place-edge` action Job older than 60 s as `lost`.
 */
export async function startHttpAction(input: {
  readonly sql: SqlStorage;
  readonly card: Card;
  readonly name: string;
  readonly action: HttpAction;
  readonly basis: Basis;
  readonly origin?: ExecutionOrigin;
  readonly caller: JobCaller;
  readonly requirements: readonly Requirement[];
  readonly notify: ActionNotify;
  readonly summary: string;
  readonly now: number;
  readonly runtime: HttpActionRuntime;
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Runs with the write of the `running` row, before the call, with its id. */
  readonly onJob?: (jobId: JobId) => void;
}): Promise<HttpActionRun> {
  const { sql, caller } = input;
  const queued = newJob({
    kind: "action",
    card: input.card,
    placeId: PLACE_EDGE_ID,
    context: executionContext(sql, caller, input.origin),
    caller: caller.memberId,
    requirements: input.requirements,
    summary: input.summary,
    notify: input.notify,
    actionName: input.name,
    now: input.now,
  });
  const job: store.Job = { ...queued, state: "running" };
  store.putJob(sql, job);
  linkJob(sql, input.basis, job.id);
  caller.siteAction?.action.trackJob(job.id);
  if (caller.cause !== undefined) store.putJobCause(sql, job.id, caller.cause);
  input.onJob?.(job.id as JobId);
  input.publish([jobEvent(job)]);
  let check: HttpActionRun["check"];
  try {
    const holds = await holdsFor(input.basis, input.runtime);
    check = await runHttpCheck(
      input.runtime,
      caller.memberId,
      input.card.id,
      input.action,
      caller.preview,
      () => {
        const current = store.getJob(sql, job.id);
        return (
          current?.state === "running" &&
          current.placeId === PLACE_EDGE_ID &&
          dispatchAllowed(input, caller, input.basis, holds)
        );
      },
    );
  } catch {
    // `runHttpCheck` answers every failure of the call itself; this is a bug, so it names no detail.
    console.error(`v3 http Action ${input.name} of ${input.card.id} failed`);
    check = { ok: false, status: null, authError: false, message: "The call failed inside kitshn." };
  }
  const current = store.getJob(sql, job.id);
  if (current !== null && current.state === "running" && current.placeId === PLACE_EDGE_ID) {
    const ended: store.Job = {
      ...current,
      state: check.ok ? "succeeded" : "failed",
      exitCode: check.ok ? 0 : 1,
      signal: null,
      summary: `${input.summary}: ${check.message}`.slice(0, 2000),
      progress: {
        ...(isRecord(current.progress) ? current.progress : {}),
        authError: check.authError,
        ...(check.ok ? {} : { error: check.message }),
      },
      endedAt: Date.now(),
    };
    store.putJob(sql, ended);
    input.publish([jobEvent(ended)]);
  } else
    throw new OpFailure("internal", "The HTTP execution no longer owns this Job. Its outcome is unknown.");
  return { jobId: job.id as JobId, check };
}

/**
 * Starts one scheduled run of an Action (kernel/schedules.ts) as a detached Job of `grantedBy`, who the scheduler
 * checked already. Check authority again before dispatch. Resolves with the Job id once the daemon started it.
 */
export async function startScheduledAction(input: {
  readonly sql: SqlStorage;
  readonly card: Card;
  readonly name: string;
  readonly action: CommandAction;
  /** What started it: its cron, or one of its triggers. */
  readonly origin: "schedule" | "login" | "wake" | "webhook" | "retest";
  readonly grantedBy: MemberId;
  /** The delivery of an `op` handler behind the run (a retest after its write of a key), for the loop guard (K-2106). */
  readonly cause?: store.JobCause;
  readonly commandId?: string;
  /** What `grantedBy` holds for the run; `jobs.attach` of its Job needs them again. */
  readonly requirements: readonly Requirement[];
  readonly now: number;
  readonly runtime: ExecRuntime;
  readonly publish: (events: readonly Broadcast[]) => void;
  readonly startTimeoutMs?: number;
  /** Runs with the write of the Job row, before the daemon starts it, with its id. */
  readonly onJob?: (jobId: JobId) => void;
  readonly basis: Basis;
}): Promise<JobId> {
  const { sql, card, action } = input;
  if (action.service !== undefined && workloadDriver(card) !== "compose")
    throw invalid(`Only an Action of a compose app runs in a service (card ${card.id} is none).`);
  const built = buildActionArgv(action, {});
  if (!built.ok) throw invalid(built.error);
  const secrets = action.secrets ?? [];
  const plan = launchPlan({
    sql,
    caller: {
      memberId: input.grantedBy,
      passkey: false,
      preview: false,
      ...(input.cause === undefined ? {} : { cause: input.cause }),
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
    },
    kind: "action",
    origin: input.origin,
    op: actionOp(input.name),
    card,
    placeId: machineOf(card),
    spec: {
      kind: "action",
      cardId: card.id,
      service: action.service ?? null,
      ...(workloadDriver(card) === "service" ? { supervised: true } : {}),
      ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
      argv: [...built.argv],
      cwd: action.cwd ?? null,
      env: {},
      tty: false,
      stdin: false,
    },
    options: { secrets, stdin: false, detach: true },
    notify: action.notify ?? "never",
    requirements: input.requirements,
    text: askText("", []),
    bound: null,
    summary: `${input.origin === "schedule" ? "scheduled" : input.origin}: ${action.title}`,
    actionName: input.name,
    definition: definitionOf(action),
    now: input.now,
    runtime: input.runtime,
    publish: input.publish,
    ...(input.startTimeoutMs === undefined ? {} : { startTimeoutMs: input.startTimeoutMs }),
    ...(input.onJob === undefined ? {} : { onJob: input.onJob }),
  });
  plan.check();
  plan.write(null, input.basis);
  const started = (await plan.finish()) as { readonly jobId: JobId };
  return started.jobId;
}

/**
 * The row of a new Job, queued until its daemon reports it running. `always` pushes at its end (`notify`);
 * `on-fail` keeps the policy in `progress`, so a lost Job pushes too (a failed one pushes through `jobPushes`).
 */
const newJob = (input: {
  readonly kind: JobKind;
  readonly context: ReturnType<typeof executionContext>;
  readonly card: Card;
  readonly placeId: CardId;
  readonly caller: MemberId;
  readonly requirements: readonly Requirement[];
  readonly summary: string;
  readonly notify: ActionNotify;
  /** The Action of an `action` Job: its end writes the health of the Action (`recordHealth`). */
  readonly actionName?: string;
  /** A hash of that Action (`definitionOf`), for a run that nobody asked for. */
  readonly definition?: string;
  readonly now: number;
}): store.Job => ({
  id: crypto.randomUUID(),
  placeId: input.placeId,
  cardId: input.card.id,
  kind: input.kind,
  caller: input.caller,
  state: "queued",
  progress: {
    ...input.context,
    requirements: input.requirements as unknown as store.Json,
    ...(input.notify === "on-fail" ? { notify: "on-fail" } : {}),
    ...(input.actionName === undefined ? {} : { action: input.actionName }),
    ...(input.definition === undefined ? {} : { definition: input.definition }),
  },
  summary: input.summary,
  createdAt: input.now,
  notify: input.notify === "always",
});

/** A hash of an Action as somebody wrote it, without what kitshn stamped on it. */
export const definitionOf = (action: RecipeAction) => digest(canonicalJson(withoutStamps(action)));

/** What the answer of a run with `notify` says: whether the push at its end reaches a device as things are now. */
const notifies = (sql: SqlStorage, caller: MemberId, notify: ActionNotify | undefined) =>
  notify === "always"
    ? { notifies: notifyTargets(sql, unattendedGraph(sql), caller, Date.now()).length > 0 }
    : {};

/** Who a Job runs as. A scheduled run has no request, so it has no Ask hint or plugin. */
type JobCaller = Pick<
  Caller,
  | "memberId"
  | "machineClient"
  | "login"
  | "signIn"
  | "passkey"
  | "preview"
  | "cause"
  | "siteAction"
  | "current"
> & {
  readonly commandId?: string;
};

/** Prepared before the last check, which has to stay in one turn with the start. */
const holdsFor = (basis: Basis, runtime: Pick<RedeemDeps, "holds">): Promise<Holds> =>
  basis.kind === "request" ? runtime.holds() : Promise.resolve(() => false);

/** Recheck the actual Action and authority after any key reads, just before dispatch. */
function dispatchAllowed(
  input: {
    readonly sql: SqlStorage;
    readonly card: Card;
    readonly requirements: readonly Requirement[];
    readonly origin?: ExecutionOrigin;
    readonly name?: string;
    readonly actionName?: string;
    /** The computer of the plan. Missing: no machine runs it, or nobody planned it. */
    readonly computer?: AskSpec["computer"];
  },
  caller: JobCaller,
  basis: Basis,
  holds: Holds,
): boolean {
  const { sql, card, requirements } = input;
  if (pauseModeOf(sql) !== "off" || caller.current?.() === false) return false;
  const graph = loadGraph(sql);
  const fresh = graph.cards.get(card.id);
  if (!fresh || machinePlace(fresh) !== machinePlace(card)) return false;
  if (connectedAgain(graph, input) !== null) return false;
  const name = input.name ?? input.actionName;
  if (name !== undefined && canonicalJson(actionsOf(fresh)[name]) !== canonicalJson(actionsOf(card)[name]))
    return false;
  const action = name === undefined ? undefined : actionsOf(fresh)[name];
  if (action && buttonStopped(graph, fresh, action, Date.now()) !== null) return false;
  const approval = action?.approval;
  // Somebody can press End while kitshn prepares a run that no person started.
  if (name !== undefined && approval !== undefined && input.origin && !approvalStands(sql, approval, name))
    return false;
  if (basis.kind === "request")
    return (
      holds({ request: basis.id, part: basis.part }, Date.now()) &&
      stillCovered(sql, basis.id) &&
      // What the caller holds alone can go in that time too.
      (name === undefined ||
        approval !== basis.id ||
        approvalCovers(sql, graph, caller.memberId, approval, name, requirements, Date.now()))
    );
  const approved = basis.kind === "ask";
  const verdict = evaluateRule(
    graph,
    { caller: caller.memberId, passkey: caller.passkey, requirements },
    Date.now(),
  ).verdict;
  return verdict === "run" || (verdict === "ask" && approved);
}

interface LaunchInput {
  readonly sql: SqlStorage;
  readonly caller: JobCaller;
  readonly origin?: ExecutionOrigin;
  readonly kind: Extract<JobKind, "exec.run" | "action">;
  readonly op: string;
  readonly card: Card;
  readonly placeId: CardId;
  readonly spec: Omit<Extract<JobSpec, { kind: "run" }>, "kind"> &
    (
      | { readonly kind: "run" }
      | { readonly kind: "action"; readonly cardId: CardId; readonly service: string | null }
    );
  readonly options: {
    readonly secrets: readonly CardId[];
    readonly stdin: boolean;
    readonly wait?: boolean;
    readonly timeoutMs?: number;
    readonly detach?: boolean;
    readonly notify?: boolean;
    readonly key?: string;
    readonly allowKeys?: readonly string[];
  };
  /** The notify policy of an Action, which wins over `options.notify`. */
  readonly notify?: ActionNotify;
  readonly requirements: readonly Requirement[];
  readonly text: AskText;
  readonly bound: unknown;
  readonly summary: string;
  /** Missing for a run that nobody can ask for, such as one of a schedule. */
  readonly command?: Plan["command"] | undefined;
  /** The Action of an `action` Job. */
  readonly actionName?: string;
  readonly definition?: string;
  readonly now: number;
  readonly runtime: ExecRuntime;
  readonly publish: (events: readonly Broadcast[]) => void;
  readonly startTimeoutMs?: number;
  /** A detached Job: runs with the write of its row, before any wait, with its id. */
  readonly onJob?: (jobId: JobId) => void;
}

/** A manual Job does not update the schedule cursor. Count it from reservation through observed exit. */
export function activeServiceAction(sql: SqlStorage, card: Card, name: string, now: number) {
  return (
    workloadDriver(card) === "service" &&
    sql
      .exec(
        `SELECT 1 FROM jobs WHERE card_id = ? AND kind = 'action' AND state IN ('queued','running')
          AND json_extract(progress, '$.action') = ?
          AND (state = 'running' OR NOT EXISTS (
            SELECT 1 FROM passes WHERE job_id = jobs.id AND op = ? AND used_nonce IS NULL AND expires_at <= ?
          )) LIMIT 1`,
        card.id,
        name,
        actionOp(name),
        now,
      )
      .toArray().length > 0
  );
}

/** A process: with `wait` the Worker waits for its end, with `detach` it starts with no Session, else it is a Pass. */
function launchPlan(input: LaunchInput): Plan {
  const { sql, caller, options, runtime, placeId, now } = input;
  if (options.wait === true && options.detach === true) throw invalid("Send wait or detach, not both.");
  if (options.wait === true && options.stdin)
    throw invalid("A call with wait sends no stdin: open a Session instead.");
  if (options.timeoutMs !== undefined && options.wait !== true) throw invalid("timeoutMs goes with wait.");
  const checkOverlap = () => {
    if (input.actionName && activeServiceAction(sql, input.card, input.actionName, now))
      throw invalid("This service Action is already running.");
  };
  const spec = input.spec as JobSpec;
  if (input.spec.input) {
    if (!options.stdin || options.wait === true || options.detach === true)
      throw invalid("An exact input needs stdin and a Session: it goes with neither wait nor detach.");
    // Before anybody is asked: an older machine would start the command with whatever arrives.
    if (runtime.connected(placeId) && !runtime.checksInput(placeId)) throw invalid(EXACT_INPUT_UPDATE);
  }
  const notify = input.notify ?? notifyOf(options.notify, undefined);
  const computer = computerOf(loadGraph(sql), placeId);
  if (options.wait !== true && options.detach !== true) {
    if (options.key === undefined) throw invalid("A Session needs key: the thumbprint of the Session key.");
    const plan = sessionPlan({
      sql,
      caller,
      command: input.command,
      op: input.op,
      // What somebody types can be any command, as in a terminal.
      ...(options.stdin && !input.spec.input && input.op === "exec.run"
        ? {
            terminal: {
              found: () => ({
                lost: `Undo cannot take back what a command did. ${keyStays(publicName(loadGraph(sql), caller.memberId), cardTitle(input.card))}`,
              }),
            },
          }
        : {}),
      kind: input.kind,
      card: input.card,
      placeId,
      spec,
      requirements: input.requirements,
      text: input.text,
      bound: input.bound,
      summary: input.summary,
      keyThumbprint: options.key,
      stores: options.secrets,
      ...(options.allowKeys === undefined ? {} : { allowKeys: options.allowKeys }),
      notify,
      ...(input.actionName === undefined ? {} : { actionName: input.actionName }),
      job: null,
      check: checkOverlap,
      // An older kitshn says neither, and drops the size and digest of an exact input without a word.
      extra: async () => ({
        ...(options.stdin ? {} : { stdin: false }),
        ...(input.spec.input ? { checksInput: true } : {}),
      }),
      now,
      runtime,
      publish: input.publish,
    });
    return { ...plan, computer };
  }
  const job = newJob({
    context: executionContext(sql, caller, input.origin),
    kind: input.kind,
    card: input.card,
    placeId,
    caller: caller.memberId,
    requirements: input.requirements,
    summary: input.summary,
    notify,
    ...(input.actionName === undefined ? {} : { actionName: input.actionName }),
    ...(input.definition === undefined ? {} : { definition: input.definition }),
    now,
  });
  const jobId = job.id as JobId;
  let basis = OWN_SHARES;
  const wait =
    options.wait === true
      ? { timeoutMs: options.timeoutMs ?? WAIT_TIMEOUT_MS, maxBytes: WAIT_OUTPUT_MAX_BYTES }
      : null;
  return {
    op: input.op,
    requirements: input.requirements,
    text: input.text,
    bound: input.bound,
    read: false,
    lowersAccess: false,
    // K-1780: an approval starts a detached Job at once when the Ask holds all of it: no stdin, and no raw variable.
    runsOnApproval:
      options.detach === true && !options.stdin && Object.keys(input.spec.env).length === 0
        ? { placeId }
        : null,
    computer,
    session: null,
    ...(input.command ? { command: input.command } : {}),
    check: () => {
      if (!runtime.connected(placeId)) throw offline(placeId);
      checkOverlap();
    },
    write: (_pass, used) => {
      basis = used;
      store.putJob(sql, job);
      linkJob(sql, basis, jobId);
      // Save the link atomically. Only the acknowledgement below proves dispatch.
      if (basis.kind === "ask" && options.detach)
        sql.exec("UPDATE asks SET spec=json_set(spec, '$.jobId', ?) WHERE id=?", jobId, basis.id);
      caller.siteAction?.action.trackJob(job.id);
      if (caller.cause !== undefined) store.putJobCause(sql, job.id, caller.cause);
      input.onJob?.(jobId);
    },
    finish: async () => {
      input.publish([jobEvent(job)]);
      const fail = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const now = store.getJob(sql, job.id);
        // It started. Such an error, like its time limit, says nothing about how it ended. The machine reports that.
        if (basis.kind === "request" && now?.state === "running") {
          // The daily clean-up ends it as `lost` if no report comes.
          const progress = { ...(isRecord(now.progress) ? now.progress : {}), unreported: Date.now() };
          store.putJob(sql, { ...now, progress, summary: message.slice(0, 2000) });
          return;
        }
        const ended = endJob(sql, job.id, { error: message }, Date.now());
        if (ended !== null) input.publish([jobEvent(ended)]);
      };
      try {
        const injected =
          options.secrets.length === 0
            ? { values: {}, secretKeys: [] }
            : await runtime.inject({ memberId: caller.memberId, preview: caller.preview }, options.secrets);
        const holds = await holdsFor(basis, runtime);
        const current = store.getJob(sql, jobId);
        if (
          !current ||
          current.state !== "queued" ||
          current.placeId !== placeId ||
          jobExecution(current).state === "stopping" ||
          !dispatchAllowed({ ...input, computer }, caller, basis, holds)
        )
          throw new OpFailure("refused", "The Job, Action or authority changed before dispatch.");
        const { env, secretKeys } = processEnv(input.spec, injected, options.allowKeys);
        // Another daemon can have connected since the plan. An older one drops the script and starts its program alone.
        const problem =
          input.spec.script && runtime.connected(placeId) ? runtime.scriptProblem(placeId) : null;
        if (problem) throw invalid(problem);
        const data = await fromDaemon(() =>
          runtime.startJob(
            placeId,
            jobId,
            { ...spec, env, secretKeys } as JobSpec,
            wait,
            input.startTimeoutMs,
          ),
        );
        if (wait === null) {
          const started = startedJob(sql, job.id);
          if (started !== null) input.publish([jobEvent(started)]);
          return { ...notifies(sql, caller.memberId, notify), kind: "started", jobId };
        }
        const result = data as WaitResult;
        const ended = endJob(sql, job.id, { code: result.code, signal: result.signal }, Date.now());
        if (ended !== null) input.publish([jobEvent(ended)]);
        return {
          kind: "done",
          jobId,
          exitCode: result.code,
          signal: result.signal,
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.truncated,
        };
      } catch (error) {
        if (error instanceof UnconfirmedJobRequest) {
          const current = store.getJob(sql, job.id);
          if (current?.state === "queued") {
            store.putJob(sql, {
              ...current,
              progress: { ...(isRecord(current.progress) ? current.progress : {}), unconfirmed: true },
            });
            input.publish([jobEvent(current)]);
          }
          if (wait === null && current && current.state !== "queued")
            return { ...notifies(sql, caller.memberId, notify), kind: "started", jobId };
          throw new UnconfirmedJobRequest(
            `The machine did not confirm Job ${jobId}. Check jobs.get before retrying.`,
          );
        }
        fail(error);
        throw error;
      }
    },
  };
}

interface SessionInput {
  /** What several people read before they approve it. */
  readonly terminal?: Terminal;
  readonly sql: SqlStorage;
  readonly caller: JobCaller;
  readonly op: string;
  readonly kind: JobKind;
  readonly card: Card;
  readonly placeId: CardId;
  readonly spec: JobSpec;
  readonly requirements: readonly Requirement[];
  readonly text: AskText;
  readonly bound: unknown;
  readonly summary: string;
  readonly keyThumbprint: string;
  readonly command?: Plan["command"] | undefined;
  readonly stores?: readonly CardId[];
  readonly allowKeys?: readonly string[];
  readonly notify?: ActionNotify;
  /** The Action of an `action` Job. */
  readonly actionName?: string;
  /** `jobs.attach`: the Job of the Session exists already. */
  readonly job: store.Job | null;
  readonly check: () => void;
  /** More fields of the answer, such as the SSH certificate of `exec.ssh`. */
  readonly extra: (jobId: JobId) => Promise<Record<string, unknown>>;
  readonly now: number;
  readonly runtime: ExecRuntime;
  readonly publish: (events: readonly Broadcast[]) => void;
  readonly startTimeoutMs?: number;
}

/** A call that answers a Pass: a new Job (or the attached one) and the Pass of its one Session. */
function sessionPlan(input: SessionInput): Plan {
  const { sql, caller, runtime, placeId, now } = input;
  const urls = (passId: string) => {
    const found = sessionUrls(placeId, passId, runtime);
    if (typeof found === "string") throw invalid(found);
    return found;
  };
  // Checked before the rule too, so nobody approves a Session that cannot open.
  urls("probe");
  const job =
    input.job ??
    newJob({
      context: executionContext(sql, caller),
      kind: input.kind,
      card: input.card,
      placeId,
      caller: caller.memberId,
      requirements: input.requirements,
      summary: input.summary,
      notify: input.notify ?? "never",
      ...(input.actionName === undefined ? {} : { actionName: input.actionName }),
      now,
    });
  let grant: Record<string, unknown> | null = null;
  let ended: readonly store.Job[] = [];
  return {
    op: input.op,
    requirements: input.requirements,
    text: input.text,
    bound: input.bound,
    read: false,
    lowersAccess: false,
    runsOnApproval: null,
    ...(input.command ? { command: input.command } : {}),
    ...(input.terminal ? { found: input.terminal.found, inputs: input.terminal.inputs } : {}),
    session: input.spec,
    check: () => {
      if (!runtime.connected(placeId)) throw offline(placeId);
      input.check();
    },
    write: (pass, basis) => {
      if (pass === null) throw new Error("A session call needs its prepared Pass");
      if (input.job === null) {
        store.putJob(sql, job);
        linkJob(sql, basis, job.id);
        caller.siteAction?.action.trackJob(job.id);
        if (caller.cause !== undefined) store.putJobCause(sql, job.id, caller.cause);
      }
      ({ grant, ended } = storePass(
        sql,
        pass,
        {
          jobId: job.id as JobId,
          placeId,
          op: input.op,
          keyThumbprint: input.keyThumbprint,
          machineClient: caller.machineClient,
          opener: openerOf(caller),
          basis,
          context: {
            caller: caller.memberId,
            // A caller with no Wire (the owner of a Job) has no requirement; the Pass then rides on the Job itself.
            requirements: input.requirements,
            passkey: caller.passkey,
            stores: input.stores ?? [],
            ...(input.allowKeys === undefined ? {} : { allowKeys: input.allowKeys }),
            preview: caller.preview,
          },
        },
        urls(pass.passId),
        now,
      ));
    },
    finish: async () => {
      input.publish([...ended.map(jobEvent), ...(input.job === null ? [jobEvent(job)] : [])]);
      return {
        ...grant,
        ...(input.job === null ? notifies(sql, caller.memberId, input.notify) : {}),
        ...(await input.extra(job.id as JobId)),
      };
    },
  };
}

/** Whether everybody who reads the page of a request may read this Job. An approver may be allowed less than the caller. */
function allRead(graph: Graph, readers: readonly MemberId[], job: store.Job, now: number): boolean {
  const leaves = readers.flatMap((each) => [...leavesOf(graph, each)]);
  return leaves.length > 0 && leaves.every((leaf) => seesJob(graph, leaf, job, now));
}

/**
 * Whose work somebody wants to stop, and what stays. Whoever approves may be allowed to stop Jobs and not to read them,
 * so the page names the Job only where all of its readers may. A Job that ended is no question for anybody.
 */
function stopSays(graph: Graph, job: store.Job, readers: readonly MemberId[], now: number): Found {
  if (!ACTIVE_JOB_STATES.some((state) => state === job.state))
    throw invalid("This Job is over already, so there is nothing to stop.");
  const known = allRead(graph, readers, job, now);
  return {
    says: (known
      ? [
          said`Stops the Job: ${job.summary ?? job.kind}`,
          said`${publicName(graph, job.caller)} started it on ${utcTime(job.createdAt)}.`,
        ]
      : [said`Stops the Job ${job.id}. What it does stays unnamed: not everybody here may read Jobs.`]
    ).map(({ text }) => line.decides(text)),
    lost: "It does not go on from there. What it did until then stays.",
  };
}

/**
 * K-638: the user of an `exec.ssh` call. kitshn signs only for the OS user of the daemon, the default when the call
 * names none. It refuses root. The daemon user's own OS privileges still apply. It runs before the rule and again before
 * the write; a key that kitshn cannot sign fails before any row.
 */
function sshUser(runtime: ExecRuntime, placeId: CardId, input: ExecOpInput<"exec.ssh">): string {
  if (runtime.sshCertificate === null)
    throw new OpFailure("refused", "This kitshn has no SSH CA: set the Worker secret KITSHN_STORES_KEY.");
  try {
    parsePublicKey(input.sshPublicKey);
  } catch (keyError) {
    throw invalid(keyError instanceof Error ? keyError.message : String(keyError));
  }
  if (!runtime.connected(placeId)) throw offline(placeId);
  const again = runtime.sshAgain(placeId);
  if (again !== null) throw new OpFailure("refused", sshAgainText(placeId, again));
  const own = runtime.osUser(placeId);
  if (own === null)
    throw new OpFailure("refused", `The daemon of ${placeId} reports no OS user, so exec.ssh is off.`);
  const user = input.user ?? own;
  if (user === "root") throw new OpFailure("refused", "exec.ssh never logs in as root.");
  if (user !== own)
    throw new OpFailure("refused", `exec.ssh logs in as the daemon's user ${own} only, not ${user}.`);
  return user;
}

function sshAgainText(placeId: CardId, again: SshAgain) {
  const { anywhere, there } = sshAgainSteps(placeId, again);
  return [
    `SSH to ${placeId} waits for one command, because each machine trusts a key of its own.`,
    ...(anywhere === null
      ? [`Run this there in an administrator PowerShell: ${there}`]
      : [
          `Run this from here: ${anywhere}`,
          `If that asks for a password, run this in a terminal of the machine, as root or as a user with sudo: ${there}`,
        ]),
    "Then wait up to a minute.",
  ].join("\n");
}

async function sshCertificate(
  runtime: ExecRuntime,
  placeId: CardId,
  input: ExecOpInput<"exec.ssh"> & { readonly user: string },
  jobId: JobId,
  now: number,
): Promise<string> {
  if (runtime.sshCertificate === null) throw new OpFailure("refused", "This kitshn has no SSH CA.");
  return runtime.sshCertificate({
    placeId,
    publicKey: input.sshPublicKey,
    principal: input.user,
    keyId: `kitshn ${jobId}`,
    validAfter: now - SSH_CLOCK_SKEW_MS,
    validBefore: now + SSH_CERT_TTL_MS,
  });
}
