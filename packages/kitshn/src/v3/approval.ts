import { approvalDecision, askResubmits, isLook, isRecord } from "@kitshn/core/client";
import type { OpAnswer } from "./client.ts";
import { pollAsk, type Remote } from "./remote.ts";

/** Why a call that waits for its approval does not go out. `problem`: why the CLI could not read the request any more. */
export interface Stopped {
  readonly stopped: "pending" | "aborted" | "denied" | "expired" | "resubmit" | "verify";
  readonly askId: string;
  readonly problem?: string | undefined;
  /** kitshn refused to show the request, so nobody can wait for it. */
  readonly unreadable?: boolean;
}
/** The call can go out: on the approval of `askId`, or `again` because that request ended and nothing ran on it. */
export interface Ready {
  readonly stopped: null;
  readonly askId: string;
  readonly again: boolean;
}

/**
 * Waits for the requests of one call, all within `ms`. The answer always comes from what kitshn says about the request:
 * whether a newer one took its place, whether the call ran already, and what to do next. So nothing goes out a second
 * time that may have run. A call goes out for a new request only while time is left, and only when somebody could have
 * answered the one before.
 */
export function approvals(
  remote: Remote,
  options: {
    readonly ms: number;
    readonly signal?: AbortSignal | undefined;
    /** Shows the link of each request before the wait. */
    readonly waiting: (askId: string, recoveryLost: boolean) => void;
  },
): (op: string, askId: string, recoveryLost: boolean) => Promise<Ready | Stopped> {
  const until = Date.now() + options.ms;
  let sentAgain = false;
  return async (op, first, recoveryLost) => {
    options.waiting(first, recoveryLost);
    for (let askId = first; ;) {
      const left = Math.max(0, until - Date.now());
      const { state, data, problem, waited, unreadable } = await pollAsk(remote, askId, left, options.signal);
      if (state === "pending" || state === "aborted")
        return { stopped: state, askId, problem, ...(unreadable ? { unreadable } : {}) };
      // The first read of logs, Jobs or status asks for the look inside that covers it.
      const look = isLook(op) && isRecord(data) && data["op"] === "card.look";
      const decision = approvalDecision(data, askId, look ? "card.look" : op);
      if (decision === "retryExact") return { stopped: null, askId, again: false };
      if (decision !== "resubmit") return { stopped: decision, askId };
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
  options: Parameters<typeof approvals>[1] & {
    /** `repeats`: on the approvals that are there. Otherwise the request ended, and a new one may take its place. */
    readonly send: (repeats: boolean) => Promise<OpAnswer<T>>;
    /** Also a request of combined approvals. Without it, the caller shows its link and ends. */
    readonly combined?: boolean;
  },
): Promise<Approved<T>> {
  const next = approvals(remote, options);
  for (;;) {
    if (
      answer.ok ||
      !("askId" in answer) ||
      answer.startsItself ||
      (answer.identityRequest && !options.combined)
    )
      return { stopped: null, answer };
    const step = await next(op, answer.askId, answer.requestRecovery === "unavailable");
    if (step.stopped !== null) return step;
    answer = await options.send(answer.identityRequest === true && !step.again);
    if (!step.again) return { stopped: null, answer };
  }
}

/** Why a call that needed an approval did not run. */
export const stoppedText = (op: string, stopped: "denied" | "expired" | "resubmit"): string =>
  stopped === "resubmit"
    ? `The request for ${op} ended because something that it decides on changed. Nothing ran. Run the same command again.`
    : `${op} approval ${stopped}.`;
