import type { RequestView } from "@kitshn/core/client";
import type { PluginOpResult } from "./op.ts";
import { REQUEST_CLOSED, waitingChanges } from "./waiting.ts";

type Pending = { op: string; retry: () => Promise<PluginOpResult> };
type Watch = (id: string, operation: Pending) => void;
let watch: Watch | undefined;
/** The operations of the current login that wait for an answer. */
let waiting = waitingChanges<Pending>();

/** A change waits for somebody's answer, so even a hidden tab must hear it and finish the change. */
export const mapRequestsWait = () => waiting.entries().length > 0;

// Capture before sending. A response that arrives after a login switch must
// never register work under the new account.
export const mapRequestWatcher = () => watch;

export function watchMapRequests(member: string, refresh: () => void, finish: (message: string) => void) {
  const mine: typeof waiting = waitingChanges();
  waiting = mine;
  const register: Watch = (id, operation) => {
    if (watch !== register || mine.has(id)) return;
    mine.add(id, operation);
    refresh();
  };
  watch = register;
  return {
    update(requests: readonly RequestView[]) {
      if (watch !== register) return;
      for (const [id, operation] of mine.entries()) {
        const view = requests.find((r) => r.id === id);
        const exact =
          view && view.op === operation.op && view.caller === member && view.expiresAt > Date.now();
        if (exact && view.state === "pending") continue;
        if (!exact || view.state !== "ready") {
          mine.end(id);
          finish(REQUEST_CLOSED);
          continue;
        }
        mine.end(id, ({ retry }) =>
          retry().then(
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
          ),
        );
      }
    },
    close() {
      mine.clear();
      if (watch === register) watch = undefined;
    },
  };
}
