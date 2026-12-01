// Where the Approval UI reads Asks and sends answers. `httpSource` talks to the Worker; demo.ts fakes it.
import type { AskId, OpResult, WireId } from "@kitshn/core/client";
import { callOp } from "../lib/op.ts";
import { connectLive, liveUrl } from "../lib/ws.ts";
import type { AskAnswer, AskView } from "./model.ts";

export interface AnswerOptions {
  readonly passkey: boolean;
  /** The page is closing: the request must outlive it. */
  readonly keepalive: boolean;
}

export interface AskSource {
  /** The approver's queue of Asks. It holds `askId` when that Ask still exists. */
  readonly load: (askId: AskId) => Promise<readonly AskView[]>;
  readonly answer: (input: AskAnswer, options: AnswerOptions) => Promise<OpResult<"ask.answer">>;
  readonly revoke: (wireId: WireId) => Promise<OpResult<"wire.delete">>;
  /** Calls `onAsk` when another tab or approver changes an Ask. Returns the unsubscribe. */
  readonly subscribe: (onAsk: (ask: AskView) => void) => () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The core OpRegistry has no read op for Asks yet, so this reads `GET /asks/<askId>` and expects
 * `{ asks: AskView[] }`. Revisit when WP2.1 defines the Ask read path (an `ask.list` op or a WS snapshot).
 */
export const httpSource: AskSource = {
  async load(askId) {
    const response = await fetch(`/asks/${encodeURIComponent(askId)}`, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.asks)) throw new Error("The answer has no asks list");
    return body.asks as AskView[];
  },
  answer: (input, options) => callOp("ask.answer", input, options),
  revoke: (wireId) => callOp("wire.delete", { wireId }),
  subscribe(onAsk) {
    const connection = connectLive({
      url: liveUrl(window.location),
      onMessage(message) {
        if (isRecord(message) && message.type === "ask" && isRecord(message.ask))
          onAsk(message.ask as unknown as AskView);
      },
    });
    return connection.close;
  },
};
