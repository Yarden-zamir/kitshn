// The Approval queue as a pure reducer: the server truth of each Ask and which Ask is on screen.
import type { AskId } from "@kitshn/core/client";
import { statusAt, type AskState, type Grants, type AskView } from "./model.ts";

export interface Queue {
  readonly asks: readonly AskView[];
  /** -1: the Ask of the link is not in the queue. No other Ask takes its place. */
  readonly index: number;
}

export type QueueAction =
  | { readonly type: "loaded"; readonly asks: readonly AskView[]; readonly askId: AskId }
  /** Our answer landed. The screen keeps it: the next Ask waits for a tap of its own. */
  | { readonly type: "answered"; readonly id: AskId; readonly state: AskState }
  /** Another tab or approver changed an Ask. Never moves the screen. A later grant or revocation can update an approval. */
  | { readonly type: "live"; readonly ask: AskView }
  | { readonly type: "embedded"; readonly asks: readonly AskView[]; readonly askId: AskId }
  | { readonly type: "revoked"; readonly id: AskId; readonly grants: Grants }
  | { readonly type: "go"; readonly index: number };

export const EMPTY_QUEUE: Queue = { asks: [], index: 0 };

const withState = (asks: readonly AskView[], id: AskId, state: AskState) =>
  asks.map((ask) => (ask.id === id ? { ...ask, state } : ask));

/** The first pending Ask after `from`, wrapping around; `from` when there is none. */
export function nextPending(asks: readonly AskView[], from: number, now: number): number {
  for (let step = 1; step <= asks.length; step += 1) {
    const at = (from + step) % asks.length;
    if (at === from) break;
    const ask = asks[at];
    if (ask && statusAt(ask, now) === "pending") return at;
  }
  return from;
}

export function queueReducer(queue: Queue, action: QueueAction): Queue {
  switch (action.type) {
    case "embedded": {
      const previous = queue.asks[queue.index];
      const waits = (ask: AskView) => action.asks.some((each) => each.id === ask.id);
      const kept = queue.asks
        // The Ask on screen stays there when it leaves the queue, so no other one slides under its buttons.
        .map((ask) =>
          ask === previous && ask.state.status === "pending" && !waits(ask)
            ? { ...ask, state: { status: "gone" } as const }
            : ask,
        )
        .filter((ask) => ask.state.status !== "pending" && !(ask.state.status === "gone" && waits(ask)));
      const asks = [...action.asks.filter((ask) => !kept.some((each) => each.id === ask.id)), ...kept];
      return { asks, index: asks.findIndex((ask) => ask.id === (previous?.id ?? action.askId)) };
    }
    case "loaded":
      return { asks: action.asks, index: action.asks.findIndex((ask) => ask.id === action.askId) };
    case "answered":
      return { ...queue, asks: withState(queue.asks, action.id, action.state) };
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
