// What still asks one person in the old way while combined approvals are on, each with what ends it. A test that makes any
// other old request fails (`test/old-requests.ts`). With an empty list, `createAsk` and its page can go.
import type { Caller } from "./op.ts";

type Made = { readonly op: string; readonly newApp?: unknown };
type By = Pick<Caller, "memberId" | "plugin" | "preview" | "cause" | "passkey" | "login">;
const CASES: Readonly<Record<string, (made: Made, by: By) => boolean>> = {
  "a new app or its builds from a repository without a share: may it keep control?": ({ newApp }) =>
    newApp !== undefined,
  "a preview of a pull request: how often may it ask?": ({ op }, { preview }) =>
    preview || op.startsWith("deploy.preview_"),
  "going back in time with a Site: each approver has to verify": ({ op }) =>
    op === "site.go_back" || op === "site.undo_go_back",
  "turning combined approvals on or off: goes with the move": ({ op }) => op === "identity.set",
};

export const oldRequests = {
  /** For tests. In production it writes one line, so nobody loses a request by it. */
  unnamed: (text: string) => console.error(text),
};
export function nameOldRequest(made: Made, by: By): void {
  if (Object.values(CASES).some((is) => is(made, by))) return;
  const who = [
    by.plugin && "a plugin",
    by.cause && "an event",
    by.passkey && "a passkey",
    by.login && "a login",
  ].filter(Boolean);
  oldRequests.unnamed(`v3 old request that no case names: ${made.op} (${who.join(", ") || "a plain call"})`);
}
