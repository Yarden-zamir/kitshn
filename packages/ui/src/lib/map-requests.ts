import type { RequestView } from "@kitshn/core/client";
import type { PluginOpResult } from "./op.ts";
import { ASK_HOLD_MS, holdPage } from "./reload.ts";

type Pending = { op: string; retry: () => Promise<PluginOpResult> };
type Watch = (id: string, operation: Pending) => void;
let watch: Watch | undefined;
/** The operations of the current login that wait for an answer, each with the release of its page hold. */
let waiting = new Map<string, Pending & { release: () => void }>();

/** A change waits for somebody's answer, so even a hidden tab must hear it and finish the change. */
export const mapRequestsWait = () => waiting.size > 0;

// Capture before sending. A response that arrives after a login switch must
// never register work under the new account.
export const mapRequestWatcher = () => watch;

export function watchMapRequests(member: string, refresh: () => void, finish: (message: string) => void) {
  const mine: typeof waiting = new Map();
  waiting = mine;
  const register: Watch = (id, operation) => {
    if (watch !== register || mine.has(id)) return;
    mine.set(id, { ...operation, release: holdPage(ASK_HOLD_MS) });
    refresh();
  };
  watch = register;
  return {
    update(requests: readonly RequestView[]) {
      if (watch !== register) return;
      for (const [id, operation] of mine) {
        const view = requests.find((r) => r.id === id);
        const exact =
          view && view.op === operation.op && view.caller === member && view.expiresAt > Date.now();
        if (exact && view.state === "pending") continue;
        mine.delete(id);
        if (!exact || view.state !== "ready") {
          operation.release();
          finish("The request closed. Check the map before trying again.");
          continue;
        }
        // Remove before the first await. A second socket hint cannot retry twice.
        // The hold ends with the answer: a reload before it would lose the approved change.
        void operation
          .retry()
          .then(
            (result) => {
              if (watch === register)
                finish(
                  result.ok
                    ? "Change applied."
                    : "The change wasn’t confirmed. Check the map before trying again.",
                );
            },
            () => {
              if (watch === register) finish("No reply. Check the map before trying again.");
            },
          )
          .finally(operation.release);
      }
    },
    close() {
      for (const { release } of mine.values()) release();
      mine.clear();
      if (watch === register) watch = undefined;
    },
  };
}
