import type { RequestView } from "@kitshn/core/client";
import type { PluginOpResult } from "./op.ts";
import { REQUEST_CLOSED, waitingChanges } from "./waiting.ts";

/** `retry`: null for a call whose answer somebody must see, so they send it again themselves. */
type Pending = {
  op?: string;
  retry: (() => Promise<PluginOpResult>) | null;
  /** A read shows its answer in one place, so it hears there how the request goes. */
  reader?: Reader;
};
export interface Reader {
  /** Who approved and who still has to. */
  readonly waits: (text: string) => void;
  readonly ready: () => void;
  readonly closed: () => void;
}
type Watch = (id: string, operation: Pending) => void;
let watch: Watch | undefined;
/** The operations of the current login that wait for an answer. */
let waiting = waitingChanges<Pending>();

/** A change waits for somebody's answer, so even a hidden tab must hear it and finish the change. */
export const mapRequestsWait = () => waiting.entries().length > 0;

// Capture before sending. A response that arrives after a login switch must
// never register work under the new account.
export const mapRequestWatcher = () => watch;

const list = (names: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
function readerText({ rows }: RequestView) {
  const names = (answered: boolean) =>
    rows.flatMap((row) => (row.kind === "approval" && row.answered === answered ? [row.label] : []));
  const [gave, open] = [names(true), names(false)];
  if (open.length === 0) return "Verify this request in your Inbox.";
  return gave.length > 0
    ? `${list(gave)} approved. Still waiting for ${list(open)}.`
    : `Waiting for ${list(open)} to approve.`;
}

/** Whom a change waits for, and what happens then. */
function waitingText({ rows }: RequestView) {
  const open = rows.filter((row) => !row.answered);
  const names = open.flatMap((row) => (row.kind === "approval" ? [row.label] : []));
  const who = list(names);
  return names.length === 0
    ? "Verify this change in your Inbox. It happens by itself after that."
    : `Waiting for ${who} to approve. It happens by itself after that, while this tab stays open.`;
}

export function watchMapRequests(member: string, refresh: () => void, finish: (message: string) => void) {
  const mine: typeof waiting = waitingChanges();
  const told = new Set<string>();
  waiting = mine;
  const register: Watch = (id, operation) => {
    // A place on the page that shows the answer itself takes over from the general notice.
    if (watch !== register || (mine.has(id) && !operation.reader)) return;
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
          view &&
          (operation.op ?? view.op) === view.op &&
          view.caller === member &&
          view.expiresAt > Date.now();
        const { reader } = operation;
        if (reader && exact && view.state === "pending") {
          reader.waits(readerText(view));
          continue;
        }
        if (reader) {
          mine.end(id);
          if (exact && view.state === "ready") reader.ready();
          else reader.closed();
          continue;
        }
        if (exact && view.state === "pending") {
          if (!told.has(id)) finish(waitingText(view));
          told.add(id);
          continue;
        }
        if (!exact || view.state !== "ready") {
          mine.end(id);
          finish(REQUEST_CLOSED);
          continue;
        }
        const { retry } = operation;
        if (!retry) {
          mine.end(id);
          finish("Everybody approved. Send it again now: the answer shows only once.");
          continue;
        }
        mine.end(id, () =>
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
