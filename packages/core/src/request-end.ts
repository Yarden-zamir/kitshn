// How a request ended, in the same words on its page and in the terminal.
import type { RequestView } from "./request-contract.ts";

/** The workflow run that waits for an approval, in words. */
export function runText({ state, why }: Pick<NonNullable<RequestView["run"]>, "state" | "why">): string {
  switch (state) {
    case "starts":
      return "kitshn starts the run on GitHub again now.";
    case "started":
      return "kitshn started the run on GitHub again.";
    case "waits":
      return "The run on GitHub still goes on. kitshn starts it again as soon as it has ended.";
    case "retries":
      return `kitshn could not start the run on GitHub again yet. ${why ?? ""} It keeps trying.`;
    case "failed":
      return `kitshn could not start the run on GitHub again. ${why ?? ""} Start it there.`;
    case "byHand":
      return "Start the run on GitHub again. It then uses this approval.";
  }
}

/** What became of a command or of a button press after its approvals. */
export const ends: Record<NonNullable<RequestView["ran"]>, string> = {
  waits: "Everybody approved. It waits for the one who asked to start it.",
  starts: "Everybody approved. kitshn starts it now.",
  runs: "Everybody approved. It runs now.",
  well: "It ran and ended without an error.",
  badly: "It ran and ended with an error.",
  stopped: "It ran until somebody stopped it.",
  unused: "Everybody approved, but the one who asked never started it.",
  refused: "Everybody approved, but it could not start.",
  lost: "It started, but kitshn lost track of it. It is not known how it ended.",
  unsure: "It is not known whether it started. Look at the Jobs before anybody sends it again.",
};

const outcomes = {
  ready: "Everybody approved. It goes ahead as soon as the one who asked sends it again.",
  consumed: "Everybody approved, and it went ahead.",
  expired: "Nobody answered in time, so nothing happened.",
  stale: "Something changed or a newer request took its place, so nothing happened. It can be asked again.",
  cancelled: "It was taken back, so nothing happened.",
  denied: "Somebody denied it, so nothing happened.",
};
const codeText = (op: string, code: NonNullable<RequestView["code"]>): string => {
  const who = op === "device.invite" ? "device" : "computer";
  return {
    open: `Everybody approved. No ${who} has used the code yet.`,
    used: `Everybody approved, and a ${who} used the code.`,
    ended: `Everybody approved, but the code ended before a ${who} used it.`,
  }[code];
};
const NOT_THEIRS = "The person whose name it has did not send it";

type Ended = Pick<
  RequestView,
  "op" | "state" | "expiresAt" | "run" | "ran" | "why" | "takenBackBy" | "disowned" | "endedByPause" | "code"
>;
function endOf(request: Ended, now: number): string | null {
  const { op, state, run, ran, why, takenBackBy, disowned, endedByPause, code } = request;
  if (state === "pending") return now >= request.expiresAt ? outcomes.expired : null;
  if (run) return runText(run);
  if (ran) {
    const first = state === "stale" ? "Something that it decides on changed first. " : "";
    const more = why ?? (ran === "refused" ? first + "The next call asks again." : undefined);
    return [why && ran === "starts" ? "It could not start yet." : ends[ran], more].filter(Boolean).join(" ");
  }
  if (takenBackBy) return `${takenBackBy} took it back, so nothing happened.`;
  if (disowned && state === "cancelled") return `${NOT_THEIRS}, so nothing happened.`;
  if (endedByPause) return "It ended with a Pause, so nothing happened. It can be asked again.";
  return code ? codeText(op, code) : outcomes[state];
}
/** What happened after everybody answered, or why nobody can answer any more. null: it still waits for answers. */
export function requestEnd(request: Ended, now: number): string | null {
  const end = endOf(request, now);
  return end !== null && request.disowned && !end.includes(NOT_THEIRS) ? `${end} ${NOT_THEIRS}.` : end;
}

/** Somebody approved it once. The rest of the page leaves out what only a yes for good would give. */
export function saidOnce(
  { rows, state, op }: Pick<RequestView, "rows" | "state" | "op">,
  ended: boolean,
): string | null {
  const bare = rows.find((row) => row.without === "shares");
  if (!bare) return null;
  // A preview gets the shares of its recipe also then, and its page still names them.
  const [what, none, nothing] =
    op === "deploy.preview_ensure"
      ? ["push", "", ""]
      : ["deploy", " and no share comes from it", ", and no share came from it"];
  if (!ended || state === "ready") return `${bare.label} approved this once: one ${what} goes live${none}.`;
  return (
    `${bare.label} approved this once.` +
    (state === "consumed" ? ` So it was for one ${what}${nothing}. The next one asks again.` : "")
  );
}
