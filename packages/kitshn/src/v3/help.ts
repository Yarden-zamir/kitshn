// The help text of the CLI, from the command registry (commands.ts): the grouped overview of `kitshn --help`, the
// help of one command, the short usage that follows a bad argument, and the "did you mean" of an unknown command.
// It imports only the registry, so the daemon binary loads it with no app CLI (K-629).
import { retiredOp } from "@kitshn/core/retired-ops";
import {
  GROUPS,
  commandNames,
  flagsFor,
  specsNamed,
  specsOf,
  type CommandSpec,
  type FlagSpec,
  type Scope,
} from "./commands.ts";

export interface Style {
  readonly bold: (text: string) => string;
  readonly dim: (text: string) => string;
  readonly accent: (text: string) => string;
}

const sgr = (code: string) => (text: string) => `\u001b[${code}m${text}\u001b[0m`;
const plain = (text: string) => text;

/** ANSI styles for a terminal, or none for a pipe. */
export const styleOf = (color: boolean): Style =>
  color ? { bold: sgr("1"), dim: sgr("2"), accent: sgr("36") } : { bold: plain, dim: plain, accent: plain };

/** Whether a stream takes colors: a TTY, with no `NO_COLOR` and no `TERM=dumb` (https://no-color.org). */
export const wantsColor = (
  stream: { readonly isTTY?: boolean },
  env: Readonly<Record<string, string | undefined>>,
): boolean => stream.isTTY === true && !env["NO_COLOR"] && env["TERM"] !== "dumb";

/** The characters that a POSIX shell takes as they are in one word. */
const SAFE = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./:=@%+,");

/** One word for a POSIX shell: as it is when it is safe, else in single quotes. */
export const shellQuote = (word: string): string =>
  word !== "" && [...word].every((char) => SAFE.has(char)) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** A command line that a POSIX shell runs with exactly these words. */
export const shellLine = (words: readonly string[]): string => words.map(shellQuote).join(" ");

const loginCommand = (server: string) => shellLine(["kitshn", "login", "--server", new URL(server).origin]);

export const sessionLoginMessage = (server: string) =>
  `Run ${loginCommand(server)} to sign in to the machine Session as yourself.`;

export const expiredLoginMessage = (origin: string) =>
  `Run ${loginCommand(origin)} to renew your login. Check any pending request before repeating a change.`;

const FOOTER = "Run kitshn <command> --help for flags and examples.";

/** `kitshn --help`: the commands of a binary in their groups, one line each. */
export function overview(scope: Scope, color = false): string {
  const style = styleOf(color);
  const specs = specsOf(scope).filter((spec) => !spec.hidden);
  const width = Math.max(...specs.map((spec) => spec.name.length)) + 2;
  const lines = [
    `${style.bold("kitshn")} - your websites, apps and files online, and who can open each`,
    "",
    `${style.bold("Usage:")} kitshn <command> [flags]`,
  ];
  for (const group of GROUPS) {
    const members = specs.filter((spec) => spec.group === group);
    if (members.length === 0) continue;
    lines.push("", style.bold(group));
    for (const spec of members) lines.push(`  ${style.accent(spec.name.padEnd(width))}${spec.summary}`);
  }
  lines.push("", FOOTER);
  if (scope === "daemon")
    lines.push(
      style.dim("On a joined machine, --as-machine acts as this machine; kitshn login acts as you."),
      style.dim("Scripts and CI: set KITSHN_TOKEN, KITSHN_ATTEST or KITSHN_ATTEST_FILE."),
    );
  return lines.join("\n");
}

const flagLabel = (flag: FlagSpec) =>
  `${flag.short === undefined ? "    " : `-${flag.short}, `}--${flag.name}${flag.value === undefined ? "" : flag.bare === undefined ? ` <${flag.value}>` : ` [${flag.value}]`}`;

function specHelp(spec: CommandSpec, scope: Scope, style: Style): string[] {
  const flags = flagsFor(spec, scope);
  const lines = [`${style.bold(`kitshn ${spec.name}`)} - ${spec.summary}`, "", style.bold("Usage")];
  for (const usage of spec.usage) lines.push(`  kitshn ${usage}`);
  if (spec.subcommands !== undefined && spec.subcommands.length > 0) {
    const width = Math.max(...spec.subcommands.map((sub) => sub.name.length)) + 2;
    lines.push("", style.bold("Subcommands"));
    for (const sub of spec.subcommands) lines.push(`  ${style.accent(sub.name.padEnd(width))}${sub.about}`);
  }
  const width = Math.max(...flags.map((flag) => flagLabel(flag).length)) + 2;
  lines.push("", style.bold("Flags"));
  for (const flag of flags) lines.push(`  ${style.accent(flagLabel(flag).padEnd(width))}${flag.about}`);
  if (spec.examples.length > 0) {
    lines.push("", style.bold("Examples"));
    for (const example of spec.examples) lines.push(`  ${example}`);
  }
  if (spec.notes !== undefined && spec.notes.length > 0) {
    lines.push("");
    for (const note of spec.notes) lines.push(style.dim(note));
  }
  return lines;
}

/** `kitshn <command> --help`, or null for a command that the binary does not run. */
export function commandHelp(name: string, scope: Scope, color = false): string | null {
  const specs = specsNamed(name, scope);
  if (specs.length === 0) return null;
  const style = styleOf(color);
  return specs.map((spec) => specHelp(spec, scope, style).join("\n")).join("\n\n");
}

/**
 * The short usage after a bad argument: the synopsis of the command, only the lines of `sub` when it names a
 * subcommand, and where its full help is.
 */
export function usageHint(name: string, scope: Scope, sub?: string): string {
  const specs = specsNamed(name, scope);
  if (specs.length === 0) return "Run kitshn --help to see all commands.";
  const usages = specs.flatMap((spec) => spec.usage);
  const own = usages.filter((usage) => sub !== undefined && usage.startsWith(`${name} ${sub} `));
  const lines = (own.length > 0 ? own : usages).map((usage) => `  kitshn ${usage}`);
  return ["Usage:", ...lines, `Run kitshn ${name} --help for flags and examples.`].join("\n");
}

/** The edit distance of two words, where swapping two neighbour letters counts as one edit (optimal string alignment). */
function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = best;
    }
  return rows[a.length]![b.length]!;
}

/** The candidate closest to `word`: a word that it starts, else one at most a third of its letters away. */
export function suggest(word: string, candidates: readonly string[]): string | null {
  const lower = word.toLowerCase();
  if (lower === "") return null;
  const prefixed = candidates.filter((candidate) => candidate.startsWith(lower));
  if (prefixed.length === 1) return prefixed[0]!;
  const limit = Math.max(1, Math.floor(lower.length / 3));
  let best: { readonly candidate: string; readonly score: number } | null = null;
  for (const candidate of candidates) {
    const score = distance(lower, candidate);
    if (score <= limit && (best === null || score < best.score)) best = { candidate, score };
  }
  return best?.candidate ?? null;
}

const RECENT_CHANGES = "Did you mean kitshn op diagnostics.read for recent changes (owners only)?";

/** The commands that show something, for somebody who guesses the name of a read, such as member.list. */
export const LOOKS: ReadonlyMap<string, readonly string[]> = new Map([
  ["card", ["ls", "show <card>"]],
  ["site", ["ls --kind site", "show <card>"]],
  ["file", ["ls --kind page"]],
  ["room", ["ls --kind room", "access <room>"]],
  ["member", ["ls --kind member"]],
  ["map", ["ls"]],
  ["storage", ["usage"]],
]);

/** An operation that ends, removes or replaces something. Nobody should read its name as advice. */
const TAKES_AWAY =
  /(?:^|_)(?:remove|delete|revoke|end|stop|cancel|deny|block|disconnect|teardown|replace|restore|rollback|undo|go_back)(?:_|$)/;

/**
 * The message of an op that kitshn does not have: what to do in place of one that is gone, one of `ops` when at most two
 * letters are wrong or the end is missing, else the plain command for it. Somebody who wants to look reads only how to look.
 */
export function unknownOp(name: string, ops: readonly string[], scope: Scope = "app"): string {
  const gone = retiredOp(name);
  if (gone !== null) return gone;
  const [word = "", verb = ""] = name.split(".");
  const command = commandNames("app").find((each) => [word, `${word}s`].includes(each));
  const looks = ["read", "list", "get", "usage"].includes(verb);
  const look = looks ? LOOKS.get(word.replace(/s$/, "")) : undefined;
  // Each half on its own, so a guess never names an op that only looks alike, such as release.revise for release.list.
  const kinds = [...new Set(ops.map((op) => op.split(".")[0]!))];
  const kind = kinds.includes(word) ? word : suggest(word, kinds);
  const verbs = ops.flatMap((op) => (op.startsWith(`${kind}.`) ? [op.slice(op.indexOf(".") + 1)] : []));
  const wrong = kind === null ? 0 : distance(word, kind);
  const safe = verbs.filter((each) => !TAKES_AWAY.test(each));
  const guess = wrong > 2 ? null : (suggest(verb, safe) ?? safe.find((each) => each.startsWith(`${verb}_`)));
  const close = guess && (guess.startsWith(verb) || wrong + distance(verb, guess) <= 2) ? guess : null;
  return [
    `No op ${name}.`,
    word === "history" || word === "changes" || (word === "change" && looks)
      ? RECENT_CHANGES
      : look
        ? ["To look at it:", ...look.map((each) => `  kitshn ${each}`)].join("\n")
        : close
          ? `Did you mean:\n  kitshn op ${kind}.${close}`
          : command
            ? `The plain command for it:\n  kitshn ${command}`
            : !looks && wrong === 0 && verbs.length > 0 && verbs.length <= 10
              ? `The ops of ${kind}: ${verbs.join(", ")}.`
              : null,
    scope === "daemon" ? "Run kitshn ops to see all ops." : "Run kitshn tool list to see all ops.",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

const CLIPBOARD = "Use kitshn send or kitshn cp for a file, and kitshn vault for a secret.";
const NEW_KEY = "Use Connect again on the card of the machine, or machine.join with its placeId.";
/** The commands that left with 3.0, and what to do in place of each. */
const GONE_COMMANDS: ReadonlyMap<string, string> = new Map([
  ["clip", CLIPBOARD],
  ["paste", CLIPBOARD],
  ["git-cred", "Use gh auth setup-git, or a deploy key."],
  ["apply", "Use kitshn deploy. A recipe with cardActions() names its card."],
  ["rekey", NEW_KEY],
  ["rotate-key", NEW_KEY],
]);

/** The message of an unknown command: the closest command, and where the list is. */
export function unknownCommand(word: string, scope: Scope): string {
  switch (word) {
    case "history":
      return RECENT_CHANGES;
    case "data":
      return `Did you mean kitshn op site.export '{"cardId":"<site-id>"}' for Active Site data?`;
  }
  const gone = GONE_COMMANDS.get(word);
  if (gone !== undefined) return `kitshn ${word} is gone. ${gone}`;
  const close = suggest(word, commandNames(scope));
  return [
    "unknown command.",
    ...(close === null ? [] : [`Did you mean:`, `  kitshn ${close}`]),
    "Run kitshn --help to see all commands.",
  ].join("\n");
}
