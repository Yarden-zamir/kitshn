// The Approval queue as a pure reducer: the server truth of each Ask and which Ask is on screen.
import type { AskId } from "@kitshn/core/client";
import { statusAt, type AskState, type Grants, type AskView } from "./model.ts";

export interface Queue {
  readonly asks: readonly AskView[];
  readonly index: number;
}

export type QueueAction =
  | { readonly type: "loaded"; readonly asks: readonly AskView[]; readonly askId: AskId }
  /** Our answer landed. Moves on to the next pending Ask, if any (auto-advance). */
  | { readonly type: "answered"; readonly id: AskId; readonly state: AskState; readonly now: number }
  /** Another tab or approver changed an Ask. Never moves the screen. A later grant or revocation can update an approval. */
  | { readonly type: "live"; readonly ask: AskView }
  | { readonly type: "embedded"; readonly asks: readonly AskView[] }
  | { readonly type: "revoked"; readonly id: AskId; readonly grants: Grants }
  | { readonly type: "go"; readonly index: number };

export const EMPTY_QUEUE: Queue = { asks: [], index: 0 };

const withState = (asks: readonly AskView[], id: AskId, state: AskState) =>
  asks.map((ask) => (ask.id === id ? { ...ask, state } : ask));

/** The first pending Ask after `from`, wrapping around; `from` when there is none. */
export function nextPending(asks: readonly AskView[], from: number, now: number): number {
  for (let step = 1; step < asks.length; step += 1) {
    const at = (from + step) % asks.length;
    const ask = asks[at];
    if (ask && statusAt(ask, now) === "pending") return at;
  }
  return from;
}

export function queueReducer(queue: Queue, action: QueueAction): Queue {
  switch (action.type) {
    case "embedded": {
      const previous = queue.asks[queue.index];
      const answered = queue.asks.filter((a) => a.state.status !== "pending");
      const asks = [...action.asks.filter((a) => !answered.some((item) => item.id === a.id)), ...answered];
      return {
        asks,
        index: Math.max(
          0,
          asks.findIndex((a) => a.id === previous?.id),
        ),
      };
    }
    case "loaded": {
      const index = action.asks.findIndex((ask) => ask.id === action.askId);
      return { asks: action.asks, index: Math.max(0, index) };
    }
    case "answered": {
      const asks = withState(queue.asks, action.id, action.state);
      const at = asks.findIndex((ask) => ask.id === action.id);
      return { asks, index: at === queue.index ? nextPending(asks, at, action.now) : queue.index };
    }
    case "live": {
      const known = queue.asks.find((ask) => ask.id === action.ask.id);
      if (known === undefined) return { ...queue, asks: [...queue.asks, action.ask] };
      if (
        known.state.status !== "pending" &&
        !(
          known.state.status === "approved" &&
          action.ask.state.status === "approved" &&
          action.ask.state.wire.kind === "grants"
        )
      )
        return queue;
      // The whole kernel view, so the machine choices of a pending Ask follow label changes live.
      return { ...queue, asks: queue.asks.map((ask) => (ask.id === action.ask.id ? action.ask : ask)) };
    }
    case "revoked": {
      const ask = queue.asks.find((item) => item.id === action.id);
      if (ask?.state.status !== "approved") throw new Error(`revoked: ask ${action.id} is not approved`);
      return {
        ...queue,
        asks: withState(queue.asks, action.id, {
          ...ask.state,
          wire: { kind: "grants", grants: action.grants },
        }),
      };
    }
    case "go": {
      if (action.index < 0 || action.index >= queue.asks.length)
        throw new Error(`go: no ask at ${action.index}`);
      return { ...queue, index: action.index };
    }
  }
}
