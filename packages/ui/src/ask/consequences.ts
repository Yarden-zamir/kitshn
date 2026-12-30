// What the first screen of a request says, from the fields that the Worker sends (`AskDecision` of
// packages/core/src/ask.ts). The kind of each line, Undo and the access come from there: nothing here reads a meaning
// from a text. What the Worker does not state counts as "cannot be undone" and "access time not stated".
import {
  KITSHN_ROOM_ID,
  lastsAnHour,
  LINE_KINDS,
  mayFold,
  commandLines,
  commandPage,
  isRecord,
  nextPlainTime,
  labelOf,
  type Access,
  type AskThing,
  type ThingKind,
  type AskDecision,
  type RequestView,
} from "@kitshn/core/client";
import type { ReactNode } from "react";
import type { IconName } from "../primitives/Icons.tsx";
import { targetName, wants, type AskView } from "./model.ts";

type Command = NonNullable<RequestView["command"]>;

/** The block of what nobody can take back. */
export const FINAL = "Cannot be undone";

/** A block that Approve waits for: it never folds away, and the screen says so when it does not fit. */
export interface Must {
  readonly title: string;
  readonly icon: IconName;
  readonly tone: "coral" | "warning" | "plain";
  readonly lines: readonly string[];
  /** Exact text, such as a command. */
  readonly mono?: boolean;
  /** The sentence on top shows it in full, so it has no block. It counts as read there. */
  readonly inTitle?: boolean;
  /** Each line starts with the button that it is about. */
  readonly buttons?: boolean;
  /** What stands behind each line, one tap away. The line itself says that there is more. */
  readonly rows?: readonly Row[];
  /** After the title, such as what holds for all rows. */
  readonly note?: string;
  /** Shows a line that must stay whole, such as an address. It has to fit on a phone. */
  readonly render?: (line: string) => ReactNode;
}

/** One thing of a request. Its line of the block is the short one, which shows without a tap. */
export interface Row {
  readonly icon: IconName;
  readonly name: string;
  readonly kind: string | null;
  readonly news: string | null;
  readonly command: string | null;
  readonly more: readonly string[];
}

/** The part of a piece of a line that must be on screen at once to count as read. `scripts/overflow.ts` uses it too. */
export const WHOLE = 0.9;

const UNKNOWN = "kitshn does not know if this can be undone.";

/**
 * What the Worker decided to say. One that does not say it yet: every line may be final. One that is newer than this
 * screen, such as for an older Kitshn Desktop: what the screen cannot read counts as not stated.
 */
export function decisionOf(
  request: Pick<RequestView, "decision"> & { readonly effects?: readonly string[] },
): AskDecision {
  const { decision, effects = [] } = request;
  if (!decision)
    return {
      headline: null,
      lines: effects.map((text) => ({ text, kind: "final" })),
      undo: null,
      access: null,
    };
  const { undo, access } = decision;
  const knowsUndo = isRecord(undo) ? "lost" in undo : ["history", "call", "nothing"].includes(undo ?? "");
  const knowsAccess = isRecord(access)
    ? "until" in access || "ms" in access
    : ["none", "forever"].includes(access ?? "");
  return { ...decision, undo: knowsUndo ? undo : null, access: knowsAccess ? access : null };
}

export const isOpen = (lines: readonly string[]): Must => ({
  title: "Open to the internet",
  icon: "globe",
  tone: "coral",
  lines,
});

const linesOf = (decision: AskDecision, kind: AskDecision["lines"][number]["kind"]) =>
  decision.lines.filter((line) => line.kind === kind).map((line) => line.text);

const THING_ICONS: Readonly<Record<ThingKind, IconName>> = {
  files: "file",
  settings: "sliders",
  hook: "out",
  webhook: "in",
  button: "button",
  function: "bolt",
  command: "command",
  action: "play",
};
/** Whether a row holds this line. Else it stands open: also one of a kind or a thing that this screen does not know. */
const inRow = ({ things = [] }: AskDecision, { of, kind }: AskDecision["lines"][number]) =>
  of !== undefined && of in things && mayFold(kind);
/** Whether the Worker says which thing each line is about. An older one does not, and the page stays a list of lines. */
export const hasRows = (decision: AskDecision) => (decision.things ?? []).length > 0;
/** The call brings a new version of an app, whatever runs it. */
export const isDeploy = (op: string) => /^(deploy|release|service|cf-app)\./.test(op);
/**
 * The rows of a request: what the call does, and what runs by itself from then on. A kind that this screen does not know
 * shows without an icon of its own. `said`: the page already shows the whole command above them.
 */
export function rowsOf(decision: AskDecision, op: string, said = false): Must[] {
  const { things = [], lines, shared = {} } = decision;
  const block = (group: AskThing["group"], title: string, note?: string): Must => {
    const own = things.flatMap((thing, at) =>
      (thing.group === "runs") === (group === "runs") ? [{ thing, at }] : [],
    );
    return {
      title,
      icon: "stack",
      tone: "plain",
      ...(note === undefined ? {} : { note }),
      lines: own.map(({ thing }) => thing.short),
      rows: own.map(({ thing, at }) => ({
        icon: THING_ICONS[thing.kind] ?? "stack",
        name: thing.name,
        kind:
          ["files", "settings"].includes(thing.kind) || capital(thing.kind) === thing.name
            ? null
            : thing.kind,
        news: thing.news ?? null,
        command: said ? null : (thing.command ?? null),
        more: lines.flatMap((each) =>
          each.of === at && inRow(decision, each) && each.row !== "" ? [each.row ?? each.text] : [],
        ),
      })),
    };
  };
  const now = isDeploy(op) ? "New version" : "What changes";
  const first = things.some(({ group }) => group !== "runs");
  return [
    block("now", now),
    block(
      "runs",
      `${first ? "Then runs by itself" : "Runs by itself"}${shared.on === undefined ? "" : ` on ${shared.on}`}`,
      "nobody is asked again",
    ),
  ];
}
/** What stands once under the title, because it is true for each row. */
export const leadOf = ({ shared }: AskDecision) =>
  shared?.code === undefined ? null : `New code from commit ${shared.code}`;
/**
 * What stands open above the buttons of a page with rows. Where something runs by itself, one block says all that can
 * hurt. A call that only does something now keeps the blocks of a page without rows, so a deletion stays red.
 */
export const careOf = (decision: AskDecision): Must[] =>
  (decision.things ?? []).some(({ group }) => group === "runs")
    ? [beforeApproving(decision)]
    : [differsOf(loose(decision)), ...warningsOf(decision)];
const beforeApproving = (decision: AskDecision): Must => {
  const { undo } = decision;
  const open = decision.lines.filter(
    (each) => !inRow(decision, each) && (!mayFold(each.kind) || each.kind === "differs"),
  );
  const lost =
    open.some(({ kind }) => kind === "final") || undo === null || typeof undo !== "object" ? [] : [undo.lost];
  return {
    title: "Before you approve",
    icon: "warn",
    tone: open.some(({ kind }) => kind === "public") ? "coral" : "warning",
    lines: [...open.filter(({ kind }) => kind === "public"), ...open.filter(({ kind }) => kind !== "public")]
      .map(({ text }) => text)
      .concat(lost, undo === null && open.every(({ kind }) => kind !== "final") ? [UNKNOWN] : []),
  };
};
/** Lines that no row holds. */
const loose = (decision: AskDecision): AskDecision => ({
  ...decision,
  lines: decision.lines.filter((each) => !inRow(decision, each)),
});

const isUnread = ({ kind }: AskDecision["lines"][number]) => !LINE_KINDS.includes(kind);

/** Something runs later, and nobody who approves it now sees what it does then. */
export const differsOf = (decision: AskDecision): Must => ({
  title: "Each run can differ",
  icon: "warn",
  tone: "warning",
  lines: linesOf(decision, "differs"),
});

/** What this screen has no place for, what cannot be undone, and what opens to people who did not sign in. */
export function warningsOf(decision: AskDecision): Must[] {
  const { undo } = decision;
  const final = linesOf(decision, "final");
  if (final.length === 0)
    final.push(...(undo === null ? [UNKNOWN] : typeof undo === "object" ? [undo.lost] : []));
  const unread = decision.lines.filter(isUnread).map(({ text }) => text);
  return [
    { title: "Read this first", icon: "warn", tone: "warning", lines: unread },
    { title: "More than it seems", icon: "warn", tone: "coral", lines: linesOf(decision, "power") },
    {
      title: "Your choice",
      icon: "check",
      tone: "plain",
      lines: linesOf(decision, "choice"),
      buttons: true,
    },
    { title: FINAL, icon: "warn", tone: "coral", lines: final },
    isOpen(linesOf(decision, "public")),
  ];
}

/** Blocks with something to say, with the blocks of one title as one. */
export function merged(musts: readonly Must[]): Must[] {
  const byTitle = new Map<string, Must>();
  for (const must of musts) {
    // Two rows can say the same about two things.
    if (must.rows) {
      if (must.rows.length > 0) byTitle.set(must.title, must);
      continue;
    }
    const before = byTitle.get(must.title);
    const lines = [...new Set([...(before?.lines ?? []), ...must.lines])];
    if (lines.length > 0) byTitle.set(must.title, { ...must, lines });
  }
  return [...byTitle.values()];
}

/** The inputs of the call that the decision depends on. They show whatever the title says. */
export const inputsOf = (decision: AskDecision): Must => ({
  title: "What it asks for",
  icon: "sliders",
  tone: "plain",
  lines: linesOf(loose(decision), "decides"),
});

/** What only Details show. A row opens its own. */
export const detailsOf = (decision: AskDecision): readonly string[] => linesOf(loose(decision), "detail");

/** The text of an operation that says no more than its title: only the access that it needs (`requirementsText`), a look or a terminal. */
const isBare = (op: string, text: string) =>
  lastsAnHour(op) ||
  // Their lines name each part that changes, and say so when none does.
  op === "site.configure" ||
  op === "release.deploy" ||
  (text.startsWith(`${op} `) && /^(view|use|control) on (card|room):/.test(text.slice(op.length + 1)));
/** The exact text of the call. Nothing shows when the lines of its inputs say more than it does. */
export const exactly = (op: string, text: string, decision: AskDecision): Must => {
  const command = op.startsWith("exec.");
  return {
    title: command ? "The command" : "Exactly this",
    icon: "command",
    tone: command ? "warning" : "plain",
    lines: isBare(op, text) && inputsOf(decision).lines.length > 0 ? [] : [text],
    mono: true,
  };
};

/** The page says the times in UTC, because everybody reads the same one. This one is for its reader. */
function nextFor(schedule: string, now: number): readonly string[] {
  const at = nextPlainTime(schedule, now);
  if (at === null) return [];
  const text = new Date(at).toLocaleString(undefined, {
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
  });
  return [`The next time for you · ${text}`];
}

/** So long a command stands in the sentence as it is. */
const SHORT_COMMAND = 80;
/** A command that the sentence on top shows in full, or null. */
export function shortCommand({ argv, script, http, query, service }: Command): string | null {
  const [text = "", ...more] = commandLines(argv);
  const short = !script && !http && !query && !service && more.length === 0 && text.length <= SHORT_COMMAND;
  return short ? text : null;
}
/** What the sentence on top names, and the operation. */
export interface CommandAt {
  readonly target: string;
  readonly op: string;
}
/** What holds for almost every command, in the words of the Worker. Another word shows again on the page. */
const USUAL: Readonly<Record<string, string>> = {
  Folder: "the home folder",
  Input: "none",
  "What it runs": "programs and scripts as they are at that moment",
  Output: "goes to the one who asked",
};
/**
 * Accounts that can do everything on their machine, as `userInfo()` of the daemon names them: root, and on Windows
 * `SYSTEM`, `Administrator` or the machine itself (`BOX$`), also with a domain in front. A machine says no more than the
 * name, so an administrator with another name is not among them. One that never said it is unknown, and shows too. A
 * service of an app can have any account.
 */
const SHOWN_ACCOUNT =
  /^(?:.*\\)?(?:root|system|administrator|.*\$)$|^the one that (?:kitshn runs as there|the service sets)$/i;
/** What the sentence says already, or what holds for almost every command. Details keep it. */
const usualFact = (
  at: CommandAt | undefined,
  { label, value }: Command["facts"][number],
  facts: Command["facts"],
) =>
  at !== undefined &&
  // Whoever gets the output of a command with keys can read the keys in it.
  !(label === "Output" && facts.some((fact) => fact.label.startsWith("Every key of "))) &&
  (USUAL[label] === value ||
    (label === "Machine" && value === at.target) ||
    // kitshn runs both as the account of its own program on that machine.
    (label === "As the user" && !SHOWN_ACCOUNT.test(value) && ["exec.run", "action.run"].includes(at.op)));
export const usualFacts = ({ facts }: Command, at: CommandAt) =>
  facts.filter((fact) => usualFact(at, fact, facts)).map(({ label, value }) => `${label} · ${value}`);

/**
 * The boxes of a command: what somebody can type into it, the command itself, and where it runs. With `at`, it leaves
 * out what the sentence on top says and what is usual.
 */
export function commandMusts(
  command: Command,
  caller: string,
  now = Date.now(),
  at?: CommandAt,
): readonly Must[] {
  const { query, schedule } = command;
  const page = commandPage(
    { ...command, facts: command.facts.filter((fact) => !usualFact(at, fact, command.facts)) },
    caller,
  );
  return [
    { title: "You do not see everything", icon: "warn", tone: "coral", lines: page.hidden },
    {
      title: page.title,
      icon: "command",
      tone: "warning",
      lines: [page.program.join("\n")],
      mono: true,
      inTitle: at !== undefined && shortCommand(command) !== null,
    },
    {
      title: "How the script starts",
      icon: "command",
      tone: "plain",
      lines: page.starts.length > 0 ? [page.starts.join("\n")] : [],
      mono: true,
    },
    {
      title: page.factsTitle,
      icon: query ? "sliders" : "machine",
      tone: "plain",
      lines: [
        ...(schedule === undefined ? [] : nextFor(schedule, now)),
        // Marks around a value keep text that runs from right to left inside of it.
        ...page.facts.map(({ label, value }) => `\u2068${label}\u2069 · \u2068${value}\u2069`),
        ...page.input,
      ],
    },
  ];
}

/** The other effects, less the one that the sentence says. */
export const changesOf = (decision: AskDecision): readonly string[] =>
  linesOf(decision, "change").filter((text) => text !== decision.headline);

export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The text of the call with names in place of ids, only where the Worker says that kitshn put the target (`askText`).
 * Anywhere else the same word is text of the caller, such as a part of a command. Details keep the exact text.
 */
function named({ command, spots = [], card, room }: AskView): string {
  let text = "";
  let from = 0;
  for (const { at, length, is } of spots) {
    const target = is === "card" ? card : room;
    const shown = command.slice(at, at + length);
    if (!target || (shown !== target.id && shown !== labelOf(target.name, target.id))) continue;
    text += command.slice(from, at) + target.name;
    from = at + length;
  }
  return text + command.slice(from);
}

/** One sentence that says what happens. `whole`: it is the full text of the call, so nothing else must show it. */
export function sentenceOf(ask: AskView): { readonly text: string; readonly whole: boolean } {
  const part = (text: string) => ({ text, whole: false });
  const target = targetName(ask);
  if (ask.deploy?.transition) return part(`Move ${target} to a Site`);
  if (ask.deploy && ask.card && !ask.part) return part(`Create ${target}`);
  if (ask.decision.headline !== null) return { text: ask.decision.headline, whole: true };
  const text = named(ask);
  if (text.length <= 110 && !text.includes("\n") && !text.startsWith(ask.op))
    return { text: capital(text), whole: true };
  return part(capital(wants(ask)));
}

/** The blocks that the approver must have on screen before Approve works. */
export function mustsOf(ask: AskView): Must[] {
  const { lines, ...text } = exactly(ask.op, ask.command, ask.decision);
  if (hasRows(ask.decision))
    return [inputsOf(ask.decision), ...rowsOf(ask.decision, ask.op), ...careOf(ask.decision)];
  // What a view of kitshn does comes before who else can change that.
  const { view } = ask.decision;
  return [
    ...(view ? [inputsOf(ask.decision)] : []),
    differsOf(ask.decision),
    ...warningsOf(ask.decision),
    { ...text, lines: ask.deploy || sentenceOf(ask).whole ? [] : lines },
    ...(view ? [] : [inputsOf(ask.decision)]),
  ];
}

/** Whether Undo in History takes all of the change back. */
export const undoable = ({ undo, lines }: AskDecision) =>
  undo === "history" && !lines.some((line) => line.kind === "final" || isUnread(line));

/**
 * People, groups, devices and a Pause belong to the whole kitshn, and so does the Undo of a change of people. Then neither
 * the Room nor the level says anything. Undo has no button for them either.
 */
export const aboutAll = (op: string, room: string | null | undefined) =>
  /^(member|device|pause)\./.test(op) || (op === "change.undo" && room === KITSHN_ROOM_ID);

const HOUR = 3_600_000;
const span = (ms: number) => {
  const [count, unit] =
    ms % (24 * HOUR) === 0
      ? [ms / (24 * HOUR), "day"]
      : ms % HOUR === 0
        ? [ms / HOUR, "hour"]
        : [ms / 60_000, "minute"];
  return `${Math.round(count)} ${unit}${Math.round(count) === 1 ? "" : "s"}`;
};
const day = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/**
 * How long the access lasts that this approval gives, or null when it gives none. Never how long the approval counts.
 * The invite of a device gives a login. What the device may do comes from its group and can end before that.
 */
export function accessText(access: Access | null, op?: string): string | null {
  const what = op === "device.invite" ? "Login" : "Access";
  if (access === null) return "Access time not stated";
  if (access === "none") return null;
  if (access === "forever") return `${what} forever`;
  return "until" in access ? `Until ${day(access.until)}` : `${what} for ${span(access.ms)}`;
}

/** The exact end of the access, for the reader and in UTC, or null when it has no date. */
export const exactEnd = (access: Access | null): string | null =>
  access === null || typeof access === "string" || !("until" in access)
    ? null
    : `${new Date(access.until).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })} · ${new Date(access.until).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * What the approver read. When it differs from what the Worker holds now, the request changed and takes no decision
 * until the approver looks again. `review` covers the access behind the texts, such as a new member of a group, and
 * `choices` a machine that came, went or lost its guard.
 */
export const revisionOf = (ask: AskView): string =>
  JSON.stringify([
    ask.review,
    ask.op,
    ask.command,
    ask.decision,
    ask.level,
    ask.needsPasskey,
    ask.oneUse,
    ask.newVersions,
    ask.requested,
    ask.caller.id,
    ask.card?.id,
    ask.deploy,
    ask.choices?.map((each) => [each.id, each.label, each.canApprove, each.composeGuard]),
  ]);
