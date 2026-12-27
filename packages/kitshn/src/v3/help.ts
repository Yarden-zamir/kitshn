// The help text of the CLI, from the command registry (commands.ts): the grouped overview of `kitshn --help`, the
// help of one command, the short usage that follows a bad argument, and the "did you mean" of an unknown command.
// It imports only the registry, so the daemon binary loads it with no app CLI (K-629).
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
    `${style.bold("kitshn")} - your machines, apps and secrets from a terminal`,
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

/** The message of an op that kitshn does not have: the closest of `ops`, else the plain command for it. */
export function unknownOp(name: string, ops: readonly string[], scope: Scope = "app"): string {
  const [word = "", verb = ""] = name.split(".");
  const command = commandNames("app").find((each) => [word, `${word}s`].includes(each));
  // Each half on its own, so a guess never names an op that only looks alike, such as release.revise for release.list.
  const kinds = [...new Set(ops.map((op) => op.split(".")[0]!))];
  const kind = kinds.includes(word) ? word : suggest(word, kinds);
  const verbs = ops.flatMap((op) => (op.startsWith(`${kind}.`) ? [op.slice(op.indexOf(".") + 1)] : []));
  const close = suggest(verb, verbs) ?? verbs.find((each) => each.startsWith(`${verb}_`));
  return [
    `No op ${name}.`,
    word === "history" || word === "changes"
      ? RECENT_CHANGES
      : close
        ? `Did you mean:\n  kitshn op ${kind}.${close}`
        : command
          ? `The plain command for it:\n  kitshn ${command}`
          : verbs.length > 0 && verbs.length <= 10
            ? `The ops of ${kind}: ${verbs.join(", ")}.`
            : null,
    scope === "daemon" ? "Run kitshn ops to see all ops." : "Run kitshn tool list to see all ops.",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** The message of an unknown command: the closest command, and where the list is. */
export function unknownCommand(word: string, scope: Scope): string {
  switch (word) {
    case "history":
      return RECENT_CHANGES;
    case "data":
      return `Did you mean kitshn op site.export '{"cardId":"<site-id>"}' for Active Site data?`;
  }
  const close = suggest(word, commandNames(scope));
  return [
    "unknown command.",
    ...(close === null ? [] : [`Did you mean:`, `  kitshn ${close}`]),
    "Run kitshn --help to see all commands.",
  ].join("\n");
}
