// One rule for every command. A call that needs an approval prints its link at once and ends with exit 3, and the same
// command again goes on with it. With `--wait-for-approval` or `KITSHN_WAIT_FOR_APPROVAL` the command waits and goes on
// by itself. `withApprovals` puts the rule into the client of a command, so no command has to know it.
import {
  ASK_RECOVERY_LIMIT,
  approvalDecision,
  askResubmits,
  hasCommandReceipt,
  isLook,
  isRecord,
  refusalSentence,
} from "@kitshn/core/client";
import { NotApproved } from "../cli-error.ts";
import { withoutStdin, type CallOptions, type OpAnswer, type OpClient } from "./client.ts";
import { APPROVAL_MAX_S, WAIT_ENV, WAIT_FLAG } from "./commands.ts";
import { NO_INPUT, askLine, askStaysOpen, askUrlOf, safeText, usage, type CliIo } from "./common.ts";
import { pollAsk, wait, type Remote } from "./remote.ts";

/** Why a call that waits for its approval does not go out. `problem`: why the CLI could not read the request any more. */
export interface Stopped {
  readonly stopped: "pending" | "aborted" | "denied" | "expired" | "resubmit" | "verify";
  readonly askId: string;
  readonly problem?: string | undefined;
  /** What kitshn says about a request that got no approval, such as who took it back. */
  readonly next?: string | undefined;
}
/** The call can go out: on the approval of `askId`, or `again` because that request ended and nothing ran on it. */
export interface Ready {
  readonly stopped: null;
  readonly askId: string;
  readonly again: boolean;
  /** The approval gave a share for a time and ran nothing. */
  readonly lasting?: true;
}
/** The approval started the Job of the call itself, so the call never goes out again. */
interface Started {
  readonly stopped: null;
  readonly askId: string;
  readonly jobId: string;
}

/** `--wait-for-approval`, else `KITSHN_WAIT_FOR_APPROVAL`, in milliseconds. null: the command does not wait. */
export function approvalWait(flag: string | undefined, env: Readonly<Record<string, string | undefined>>) {
  const [name, text] = flag === undefined ? [WAIT_ENV, env[WAIT_ENV]?.trim()] : ["--" + WAIT_FLAG, flag];
  if (!text || (flag === undefined && Number(text) === 0)) return null;
  const ms = Math.round(Number(text) * 1000);
  return ms > 0 && ms <= APPROVAL_MAX_S * 1000
    ? ms
    : usage(`${name} takes positive seconds up to ${APPROVAL_MAX_S}.`);
}

const CHANGES_OVER = refusalSentence({ reason: "not-changed-over", starting: true });
const LOOK_AGAIN_MS = 5_000;
/**
 * Right after its update, kitshn cannot ask anybody for about two minutes. A command that waits for its approval waits for
 * that too. Nothing happened, so the same call goes out again. A file goes out once, so its call does not wait.
 */
export function afterChangeOver(
  client: OpClient,
  { sleep = wait, err }: Pick<CliIo, "sleep" | "err">,
  ms: number | null,
): OpClient {
  if (ms === null) return client;
  const call = async (name: string, input: unknown, options?: CallOptions): Promise<OpAnswer> => {
    for (let left = ms; ; left -= LOOK_AGAIN_MS) {
      const answer = await client.call(name, input, options);
      const early = !answer.ok && "error" in answer && answer.error.message === CHANGES_OVER;
      if (!early || options?.body !== undefined || left <= 0) return answer;
      if (left === ms) err("kitshn: kitshn changes over to its new approvals. The call goes out after that.");
      await sleep(LOOK_AGAIN_MS);
      options?.signal?.throwIfAborted();
    }
  };
  return { ...client, call: call as OpClient["call"] };
}

/** What `ask.read` says of an approval for a time: it gave a share, and the call itself did not run yet. */
const gaveShare = (data: unknown, askId: string, op: string) =>
  isRecord(data) &&
  data["askId"] === askId &&
  data["op"] === op &&
  data["state"] === "approved" &&
  data["used"] === false &&
  data["job"] === null &&
  isRecord(data["nextAction"]) &&
  data["nextAction"]["kind"] === "verify" &&
  data["nextAction"]["reason"] === "grants";

const startedJob = (data: unknown, askId: string) =>
  isRecord(data) &&
  data["askId"] === askId &&
  isRecord(data["nextAction"]) &&
  data["nextAction"]["kind"] === "followJob" &&
  typeof data["nextAction"]["jobId"] === "string"
    ? data["nextAction"]["jobId"]
    : null;

interface WaitOptions {
  readonly ms: number;
  readonly signal?: AbortSignal | undefined;
  /** Shows the link of each request before the wait. */
  readonly waiting: (askId: string, recoveryLost: boolean) => void;
  /** Once for each request that is still open: who can answer it, and what it is about. */
  readonly open?: (request: Readonly<Record<string, unknown>>) => void;
}

/**
 * Waits for the requests of one call, all within `ms`. The answer always comes from what kitshn says about the request:
 * whether a newer one took its place, whether the call ran already, and what to do next. So nothing goes out a second
 * time that may have run. A call goes out for a new request only while time is left, and only when somebody could have
 * answered the one before.
 */
export function approvals(
  remote: Remote,
  options: WaitOptions,
): (op: string, askId: string, recoveryLost: boolean) => Promise<Ready | Stopped> {
  const next = waits(remote, options);
  return async (...call) => {
    const step = await next(...call);
    // This caller sends its call itself, and one that ran already must not go out again.
    return "jobId" in step ? { stopped: "verify", askId: step.askId } : step;
  };
}

function waits(remote: Remote, options: WaitOptions) {
  const until = Date.now() + options.ms;
  let sentAgain = false;
  return async (
    op: string,
    first: string,
    recoveryLost: boolean,
    startsItself = false,
  ): Promise<Ready | Stopped | Started> => {
    options.waiting(first, recoveryLost);
    for (let askId = first; ;) {
      const left = Math.max(0, until - Date.now());
      const { state, data, problem, waited } = await pollAsk(
        remote,
        askId,
        left,
        options.signal,
        options.open,
      );
      if (state === "pending" || state === "aborted") return { stopped: state, askId, problem };
      const jobId = startsItself ? startedJob(data, askId) : null;
      if (jobId !== null) return { stopped: null, askId, jobId };
      // The first read of logs, Jobs or status asks for the look inside that covers it.
      const asked = isLook(op) && isRecord(data) && data["op"] === "card.look" ? "card.look" : op;
      const decision = approvalDecision(data, askId, asked);
      // The approval of a share made it. The same call then answers what it made, such as the text for each person.
      if (decision === "done") return { stopped: null, askId, again: false };
      if (!startsItself && decision === "retryExact") return { stopped: null, askId, again: false };
      if (!startsItself && gaveShare(data, askId, asked))
        return { stopped: null, askId, again: false, lasting: true };
      if (decision === "retryExact") return { stopped: "verify", askId };
      if (decision !== "resubmit")
        return { stopped: decision, askId, next: isRecord(data) ? nextOf(data) : undefined };
      const newer = askResubmits(data)?.askId ?? null;
      if (newer !== null && newer !== askId) {
        // The same call went out from somewhere else already.
        askId = newer;
        options.waiting(askId, false);
        continue;
      }
      // A new request that nobody could ever approve ended for a reason that another one cannot get past.
      if ((sentAgain && !waited) || Date.now() >= until) return { stopped: "resubmit", askId };
      sentAgain = true;
      return { stopped: null, askId, again: true };
    }
  };
}

/** The answer of the call, or why it did not run. */
export type Approved<T> = { readonly stopped: null; readonly answer: OpAnswer<T> } | Stopped;

/** Waits for the approval of the call that `answer` asks for, then runs it with `send`. */
export async function runApproved<T>(
  remote: Remote,
  op: string,
  answer: OpAnswer<T>,
  options: WaitOptions & {
    /** `repeats`: on the approvals that are there. Otherwise the request ended, and a new one may take its place. */
    readonly send: (repeats: boolean) => Promise<OpAnswer<T>>;
  },
): Promise<Approved<T>> {
  const next = waits(remote, options);
  for (;;) {
    if (answer.ok || !("askId" in answer)) return { stopped: null, answer };
    const lost = answer.requestRecovery === "unavailable";
    const step = await next(op, answer.askId, lost, answer.startsItself);
    if (step.stopped !== null) return step;
    // What the same call answers when it needs no approval.
    if ("jobId" in step)
      return { stopped: null, answer: { ok: true, data: { kind: "started", jobId: step.jobId } as T } };
    answer = await options.send(answer.identityRequest === true && !step.again);
    // One approval that does not run the call never starts a loop.
    if (!step.again) return { stopped: null, answer };
  }
}

/** The sentence of `ask.read` about a request. */
export const nextOf = ({ next }: Readonly<Record<string, unknown>>) =>
  typeof next === "string" && next.trim() !== "" ? safeText(next) : undefined;

/** Why a call that needed an approval did not run. */
export const stoppedText = (
  op: string,
  { stopped, next }: Omit<Stopped, "stopped"> & { stopped: "denied" | "expired" | "resubmit" | "verify" },
): string =>
  stopped === "resubmit"
    ? `The request for ${op} ended because something that it decides on changed. Nothing ran. Run the same command again.`
    : stopped === "verify"
      ? `The approval of ${op} was used already, or it is for something else, so this command did not send it again. Look at the target and its Jobs before you run it again.`
      : next === undefined
        ? `${op} approval ${stopped}.`
        : `${op}: ${next}`;

/**
 * Whether the approval of this call starts it (`runsOnApproval` of the kernel). A request of several people says so
 * itself, and an ordinary one does not.
 */
export const startsItself = (
  name: string,
  input: unknown,
  asked: { readonly identityRequest?: unknown; readonly startsItself?: unknown },
): boolean =>
  asked.identityRequest === true
    ? asked.startsItself === true
    : (name === "exec.run" || name.startsWith("action.")) &&
      isRecord(input) &&
      input["detach"] === true &&
      input["stdin"] !== true &&
      Object.keys(isRecord(input["env"]) ? input["env"] : {}).length === 0;

/** Whether a call that kitshn answered did something, so that "Nothing ran yet" would be wrong after it. */
const didSomething = (name: string, data: unknown) =>
  hasCommandReceipt(name) ||
  name === "release.deploy" ||
  (isRecord(data) && ["session", "started", "done"].includes(String(data["kind"])));

/** Waits as long as the command says, and runs the call then. An answer that still asks: nobody approved it in time. */
export async function afterApproval<T>(
  remote: Remote,
  name: string,
  answer: OpAnswer<T>,
  send: (repeats: boolean) => Promise<OpAnswer<T>>,
  label = "",
  signal?: AbortSignal,
): Promise<OpAnswer<T>> {
  const { client, io, approvalMs } = remote;
  if (answer.ok || !("askId" in answer) || approvalMs === null) return answer;
  const say = (text: string) => io.err(`kitshn: ${label}${safeText(text)}`);
  const { identityRequest, withoutInput } = answer;
  const result = await runApproved(remote, name, answer, {
    ms: approvalMs,
    signal,
    send,
    waiting: (askId, recoveryLost) => {
      say(`${name} waits for approval: ${askUrlOf(client.server, { askId, identityRequest })}`);
      if (withoutInput) io.err(NO_INPUT);
      if (recoveryLost) io.err(ASK_RECOVERY_LIMIT);
    },
    open: ({ approverName: who, text }) => {
      if (typeof who === "string" && who && typeof text === "string")
        say(`Waiting for ${who} to approve: ${askLine(text)}`);
    },
  });
  if (result.stopped === null) return result.answer;
  if (result.stopped !== "pending" && result.stopped !== "aborted")
    throw new NotApproved(
      stoppedText(name, { ...result, stopped: result.stopped }),
      result.stopped === "verify",
    );
  say(
    result.stopped === "aborted"
      ? `Stopped waiting for the approval of ${name}.`
      : result.problem === undefined
        ? `Nobody approved ${name} within ${approvalMs / 1000} s.`
        : askStaysOpen(result.problem),
  );
  // The request stays open, and the same command goes on with it.
  return { ...answer, askId: result.askId };
}

/**
 * The same target, whose client waits for each approval as long as the command says (`approvalMs`), then sends exactly
 * the same call again. Without a wait, the answer names the request, and `dataOf` ends the command with its link.
 * `label` comes before each line about a wait. `resumes`: the same command goes on where this one stopped, whatever ran.
 */
export function withApprovals<R extends Remote>(remote: R, { label = "", resumes = false } = {}): R {
  const { client } = remote;
  let ran = false;
  const call = async (name: string, input: unknown, options?: CallOptions): Promise<OpAnswer> => {
    const send = async (body: unknown, own?: CallOptions): Promise<OpAnswer> => {
      const answer = await client.call(name, body, own);
      if (answer.ok) ran ||= !resumes && didSomething(name, answer.data);
      if (answer.ok || !("askId" in answer)) return answer;
      return {
        ...answer,
        ...(startsItself(name, body, answer) ? { startsItself: true as const } : {}),
        ...(ran ? { later: true as const } : {}),
      };
    };
    const first = await send(input, options);
    if (first.ok || !("askId" in first) || remote.approvalMs === null) return first;
    await options?.asked?.();
    // A call of its own, so its receipt tells what became of the call and not of the request.
    const { requestId: _, ...rest } = options ?? {};
    const body = first.withoutInput ? withoutStdin(input) : input;
    return afterApproval(
      remote,
      name,
      first,
      (repeats) => send(body, repeats ? { ...rest, repeats } : rest),
      label,
      options?.stopWaiting,
    );
  };
  return { ...remote, client: { ...client, call: call as OpClient["call"] } };
}
