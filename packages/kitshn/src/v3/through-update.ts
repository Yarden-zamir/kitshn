// A deploy that meets an update of kitshn. The update resets the object that answers, so a call can end with no answer
// although it did its work. Only kitshn knows what became of it: the same call with the same request ID gets the answer
// of the first one, its open request, goes on with the deploy that it started, or reads that it may have run. The steps
// of a release keep no receipt, and each revision has a state of its own that a repeat reads or continues.
import { isRecord, requestIdOf } from "@kitshn/core/client";
import { CliError } from "../cli-error.ts";
import {
  HttpAnswerError,
  LostReplyError,
  TransientHttpError,
  UnconfirmedCommandError,
  brokenCall,
  isUnreachable,
  type CallOptions,
  type OpAnswer,
  type OpClient,
} from "./client.ts";

/** How long one command waits for kitshn in all, however many calls need it. */
export const AWAY_MS = 60_000;
const PAUSES = [1000, 2000, 4000, 8000];
/** Who sends these waits by itself, and says so. */
const WAITS_ITSELF: ReadonlySet<string> = new Set(["ask.read", "jobs.output"]);

/** The steps whose answer a deploy can do without, once the receipt says that kitshn did them. */
const DONE_IS_ENOUGH: ReadonlySet<string> = new Set([
  "actions.configure",
  "cf-app.teardown",
  "compose.remove",
  "deploy.preview_remove",
  "deploy.recipe_save",
  "ports.set",
  "service.apply",
  "site.remove",
]);
/** The answer of a service says whether kitshn gave it its Actions too. */
const needsNoAnswer = (name: string, input: unknown) =>
  DONE_IS_ENOUGH.has(name) && !(name === "service.apply" && isRecord(input) && "actions" in input);

/**
 * Why kitshn gave no answer, in words that hold nothing of what it sent, or null: it answered, or another call cannot
 * help. `answered`: kitshn answered this command before. Without that, no connection means a wrong address or no network.
 */
function awayOf(name: string, error: unknown, answered: boolean): string | null {
  const lost = error instanceof UnconfirmedCommandError || error instanceof LostReplyError;
  const cause = lost ? error.cause : error;
  if (cause instanceof TransientHttpError) {
    if (cause.status === undefined) return "the connection broke";
    return cause.status >= 500 ? `HTTP ${cause.status}` : null;
  }
  if (cause instanceof CliError || !(cause instanceof Error) || cause.name === "TimeoutError") return null;
  // It went out, so somebody was there.
  if (brokenCall(name, cause) instanceof LostReplyError) return "the connection broke";
  return answered && (isUnreachable(cause) || cause instanceof TypeError) ? "no connection" : null;
}

interface Target {
  readonly client: OpClient;
  readonly io: {
    readonly err: (line: string) => void;
    readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  };
}

/** The same target, whose calls go on through an update of kitshn. */
export function throughUpdate<R extends Target>(remote: R): R {
  const { client, io } = remote;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let answered = false;
  let waited = 0;
  /** The pauses since the last answer. */
  let pauses = 0;
  /** Files go up side by side, and all of them wait for the same kitshn. */
  let pause: Promise<void> | null = null;
  const rest = () =>
    (pause ??= (async () => {
      const ms = Math.min(PAUSES[Math.min(pauses, PAUSES.length - 1)]!, AWAY_MS - waited);
      pauses += 1;
      waited += ms;
      await sleep(ms);
    })().finally(() => (pause = null)));

  const call = async (name: string, input: unknown, options: CallOptions = {}): Promise<OpAnswer> => {
    if (WAITS_ITSELF.has(name)) return client.call(name, input, options);
    const same = { ...options, requestId: requestIdOf(name, input, options.requestId) };
    for (let repeat = false; ; repeat = true) {
      const [begun, before] = [Date.now(), waited];
      try {
        const answer = await client.call(name, input, same);
        if (pauses > 0) io.err("kitshn: kitshn answers again, so this goes on.");
        answered = true;
        pauses = 0;
        if (repeat && !answer.ok && "error" in answer && needsNoAnswer(name, input)) {
          const { requestId } = same;
          const receipt = await client.call("command.status", { requestId }).catch(() => null);
          const data = receipt?.ok ? receipt.data : null;
          if (isRecord(data) && data["op"] === name && data["outcome"] === "committed")
            return { ok: true, data: {} };
        }
        return answer;
      } catch (error) {
        const why = options.signal?.aborted ? null : awayOf(name, error, answered);
        if (why === null) throw error;
        // The first try can have worked for long. A repeat that got no answer only waited.
        if (repeat) waited = Math.max(waited, before + Date.now() - begun);
        if (waited >= AWAY_MS)
          // Final: whoever tries a file several times waited long enough already.
          throw new HttpAnswerError(
            `${name} got no answer from kitshn (${why}), and this command waited ${AWAY_MS / 1000} seconds for it. The step may have happened. kitshn may still be updating, so wait a few minutes and run the same command again.`,
            { status: 503 },
          );
        if (pauses === 0)
          io.err(
            `kitshn: ${name} got no answer (${why}). kitshn may be updating itself. Waiting up to ${Math.ceil((AWAY_MS - waited) / 1000)} seconds for it.`,
          );
        await rest();
      }
    }
  };
  return { ...remote, client: { ...client, call: call as OpClient["call"] } };
}
