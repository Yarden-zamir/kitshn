import type { RequestView } from "@kitshn/core/client";
import type { PluginOpResult } from "./op.ts";

type Pending = { op: string; retry: () => Promise<PluginOpResult> };
type Watch = (id: string, operation: Pending) => void;
let watch: Watch | undefined;

// Capture before sending. A response that arrives after a login switch must
// never register work under the new account.
export const mapRequestWatcher = () => watch;

export function watchMapRequests(member: string, refresh: () => void, finish: (message: string) => void) {
  const waiting = new Map<string, Pending>();
  const register: Watch = (id, operation) => {
    if (watch !== register || waiting.has(id)) return;
    waiting.set(id, operation);
    refresh();
  };
  watch = register;
  return {
    update(requests: readonly RequestView[]) {
      if (watch !== register) return;
      for (const [id, operation] of waiting) {
        const view = requests.find((r) => r.id === id);
        const exact =
          view && view.op === operation.op && view.caller === member && view.expiresAt > Date.now();
        if (exact && view.state === "pending") continue;
        waiting.delete(id);
        if (!exact || view.state !== "ready") {
          finish("The request closed. Check the map before trying again.");
          continue;
        }
        // Remove before the first await. A second socket hint cannot retry twice.
        void operation.retry().then(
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
        );
      }
    },
    close() {
      waiting.clear();
      if (watch === register) watch = undefined;
    },
  };
}
