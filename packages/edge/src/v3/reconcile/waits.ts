// The Access objects that no row of `cf_objects` holds: the applications and policies of the installer (`admin.ts`,
// `fresh-passkey.ts`), the App Launcher (`enroll-passkey.ts`), and what a copy that came back left behind (`leftovers.ts`). A failure of one waits as a row does:
// longer each time, and an hour at once after a refusal, because asking again each minute changes nothing.
import { Option, Schema } from "effect";
import { BACKOFF_BASE_MS, backoffMs, isRefusal, type CfApiError } from "./engine.ts";

const Wait = Schema.Struct({
  message: Schema.String,
  attempts: Schema.Number,
  refused: Schema.Boolean,
  since: Schema.Number,
  retryAt: Schema.Number,
  /** What kitshn wanted to write. Something else does not wait. */
  wanted: Schema.String,
  /** Only for `leftovers`: the hosts that an old application may still open. */
  open: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Wait = typeof Wait.Type;

const Waits = Schema.Struct({
  admin: Schema.optionalKey(Wait),
  passkey: Schema.optionalKey(Wait),
  enrollment: Schema.optionalKey(Wait),
  leftovers: Schema.optionalKey(Wait),
});
export type Waits = typeof Waits.Type;
export type WaitName = keyof Waits;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Waits));
export const decodeWaits = (text: string | null): Waits =>
  text === null ? {} : Option.getOrElse(decode(text), () => ({}));

/** The wait that still counts for `wanted`, or null: kitshn may ask Cloudflare now. */
export const waitsStill = (wait: Wait | undefined, wanted: string, now: number): Wait | null =>
  wait !== undefined && wait.wanted === wanted && wait.retryAt > now ? wait : null;

export function waitAfter(error: CfApiError, before: Wait | undefined, wanted: string, now: number): Wait {
  const attempts = (before?.wanted === wanted ? before.attempts : 0) + 1;
  // Something that is gone has a new ID soon, so the next run looks for it.
  const delay = error.status === 404 ? BACKOFF_BASE_MS : backoffMs(error.status, attempts);
  return {
    message: error.message,
    attempts,
    refused: isRefusal(error.status),
    since: before?.since ?? now,
    retryAt: now + delay,
    wanted,
  };
}
