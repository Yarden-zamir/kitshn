// What still asks one person in the old way while combined approvals are on, each with what ends it. A test that makes any
// other old request fails (`test/old-requests.ts`). With an empty list, `createAsk` and its page can go.
import { builtinOperations } from "../builtins.generated.ts";
import type { Caller } from "./op.ts";

type Made = { readonly op: string; readonly newApp?: unknown };
type By = Pick<Caller, "plugin" | "preview" | "cause" | "passkey" | "login" | "siteButton" | "from">;
const CASES: Readonly<Record<string, (made: Made, by: By) => boolean>> = {
  "a new app or its builds from a repository without a share: may it keep control?": ({ newApp }) =>
    newApp !== undefined,
  "a preview of a pull request: how often may it ask?": ({ op }, { preview }) =>
    preview || op.startsWith("deploy.preview_"),
  "going back in time with a Site: each approver has to verify": ({ op }) =>
    op === "site.go_back" || op === "site.undo_go_back",
  "turning combined approvals on or off: goes with the move": ({ op }) => op === "identity.set",
  "a plugin on a machine: nobody can ask for it before": (_, { plugin }) =>
    plugin !== null && plugin !== undefined,
  "a button of a Site that needs a passkey and an approval: its visitor has no login here": (_, by) =>
    (by.siteButton !== undefined || by.from === "button") && by.passkey,
};

const HOUR = 60 * 60_000;
const said = new Map<string, number>();
export const oldRequests = {
  /** For tests. A real kitshn writes one line an hour for each kind, with no name and no ID. Nobody loses a request. */
  unnamed(what: string, now: number) {
    if (now - (said.get(what) ?? -HOUR) < HOUR) return;
    said.set(what, now);
    console.warn(`v3 old request that no case names: ${what}`);
  },
};
/** `waits`: an older request of the same caller for this still waits there, so this one goes there too. */
export function nameOldRequest(made: Made, by: By, waits: boolean): void {
  if (Object.values(CASES).some((is) => is(made, by)) || waits) return;
  const kind = by.cause ? "an event" : by.siteButton ? "a button" : by.login ? "a login" : "no login";
  // An Action has the name that its owner gave it.
  const op = builtinOperations.has(made.op) ? made.op : "an operation of a card";
  oldRequests.unnamed(`${op} (${kind}${by.passkey ? ", with a passkey" : ""})`, Date.now());
}
