// The signals of a Compose app (`app.event`, docs/v3/architecture.md section 1.6). The app POSTs `/_kitshn/event` on
// its card's own mesh socket (`$KITSHN_MESH_SOCKET`, mesh.ts), and the daemon publishes it with `events.publish` as an
// event of that card. The socket names the card, so the daemon stamps `cardId` and an app never speaks for another
// card. The app holds no credential: the daemon calls with the machine's own.
import { APP_EVENT_DATA_MAX_CHARS, decodeEventPayload, type EventPayload } from "@kitshn/core";
import type { CardId } from "@kitshn/core/client";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type MachineOps, OpRefused, isTransient } from "./machine-ops.ts";
import { errorText } from "./run.ts";

/** The path of the socket that takes a signal. */
export const APP_EVENT_PATH = "/_kitshn/event";
/**
 * The most bytes of a request body: 3 bytes per character of `APP_EVENT_DATA_MAX_CHARS` (UTF-8 BMP worst case, e.g.
 * CJK/Hebrew) plus room for the name and the JSON around them.
 */
export const APP_EVENT_BODY_MAX_BYTES = APP_EVENT_DATA_MAX_CHARS * 3 + 1024;
/**
 * Each card may send this many signals at once, and gets one more each `APP_EVENT_REFILL_MS`: at most ~1,460 a day per
 * card (~8,760 estimated delivery rows per matching subscription against `EVENT_ROWS_PER_DAY` = 50,000, K-2120). The
 * bucket lives in memory, so a daemon restart fills it again.
 */
export const APP_EVENT_BURST = 20;
export const APP_EVENT_REFILL_MS = 60_000;

export interface AppEventsOptions {
  readonly ops: MachineOps;
  /** Whether some subscription takes `app.event` now; null while kitshn is unreachable (`LocalEvents.takes`). */
  readonly takes: () => boolean | null;
  readonly log: (text: string) => void;
  readonly now?: () => number;
  /** How long a signal waits for kitshn. */
  readonly waitMs?: number;
}

/** A deploy of kitshn drops the connection for about two seconds. */
const WAIT_MS = 10_000;
const TRY_AGAIN_MS = 250;

type Answer = { readonly status: number; readonly body: object; readonly retryAfterS?: number };

const refusal = (status: number, error: string): Answer => ({ status, body: { error } });

/** The payload of a request body `{ name, data? }` for `cardId`, or why it is none. */
export function appEventPayload(cardId: CardId, body: unknown): EventPayload<"app.event"> | Answer {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return refusal(400, 'send a JSON object: {"name": "inbox.ready", "data": {...}}.');
  const extra = Object.keys(body).filter((key) => key !== "name" && key !== "data");
  if (extra.length > 0)
    return refusal(400, `the body takes only name and data, not ${extra.join(", ")}: kitshn names the card.`);
  try {
    return decodeEventPayload("app.event", { ...body, cardId });
  } catch (error) {
    return refusal(
      400,
      `name is 1 to 64 of a-z, 0-9, ".", "_" and "-", and data is an object of at most ${APP_EVENT_DATA_MAX_CHARS} characters of JSON: ${errorText(error)}`,
    );
  }
}

export class AppEvents {
  readonly #buckets = new Map<CardId, { tokens: number; at: number }>();

  constructor(private readonly options: AppEventsOptions) {}

  get #now() {
    return (this.options.now ?? Date.now)();
  }

  /** Answers one request on the mesh socket of `cardId` at `APP_EVENT_PATH`. */
  async handle(cardId: CardId, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const answer = await this.#answer(cardId, request);
    if (request.socket.destroyed) return;
    response.writeHead(answer.status, {
      "content-type": "application/json",
      ...(answer.retryAfterS === undefined ? {} : { "retry-after": String(answer.retryAfterS) }),
    });
    response.end(JSON.stringify(answer.body));
  }

  async #answer(cardId: CardId, request: IncomingMessage): Promise<Answer> {
    if (request.method !== "POST") return refusal(405, `POST a signal to ${APP_EVENT_PATH}.`);
    const type = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") return refusal(415, "send the signal as application/json.");
    const text = await readCapped(request, APP_EVENT_BODY_MAX_BYTES);
    if (text === null) return refusal(413, `a signal is at most ${APP_EVENT_BODY_MAX_BYTES} bytes.`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refusal(400, "the body is no JSON.");
    }
    const payload = appEventPayload(cardId, body);
    if ("status" in payload) return payload;
    const { takes: ask, waitMs = WAIT_MS } = this.options;
    const end = performance.now() + waitMs;
    // An app that left may send its signal again, so this one must not run too.
    const again = async () => {
      if (request.socket.destroyed || performance.now() >= end) return false;
      await Bun.sleep(TRY_AGAIN_MS);
      return !request.socket.destroyed;
    };
    let takes = ask();
    while (takes === null && (await again())) takes = ask();
    if (takes === null) return refusal(503, "kitshn is unreachable now: send it again later.");
    // K-2112: an event that no subscription takes costs no call or rate-limit token.
    if (!takes) return { status: 202, body: { deliveries: 0 } };
    const wait = this.#take(cardId);
    if (wait > 0)
      return {
        ...refusal(429, `${cardId} sends at most ${APP_EVENT_BURST} signals at once and 1 more each minute.`),
        retryAfterS: Math.max(1, Math.ceil(wait / 1000)),
      };
    // kitshn takes an id once, so a call whose answer got lost can go out again.
    const id = `app-${randomUUID()}`;
    const input = { id, type: "app.event", subject: cardId, data: payload } as const;
    let lost = false;
    const publish = async (): Promise<Answer> => {
      try {
        const { deliveries } = await this.options.ops("events.publish", input);
        return { status: 202, body: { id, deliveries } };
      } catch (error) {
        if (!(error instanceof OpRefused)) lost = true;
        const away = !(error instanceof OpRefused) || error.status >= 500;
        if (away && (await again())) return publish();
        throw error;
      }
    };
    try {
      return await publish();
    } catch (error) {
      this.options.log(`app.event ${payload.name} of ${cardId} not published: ${errorText(error)}`);
      const what = lost ? "kitshn did not answer, and may have it already" : "kitshn did not take it now";
      if (isTransient(error)) return refusal(503, `${what}: ${errorText(error)}`);
      return refusal(error instanceof OpRefused ? error.status : 500, errorText(error));
    }
  }

  /** Takes a token of the card's bucket: 0, or the milliseconds until the next one. */
  #take(cardId: CardId): number {
    const now = this.#now;
    const bucket = this.#buckets.get(cardId) ?? { tokens: APP_EVENT_BURST, at: now };
    if (now < bucket.at) bucket.at = now;
    const earned = Math.floor((now - bucket.at) / APP_EVENT_REFILL_MS);
    if (earned > 0) {
      bucket.tokens = Math.min(APP_EVENT_BURST, bucket.tokens + earned);
      bucket.at = bucket.tokens === APP_EVENT_BURST ? now : bucket.at + earned * APP_EVENT_REFILL_MS;
    }
    this.#buckets.set(cardId, bucket);
    if (bucket.tokens === 0)
      return Math.min(APP_EVENT_REFILL_MS, Math.max(1, bucket.at + APP_EVENT_REFILL_MS - now));
    bucket.tokens -= 1;
    return 0;
  }
}

/**
 * The body as text, or null when it passes `max` bytes. It reads on to the end, so the answer goes out on a live
 * connection; the quiet and connection limits of the listener (K-621) bound a sender that never stops.
 */
async function readCapped(request: IncomingMessage, max: number): Promise<string | null> {
  if (Number(request.headers["content-length"] ?? 0) > max) {
    request.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= max) chunks.push(chunk);
  }
  return size > max ? null : Buffer.concat(chunks).toString("utf8");
}
