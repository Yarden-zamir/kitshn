// A request to several people as text: each part that its page in the browser shows. Every line of the caller stands behind
// a bar or in quotes, so none of them reads like a line of kitshn.
import {
  commandPage,
  lastsAnHour,
  leftOutShares,
  mayFold,
  requestEnd,
  type AskDecision,
  type RequestView,
} from "@kitshn/core/client";

type Read = Omit<RequestView, "command" | "decision"> & Pick<Partial<RequestView>, "command" | "decision">;

/** Text of the caller. */
const quoted = (lines: readonly string[]) => lines.map((line) => "| " + line);
const block = (title: string, lines: readonly string[]) =>
  lines.length === 0 ? [] : [title + ":", ...lines.map((line) => "  " + line)];

const undoText = (undo: AskDecision["undo"]): string | null =>
  undo === null
    ? "kitshn does not know if this can be undone."
    : typeof undo === "object"
      ? `Cannot be undone: ${undo.lost}`
      : undo === "history"
        ? "History can undo it."
        : undo === "call"
          ? "Undo by hand."
          : null;
const accessText = (access: AskDecision["access"]): string | null =>
  access === null
    ? "Access time not stated."
    : access === "none"
      ? null
      : access === "forever"
        ? "Access forever."
        : "until" in access
          ? `Access until ${new Date(access.until).toISOString()}.`
          : `Access for ${Math.round(access.ms / 60_000)} minutes.`;

/** The rows of its page: what the call does now, and what runs by itself from then on. */
function thingLines({ things = [], shared = {} }: AskDecision): readonly string[] {
  const rows = (runs: boolean) =>
    things
      .filter(({ group }) => (group === "runs") === runs)
      .flatMap(({ kind, name, short, news, command }) => [
        `${name} (${kind})${news === undefined ? "" : ` [${news}]`}: ${short}`,
        ...(command === undefined ? [] : quoted(command.split("\n")).map((line) => "  " + line)),
      ]);
  return [
    ...(shared.code === undefined ? [] : [`New code from commit ${shared.code}`]),
    ...block("What changes", rows(false)),
    ...block(
      `Runs by itself${shared.on === undefined ? "" : ` on ${shared.on}`}, and nobody is asked again`,
      rows(true),
    ),
  ];
}

/** Where the answers of a connected app go, and who connected it. */
function appLine({ host, by, you }: NonNullable<Read["app"]>): string {
  const computer = you ? "this computer" : by === null ? "a computer" : `the computer of ${by}`;
  return `A connected app asks, on ${host ?? computer}, connected by ${you ? "you" : (by ?? "somebody here")}.`;
}

export function requestLines(view: Read, now = Date.now()): readonly string[] {
  const { command, decision } = view;
  const caller = view.names?.caller ?? view.caller;
  const page = command && commandPage(command, caller);
  const end = requestEnd(view, now);
  const leftOut = leftOutShares(view, end !== null);
  const [first = "", ...rest] = view.text.split("\n");
  // The lines that never fold come first, as on the page.
  const lines = decision
    ? [...decision.lines].sort((a, b) => Number(mayFold(a.kind)) - Number(mayFold(b.kind)))
    : view.effects.map((text) => ({ text }));
  return [
    ...(decision?.headline ? [decision.headline] : []),
    first,
    ...(view.app ? [appLine(view.app)] : []),
    ...(leftOut === null ? [] : [leftOut]),
    // The command below has the rest of the text of a script.
    ...(page ? [] : quoted(rest)),
    ...(view.intent === undefined
      ? []
      : block(`Why, in the words of ${caller}`, quoted(view.intent.split("\n")))),
    ...(page
      ? [
          ...block("You do not see everything", page.hidden),
          ...block(page.title, quoted(page.program)),
          ...block("How the script starts", quoted(page.starts)),
          ...block(page.factsTitle, [
            ...(command?.schedule === undefined ? [] : [`Schedule (UTC) · ${command.schedule}`]),
            ...page.facts.map(({ label, value }) => `${label} · ${value}`),
            ...page.input,
          ]),
        ]
      : []),
    ...(decision ? thingLines(decision) : []),
    ...lines.map(({ text }) => text),
    ...(decision
      ? [undoText(decision.undo), accessText(leftOut === null ? decision.access : "none")]
      : [undoText(null)]
    ).filter((line) => line !== null),
    ...(lastsAnHour(view.op) ? ["The approvals open it for a while. Pause and End close it sooner."] : []),
    ...(end === null ? [] : [end]),
    ...(view.run ? [`Its workflow run: ${view.run.url}`] : []),
  ];
}
