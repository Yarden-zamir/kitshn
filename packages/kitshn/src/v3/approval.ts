import { approvalDecision } from "@kitshn/core/client";
import type { OpAnswer } from "./client.ts";
import { pollAsk, type Remote } from "./remote.ts";

/** The answer of the call, or why it did not run. `problem`: why the CLI could not read the request any more. */
export type Approved<T> =
  | { readonly stopped: null; readonly answer: OpAnswer<T> }
  | {
      readonly stopped: "pending" | "aborted" | "denied" | "expired" | "resubmit" | "verify";
      readonly askId: string;
      readonly problem?: string | undefined;
    };

/**
 * Waits for the approval of the call that `answer` asks for, then runs it with `send`. When a request ends because
 * something that it decides on changed, `send` makes a new one, once for each change and all within `ms`. It never sends
 * a call again that somebody approved and that may have run.
 */
export async function runApproved<T>(
  remote: Remote,
  op: string,
  answer: OpAnswer<T>,
  options: {
    readonly ms: number;
    readonly signal?: AbortSignal;
    readonly send: () => Promise<OpAnswer<T>>;
    /** Shows the link of each request before the wait. */
    readonly waiting: (askId: string, recoveryLost: boolean) => void;
  },
): Promise<Approved<T>> {
  const until = Date.now() + options.ms;
  for (let sentAgain = false; ; sentAgain = true) {
    if (answer.ok || !("askId" in answer) || answer.identityRequest) return { stopped: null, answer };
    const { askId } = answer;
    options.waiting(askId, answer.requestRecovery === "unavailable");
    const left = Math.max(0, until - Date.now());
    const { state, data, problem, waited } = await pollAsk(remote, askId, left, options.signal);
    if (state === "pending" || state === "aborted") return { stopped: state, askId, problem };
    const decision = approvalDecision(data, askId, op);
    if (decision === "retryExact") return { stopped: null, answer: await options.send() };
    // A new request that nobody could ever approve ended for a reason that another one cannot get past.
    if (decision !== "resubmit" || (sentAgain && !waited)) return { stopped: decision, askId };
    answer = await options.send();
  }
}

/** Why a call that needed an approval did not run. */
export const stoppedText = (op: string, stopped: "denied" | "expired" | "resubmit"): string =>
  stopped === "resubmit"
    ? `The request for ${op} ended again because something that it decides on changed. Nothing ran. Run the same command again.`
    : `${op} approval ${stopped}.`;
