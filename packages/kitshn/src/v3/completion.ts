// Shell completion: `kitshn completion <shell>` prints a script, and the script runs the hidden `kitshn __complete` on
// each Tab. What can come next stands in the command registry (commands.ts). Names from kitshn come from a private file
// at once, and a second process reads them again for the next Tab (`--refresh`, completion-names.ts), so only the first
// Tab of a caller waits. A Tab never asks for an approval or a login, and prints no error into the line: a shell that
// can show a line beside it says why there is nothing. This module loads neither the app CLI nor `effect`.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LEVELS } from "@kitshn/core/client";
import { choicesFor, named, slugOf, wordsFor, type DiscoveryParam } from "@kitshn/core/discovery";
import { hasOidc, serviceToken, stripAmbientCredentials } from "./client.ts";
import { cardsAndMachines, isRecord } from "./common.ts";
import {
  AS_MACHINE_FLAG,
  COMPLETION_SHELLS,
  GROUPS,
  HELP_FLAG,
  commandFirst,
  flagsFor,
  isServerUrl,
  isSeconds,
  prefixValueFlag,
  specsNamed,
  specsOf,
  type CommandSpec,
  type Completes,
  type FlagSpec,
  type Scope,
} from "./commands.ts";
import { configDir, jwtClaims, systemStore, type LoginStore } from "./login.ts";
import { remoteEndpoint } from "./syntax.ts";

export type Shell = "zsh" | "bash" | "fish" | "powershell";
export const isShell = (value: string | undefined): value is Shell =>
  value !== undefined && COMPLETION_SHELLS.includes(value);

/** The hidden command that the scripts call. */
export const COMPLETE_COMMAND = "__complete";
/** How long one Tab waits for kitshn. */
export const REMOTE_TIMEOUT_MS = 1500;
/** Names older than this are read again for the next Tab. */
export const FRESH_MS = 15_000;
/** The process that reads them ends after this long, whatever holds it: kitshn, or a keychain that asks a person. */
export const REFRESH_MS = 20_000;
/** Names that no Tab asked for in this time go. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

// The protocol of `__complete`. The first line is `:<directives><TAB><note>`: `files` or `dirs` for the paths of the
// shell, `command` when the words after `--` are a command of their own, `menu` when the candidates share no start with
// the typed word, and one line for a person. Every other line is a candidate, `value<TAB>about<TAB>group<TAB>open`,
// where `open` says that the word goes on. Lines of a group stand together. No field holds a control character
// (`printable`), so a name can neither break a line nor reach the terminal as an escape sequence.
const ZSH = `#compdef kitshn
# kitshn completion for zsh. Load it in ~/.zshrc, after compinit:
#   eval "$(kitshn completion zsh)"
_kitshn() {
  # kitshn did the matching, so another round of matcher-list would only ask the same again.
  (( \${_matcher_num:-1} > 1 )) && return 1
  local line header note format title last="" ret=1
  local -a lines parts values shown opts
  local -i width=0 at
  lines=("\${(@f)$("\${words[1]}" ${COMPLETE_COMMAND} --shell zsh -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  parts=("\${(@ps:\\t:)lines[1]}")
  header=" \${parts[1]#:} " note="\${parts[2]}"
  if [[ "$header" == *" command "* ]]; then
    at=\${words[(i)--]}
    words=("\${(@)words[at+1,-1]}")
    (( CURRENT -= at ))
    _normal
    return
  fi
  [[ "$header" == *" menu "* ]] && compstate[insert]=menu
  zstyle -s ":completion:\${curcontext}:descriptions" format format || format="%B%d%b"
  for line in "\${(@)lines[2,-1]}"; do
    line="\${line%%$'\\t'*}"
    (( \${#line} > width && \${#line} < 40 )) && width=\${#line}
  done
  # An empty line ends the last group.
  for line in "\${(@)lines[2,-1]}" ""; do
    parts=("\${(@ps:\\t:)line}")
    if [[ -n "$last" && "\${parts[3]}:\${parts[4]}" != "$last" ]]; then
      zformat -f title "$format" "d:\${last%:*}"
      opts=(-U -l -V "kitshn-\${last%:*}" -X "$title" -d shown)
      [[ -n "\${last##*:}" ]] && opts+=(-S '')
      compadd "\${opts[@]}" -a values && ret=0
      values=() shown=()
    fi
    last="\${parts[3]}:\${parts[4]}"
    [[ -z "\${parts[1]}" ]] && continue
    values+=("\${parts[1]}")
    line="\${parts[1]}"
    [[ -n "\${parts[2]}" ]] && line="\${(r:width:)line}  -- \${parts[2]}"
    (( \${#parts[1]} > width )) && [[ -n "\${parts[2]}" ]] && line="\${parts[1]}  -- \${parts[2]}"
    shown+=("\${line[1,COLUMNS-2]}")
  done
  if [[ "$header" == *" files "* || "$header" == *" dirs "* ]]; then
    [[ "$PREFIX" == --*=* ]] && compset -P '*='
    if [[ "$header" == *" dirs "* ]]; then _files -/ && ret=0; else _files && ret=0; fi
  fi
  [[ -n "$note" ]] && _message -r "\${note//\\%/%%}"
  return ret
}
if [[ "\${funcstack[1]}" == _kitshn ]]; then _kitshn "$@"; return; fi
(( $+functions[compdef] )) || { autoload -Uz compinit && compinit -i }
compdef _kitshn kitshn
`;

const BASH = `# kitshn completion for bash. Load it in ~/.bashrc:
#   eval "$(kitshn completion bash)"
_kitshn() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" typed="\${COMP_LINE:0:COMP_POINT}" header="" line value open quoted at
  local -a lines=()
  COMPREPLY=()
  # The line itself, because bash replaces only what stands after the last ":" or "=" of a word.
  typed="\${typed#*"\${COMP_WORDS[0]}"}"
  [[ "$COMP_WORDBREAKS" == *:* ]] && cur="\${cur##*:}"
  [[ "$COMP_WORDBREAKS" == *=* ]] && cur="\${cur##*=}"
  while IFS= read -r line; do lines+=("$line"); done < <(
    "\${COMP_WORDS[0]}" ${COMPLETE_COMMAND} --shell bash --cur "$cur" -- "$typed" 2>/dev/null)
  header="\${lines[0]%%$'\\t'*}"
  header=" \${header#:} "
  if [[ "$header" == *" command "* ]]; then
    for ((at = 1; at < COMP_CWORD; at++)); do [[ "\${COMP_WORDS[at]}" == -- ]] && break; done
    if declare -F _comp_command_offset >/dev/null; then _comp_command_offset $((at + 1)); return; fi
    if declare -F _command_offset >/dev/null; then _command_offset $((at + 1)); return; fi
    ((COMP_CWORD == at + 1)) && [[ "$cur" != */* ]] && header=" commands " || header=" files "
  fi
  # Every candidate goes in as one %q-quoted shell word (never -o filenames, which leaves $(...) and \`...\` live inside
  # double quotes on bash 5), so a name never runs or splits on Enter. A finished word brings its own space, because
  # bash 3.2 has no compopt.
  for line in "\${lines[@]:1}"; do
    value="\${line%%$'\\t'*}"
    open="\${line##*$'\\t'}"
    printf -v quoted '%q' "$value"
    [[ -n "$open" ]] || quoted+=" "
    COMPREPLY+=("$quoted")
  done
  at=""
  [[ "$header" == *" files "* ]] && at=-f
  [[ "$header" == *" dirs "* ]] && at=-d
  [[ "$header" == *" commands "* ]] && at=-c
  if [[ -n "$at" ]]; then
    while IFS= read -r line; do
      printf -v quoted '%q' "$line"
      if [[ "$at" != -c && -d "$line" ]]; then quoted+="/"; else quoted+=" "; fi
      COMPREPLY+=("$quoted")
    done < <(compgen "$at" -- "$cur")
  fi
  # Several names with no common start: bash would put what they share in place of the word. A blank one stops that.
  [[ "$header" == *" menu "* ]] && COMPREPLY+=(" ")
  return 0
}
complete -o nospace -F _kitshn kitshn
`;

const FISH = `# kitshn completion for fish. Load it in ~/.config/fish/config.fish:
#   kitshn completion fish | source
function __kitshn_complete
    set -l words (commandline -opc)
    set -l current (commandline -ct)
    set -l program $words[1]
    set -e words[1]
    set -l lines ($program ${COMPLETE_COMMAND} --shell fish -- $words "$current" 2>/dev/null)
    set -q lines[1]; or return
    set -l header (string split ' ' -- (string split -f1 \\t -- (string sub -s 2 -- $lines[1])))
    set -e lines[1]
    for line in $lines
        printf '%s\\n' $line
    end
    if contains -- command $header
        set -l at (contains -i -- -- $words)
        complete -C (string join ' ' -- (string escape -- $words[(math $at + 1)..-1]) "$current")
    else if contains -- dirs $header
        __fish_complete_directories "$current"
    else if contains -- files $header
        __fish_complete_path "$current"
    end
end
complete -c kitshn -f -a '(__kitshn_complete)'
`;

const POWERSHELL = `# kitshn completion for PowerShell. Load it in $PROFILE:
#   kitshn completion powershell | Out-String | Invoke-Expression
$global:KitshnCompleter = {
  param($word, $ast, $cursor)
  $typed = @($ast.CommandElements | Where-Object { $_.Extent.StartOffset -lt $cursor })
  $words = @($typed | Select-Object -Skip 1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $_.Value } else { $_.Extent.Text }
  })
  if ($typed[-1].Extent.EndOffset -lt $cursor) { $words += '' }
  # Base64, because PowerShell drops an empty argument and changes quotes in one.
  $line = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($words -join [char]0))
  $encoding = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $lines = @(& $typed[0].Extent.Text ${COMPLETE_COMMAND} --shell powershell -- $line 2>$null)
  } finally { [Console]::OutputEncoding = $encoding }
  if (-not $lines) { return }
  $header = " $(($lines[0] -split [char]9)[0].Substring(1)) "
  if ($header -like '* command *') {
    $at = @($typed | Where-Object { $_.Extent.Text -eq '--' })[0].Extent.EndOffset
    $rest = $ast.Extent.Text.PadRight($cursor - $ast.Extent.StartOffset).Substring($at - $ast.Extent.StartOffset, $cursor - $at).TrimStart()
    return (TabExpansion2 $rest $rest.Length).CompletionMatches
  }
  foreach ($line in $lines | Select-Object -Skip 1) {
    $value, $about = $line -split [char]9
    # In quotes unless it is plain, so a name never runs or splits.
    $text = if ($value -match '^[A-Za-z0-9_./:=+-]+$') { $value } else { "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($value) + "'" }
    $tip = if ($about[0]) { $about[0] } else { $value }
    [System.Management.Automation.CompletionResult]::new($text, $value, 'ParameterValue', $tip)
  }
  if ($header -match ' (files|dirs) ') { [System.Management.Automation.CompletionCompleters]::CompleteFilename($word) }
}
Register-ArgumentCompleter -Native -CommandName kitshn -ScriptBlock $global:KitshnCompleter
`;

/** The script of `kitshn completion <shell>`. */
export const completionScript = (shell: Shell): string =>
  ({ zsh: ZSH, bash: BASH, fish: FISH, powershell: POWERSHELL })[shell];

// ── what a Tab completes ────────────────────────────────────────────────────

export interface Candidate {
  readonly value: string;
  readonly about?: string;
  /** The heading that it stands under. */
  readonly group: string;
  /** The word goes on after it, such as `box:`. */
  readonly open?: true;
  /** The id of what a name stands for, which finds it too. */
  readonly id?: string;
  /** Other texts that find it, such as the title of a card. */
  readonly also?: readonly string[];
}

type Kind = Extract<Completes, string>;
/** Names that a word takes from kitshn, with the words before it. */
export interface Wants {
  readonly kind: Exclude<Kind, "text" | "file" | "dir" | "shell" | "command" | "level">;
  readonly before: readonly string[];
  readonly look?: readonly string[];
}

/** The kinds that never go to the disk, or that only kitshn knows now. */
const LIVE: ReadonlySet<string> = new Set(["member", "store-key", "ask", "job", "wire"]);
export const isLive = (wants: Wants) => LIVE.has(wants.kind);

export interface Plan {
  readonly candidates: readonly Candidate[];
  readonly wants: Wants | null;
  readonly files: "files" | "dirs" | null;
  /** The words after `--` are a command of their own. */
  readonly command: boolean;
  /** What goes here, for a word that only a person knows. */
  readonly note: string;
  /** What stays before each candidate: `a,b,` of `--secrets a,b,c`, or `--window=`. */
  readonly prefix: string;
  /** The word under the cursor, after `prefix`. */
  readonly current: string;
  readonly server: string | null;
  readonly asMachine: boolean;
}

const NONE = { candidates: [], wants: null, files: null, command: false, note: "", prefix: "" };

/** The text of a name with every C0 and C1 control character (ESC, BEL, tab, newline, DEL...) left out. */
export const printable = (text: string): string => text.replace(/\p{Cc}/gu, "");

/** The words of a line as the shell passes them, the last one being the word under the cursor, and where that starts. */
export function shellWords(line: string): { readonly words: readonly string[]; readonly at: number } {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  let at = line.length;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    const next = line[index + 1];
    if (quote === null && /\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (word === null) at = index;
    word ??= "";
    if (char === quote) quote = null;
    else if (quote === null && (char === "'" || char === '"')) quote = char;
    else if (
      char === "\\" &&
      next !== undefined &&
      (quote === null || (quote === '"' && '"\\$`'.includes(next)))
    ) {
      word += next;
      index++;
    } else word += char;
  }
  return { words: [...words, word ?? ""], at: word === null ? line.length : at };
}
/** One word as the shell passes it: zsh and fish hand it over as typed, so `'my store'` names `my store`. */
export const shellUnquote = (word: string): string => shellWords(word).words.join(" ");

/** The flag of a word such as `--json`, `-n` or `--server=x` among `flags`. */
const flagOf = (word: string, flags: readonly FlagSpec[]) =>
  flags.find((flag) =>
    word.startsWith("--") ? flag.name === word.slice(2).split("=")[0] : word === `-${flag.short}`,
  );

const list = (values: readonly string[], group = "Values"): Candidate[] =>
  values.map((value) => ({ value, group }));

function commandCandidates(scope: Scope): Candidate[] {
  const seen = new Set<string>();
  const specs = specsOf(scope).filter((spec) => !spec.hidden && !seen.has(spec.name) && seen.add(spec.name));
  return GROUPS.flatMap((group) =>
    specs
      .filter((spec) => spec.group === group)
      .map((spec) => ({ value: spec.name, about: spec.summary, group })),
  );
}

type Word = Partial<Omit<Plan, "server" | "asMachine">>;

/** What a word that completes to `completes` offers, with the words before it. `about`: what goes here. */
function planOf(
  completes: Completes,
  about: string,
  current: string,
  before: readonly string[],
  scope: Scope,
): Word {
  const wants = (kind: Wants["kind"], look?: readonly string[]): Word => ({
    wants: { kind, before, ...(look === undefined ? {} : { look }) },
  });
  const after = (at: number) => ({ prefix: current.slice(0, at + 1), current: current.slice(at + 1) });
  if (typeof completes === "object") {
    if ("text" in completes) return { note: completes.text };
    return "look" in completes
      ? wants("card", completes.look)
      : { candidates: list("values" in completes ? completes.values : completes.like) };
  }
  switch (completes) {
    case "text":
      return { note: about };
    case "file":
      return { files: "files" };
    case "dir":
      return { files: "dirs" };
    case "level":
      return { candidates: list(LEVELS) };
    case "shell":
      return { candidates: list(COMPLETION_SHELLS) };
    case "command":
      return { candidates: commandCandidates(scope) };
    case "cp-end": {
      const machine = remoteEndpoint(current);
      if (machine !== null) return { note: `a path on ${machine}` };
      return { files: "files", ...wants("cp-end") };
    }
    case "ssh-end":
      return { ...wants("machine"), ...after(current.lastIndexOf("@")) };
    case "stores":
      return { ...wants("store"), ...after(current.lastIndexOf(",")) };
    default:
      return wants(completes);
  }
}

/**
 * What the last word of `words` (the words after the program, the last one being the word under the cursor, maybe
 * empty) completes to, and whose names the line asks for: its `--server` and `--as-machine`.
 */
export function planCompletion(words: readonly string[], scope: Scope): Plan {
  const current = words.at(-1) ?? "";
  const before = commandFirst(words.slice(0, -1));
  let command: string | null = null;
  let server: string | null = null;
  let asMachine = false;
  let pending: FlagSpec | null = null;
  let open: FlagSpec | null = null;
  let kind: string | undefined;
  const positionals: string[] = [];
  const used = new Set<string>();

  /** The forms of the command that the line can still mean, the usual one first. */
  const forms = (): readonly CommandSpec[] => {
    if (command === null) return [];
    const [first] = positionals;
    const fits = specsNamed(command, scope).filter(
      (spec) =>
        [...used].every((name) => flagsFor(spec, scope).some((flag) => flag.name === name)) &&
        (first === undefined || spec.args !== undefined || spec.subcommands !== undefined),
    );
    const own = fits.filter((spec) => spec.subcommands?.some((sub) => sub.name === first));
    return own.length > 0 ? own : fits;
  };
  const flagsOfLine = () =>
    command === null
      ? scope === "daemon"
        ? [AS_MACHINE_FLAG]
        : []
      : specsNamed(command, scope).flatMap((spec) => flagsFor(spec, scope));
  const plan = (word: Word): Plan => ({ ...NONE, current, server, asMachine, ...word });

  for (const [index, word] of before.entries()) {
    if (pending !== null) {
      if (pending.name === "kind") kind = word;
      if (pending.name === "server") server = word;
      pending = null;
      continue;
    }
    if (word === "--") {
      const [form] = forms();
      const sub = form?.subcommands?.find((each) => each.name === positionals[0]);
      return plan({ command: (sub ?? form)?.passthrough === true });
    }
    if (word.startsWith("-") && word !== "-") {
      const flag =
        command === null
          ? (prefixValueFlag(word, before[index + 1] ?? current, scope) ?? flagOf(word, flagsOfLine()))
          : flagOf(word, flagsOfLine());
      const equals = word.indexOf("=");
      if (flag !== undefined) used.add(flag.name);
      if (flag?.name === AS_MACHINE_FLAG.name) asMachine = true;
      if (flag?.name === "kind" && equals > 0) kind = word.slice(equals + 1);
      if (word.startsWith("--server=")) server = word.slice(equals + 1);
      if (flag?.value !== undefined && equals < 0) {
        const next = before[index + 1];
        // The next word is the value of such a flag only if it is a number. The last one can still be either.
        if (flag.bare === undefined || isSeconds(next)) pending = flag;
        else if (next === undefined && /^\d*$/.test(current)) open = flag;
      }
      continue;
    }
    if (command === null) command = word;
    else positionals.push(word);
  }

  const value = (flag: FlagSpec, text: string, prefix: string) => {
    const word =
      flag.completes === undefined ? {} : planOf(flag.completes, flag.about, text, positionals, scope);
    // A flag before the command may name a local path, but nobody knows yet whom a name would be for.
    return plan({
      current: text,
      ...word,
      prefix: prefix + (word.prefix ?? ""),
      ...(command === null ? { wants: null } : {}),
    });
  };
  if (pending !== null) return value(pending, current, "");
  const equals = current.startsWith("--") ? current.indexOf("=") : -1;
  if (equals > 0) {
    const flag =
      command === null
        ? prefixValueFlag(current.slice(0, equals), undefined, scope)
        : flagOf(current, flagsOfLine());
    return flag === undefined
      ? plan({})
      : value(flag, current.slice(equals + 1), current.slice(0, equals + 1));
  }

  const [form] = forms();
  if (command !== null && form === undefined) return plan({});
  const sub = form?.subcommands?.find((each) => each.name === positionals[0]);
  /** The flags that can still come. */
  const flags = (): Candidate[] => {
    const all =
      form === undefined
        ? [
            ...flagsOfLine(),
            HELP_FLAG,
            ...(scope === "daemon" ? [{ name: "version", about: "print the version" }] : []),
          ]
        : flagsFor(form, scope, positionals.length === 0 ? undefined : (sub?.name ?? ""));
    const excluded = (flag: FlagSpec) =>
      all.some(
        (other) => used.has(other.name) && (other.not?.includes(flag.name) || flag.not?.includes(other.name)),
      );
    return all
      .filter((flag) => (flag.multiple || !used.has(flag.name)) && !excluded(flag))
      .map((flag) => ({ value: `--${flag.name}`, about: flag.about, group: "Flags" }));
  };
  if (current.startsWith("-")) return plan({ candidates: [...separator(), ...flags()] });
  if (form === undefined) return plan({ candidates: commandCandidates(scope) });

  /** `--`, once everything before it is there. */
  function separator(): Candidate[] {
    const spec = sub ?? form;
    const blocked = form?.flags.some((flag) => used.has(flag.name) && flag.not?.includes("--"));
    const about = "then the command to run";
    return spec?.passthrough && ready(spec) && !blocked ? [{ value: "--", about, group: "Command" }] : [];
  }
  function ready(spec: Pick<CommandSpec, "arity">) {
    const [min] = typeof spec.arity === "object" ? spec.arity : [spec.arity ?? 0];
    return positionals.length - (sub === undefined ? 0 : 1) >= min;
  }

  const offers = forms().map((spec): Word => {
    if (positionals.length === 0 && spec.subcommands !== undefined) {
      const own = spec.args?.[0] === undefined ? {} : planOf(spec.args[0], "", current, [], scope);
      const subs = spec.subcommands.map((each) => ({
        value: each.name,
        about: each.about,
        group: "Subcommands",
      }));
      return { ...own, candidates: [...subs, ...(own.candidates ?? [])] };
    }
    const at = sub ?? spec;
    const operands = sub === undefined ? positionals : positionals.slice(1);
    const max = typeof at.arity === "object" ? at.arity[1] : (at.arity ?? 0);
    const completes =
      at.args?.[operands.length] ?? (operands.length < max && !at.passthrough ? at.args?.at(-1) : undefined);
    if (completes === undefined) return {};
    if (completes === "target" && kind !== undefined && kind !== "card") {
      if (kind === "action") return { wants: { kind: "target", before: operands, look: ["action"] } };
      if (kind === "site") return planOf({ look: ["site"] }, "", current, operands, scope);
      if (kind === "page") return planOf({ look: ["site", "file"] }, "", current, operands, scope);
      if (kind === "vault") return planOf("store", "", current, operands, scope);
      return kind === "machine" || kind === "room" || kind === "member"
        ? { wants: { kind, before: operands } }
        : {};
    }
    return planOf(completes, "", current, operands, scope);
  });
  const merged = offers.reduce<Word>(
    (all, word) => ({ ...word, ...all, candidates: [...(all.candidates ?? []), ...(word.candidates ?? [])] }),
    {},
  );
  // Once every word that must come is there, a flag can come too.
  const needsSub = form.subcommands !== undefined && form.arity === undefined && sub === undefined;
  const next = !needsSub && ready(sub ?? form) ? [...separator(), ...flags()] : [];
  const values = open?.completes === undefined ? undefined : planOf(open.completes, "", current, [], scope);
  return plan({
    ...merged,
    candidates: [...(values?.candidates ?? []), ...(merged.candidates ?? []), ...next],
  });
}

// ── names from kitshn ───────────────────────────────────────────────────────

/** The names that completion keeps on this computer: no config, no value, no Member and nothing secret. */
export interface Names {
  readonly machines: readonly { readonly id: string; readonly label: string; readonly online: boolean }[];
  readonly cards: readonly {
    readonly id: string;
    readonly label: string;
    /** What the card is (`cardLook`), such as `compose` or `vault`. */
    readonly look: string;
    readonly room: string;
    /** The card is a store of `kitshn vault`. */
    readonly vault?: true;
    readonly actions?: readonly {
      readonly id: string;
      readonly label: string;
      readonly params: Readonly<Record<string, DiscoveryParam>>;
    }[];
  }[];
  readonly rooms: readonly { readonly id: string; readonly label: string }[];
  readonly ops: readonly { readonly id: string; readonly about: string }[];
}

/** Why there are no names. */
export type Why = "signed-out" | "offline" | "refused" | "slow" | "no-server" | "no-folder";

/** One line for a person, with the command that helps. */
const NOTES: Readonly<Record<Why, string>> = {
  "signed-out": "Not signed in, so there are no names. Run kitshn login.",
  offline: "kitshn does not answer. Check the connection, then kitshn whoami.",
  refused: "You cannot read the names of this kitshn. Run kitshn whoami to see who you are.",
  slow: "Reading the names from kitshn. Press Tab again in a moment.",
  "no-folder": "The cache folder of kitshn is not yours alone, so it keeps no names there.",
  "no-server": "No kitshn is named. Set KITSHN_SERVER or pass --server <url>.",
};

export function paramHint(param: DiscoveryParam) {
  const choice = choicesFor(param, {}, null);
  switch (choice.kind) {
    case "enum":
      return choice.values.join(" | ");
    case "int":
      return "integer " + choice.min + "…" + choice.max;
    case "string":
      return "text up to " + choice.maxLength + " characters matching " + choice.pattern;
    default:
      return "unavailable";
  }
}

/** What to say of a name that several have, or nothing: a person has to name one of them by its id. */
const several = (found: readonly { readonly id: string }[], word: string) =>
  found.length > 1
    ? `${found.length} cards are named ${word}: use ${found.map(({ id }) => id).join(" or ")}.`
    : "";

/** The candidates of a word that the kept names answer, and a note. */
export function namedCandidates(wants: Wants, names: Names): { candidates: Candidate[]; note?: string } {
  const { kind, before, look } = wants;
  const words = wordsFor<{ readonly id: string; readonly label: string }>(
    cardsAndMachines(names.machines, names.cards),
  );
  const machine = (suffix = "", among: typeof words = wordsFor(names.machines)): Candidate[] =>
    names.machines.map((each) => ({
      value: among.get(each)! + suffix,
      about: each.online ? "online" : "offline",
      group: "Machines",
      id: each.id,
      also: [each.label],
      ...(suffix === "" ? {} : { open: true as const }),
    }));
  const cards = (among: Names["cards"], group = "Cards"): Candidate[] =>
    among
      .filter((card) => card.look !== "place")
      .map((card) => {
        const word = words.get(card)!;
        // `--secrets` takes several, with a comma between them.
        const value = group === "Stores" && word.includes(",") ? card.id : word;
        const title = value === card.label ? "" : `${card.label} · `;
        const where = value === card.id && value !== slugOf(card.label) ? ` in ${card.room}` : "";
        return { value, about: title + card.look + where, group, id: card.id, also: [card.label] };
      });
  switch (kind) {
    case "machine":
      return { candidates: machine() };
    case "cp-end":
      return { candidates: machine(":") };
    case "card": {
      const some = look === undefined ? names.cards : names.cards.filter((card) => look.includes(card.look));
      return {
        candidates: [
          ...(look === undefined || look.includes("place") ? machine("", words) : []),
          ...cards(some),
        ],
      };
    }
    case "action-card":
      return { candidates: cards(names.cards.filter((card) => card.actions !== undefined)) };
    case "store":
      return {
        candidates: cards(
          names.cards.filter((card) => card.vault),
          "Stores",
        ),
      };
    case "room": {
      const rooms = wordsFor(names.rooms);
      return {
        candidates: names.rooms.map((room) => ({
          value: rooms.get(room)!,
          about: rooms.get(room) === room.label ? "" : room.label,
          group: "Rooms",
          id: room.id,
          also: [room.label],
        })),
      };
    }
    case "op":
    case "tool":
    case "wire-op": {
      // These need the name of an Action or a key before they describe the permission of a Wire.
      const partial = kind === "wire-op" ? ["action.run", "secrets.read", "values.read"] : [];
      return {
        candidates: names.ops
          .filter(({ id }) => !partial.includes(id))
          .map(({ id, about }) => ({ value: id, about, group: "Operations" })),
      };
    }
    case "target": {
      // `--kind action` finds the Actions of every card. Without it, a line names a card or a machine.
      const actions = names.cards.flatMap((card) =>
        (card.actions ?? []).map(({ id }) => ({ value: id, about: card.label, group: "Actions" })),
      );
      return {
        candidates: look?.includes("action") ? actions : [...machine("", words), ...cards(names.cards)],
      };
    }
    case "action":
    case "param": {
      const found = named(cardsAndMachines(names.machines, names.cards), before[0] ?? "");
      if (found.length !== 1) return { candidates: [], note: several(found, before[0] ?? "") };
      const actions = names.cards.find((card) => card.id === found[0]!.id)?.actions ?? [];
      if (kind === "action")
        return {
          candidates: actions.map(({ id, label }) => ({ value: id, about: label, group: "Actions" })),
        };
      const used = new Set(before.slice(2).map((pair) => pair.split("=")[0]));
      return {
        candidates: Object.entries(actions.find(({ id }) => id === before[1])?.params ?? {}).flatMap(
          ([name, param]): Candidate[] => {
            if (used.has(name)) return [];
            const choice = choicesFor(param, {}, null);
            const open = { value: `${name}=`, about: paramHint(param), group: "Inputs", open: true as const };
            // The values stand behind their name, so `area=` already finds them.
            return choice.kind === "enum" && choice.values.length <= 20
              ? [open, ...choice.values.map((value) => ({ value: `${name}=${value}`, group: "Inputs" }))]
              : [open];
          },
        ),
      };
    }
    default:
      return { candidates: [] };
  }
}

// ── the names on this computer ──────────────────────────────────────────────

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The cache folder of the CLI: `$XDG_CACHE_HOME/kitshn` when it is set, else `~/Library/Caches/kitshn` on macOS,
 * `%LOCALAPPDATA%\kitshn\Cache` on Windows and `~/.cache/kitshn` elsewhere.
 */
export function cacheDir(env: Env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  // The XDG spec ignores a relative path, which would put the cache in whatever folder the shell is in.
  const xdg = env["XDG_CACHE_HOME"];
  if (xdg && isAbsolute(xdg)) return join(xdg, "kitshn");
  if (platform === "darwin") return join(home, "Library", "Caches", "kitshn");
  if (platform === "win32")
    return join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "kitshn", "Cache");
  return join(home, ".cache", "kitshn");
}

/** Whose names a line asks for, and where they are kept. */
export interface Caller {
  readonly server: string;
  readonly file: string;
  /** The files that a new or a removed `kitshn login` changes, as they are now; null when no login names the caller. */
  readonly stamp: string | null;
  /** The same files at the time of the call. */
  readonly stampNow: () => string | null;
}

/** The caller of a joined machine: its server, and who `--as-machine` is. */
export interface Machine {
  readonly server: string;
  readonly clientId: string;
}

/** The subject of an attestation without its expiry, so a renewed one is the same caller. */
function subjectOf(token: string): string {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"));
    if (isRecord(payload)) return JSON.stringify({ ...payload, exp: 0 });
  } catch {
    // Another kind of token names itself.
  }
  return token;
}

const stampOf = (files: readonly string[]) =>
  files
    .map((file) => {
      const info = statSync(file, { throwIfNoEntry: false });
      return info === undefined ? "-" : `${info.mtimeMs}/${info.ino}`;
    })
    .join(" ");

/**
 * The caller of a line, from its `--server` and `--as-machine` and the environment, or null when no kitshn is named.
 * Only a hash of the credentials names the file. Credentials of the environment count only for the server of the
 * environment, because a Tab never sends them to another one.
 */
export function callerOf(
  line: Pick<Plan, "server" | "asMachine">,
  env: Env,
  machine: Machine | null,
): Caller | null {
  const ambient = env["KITSHN_SERVER"] || machine?.server || "";
  const server = line.server ?? ambient;
  if (!isServerUrl(server)) return null;
  const { origin } = new URL(server);
  const own = isServerUrl(ambient) && new URL(ambient).origin === origin;
  const mine = own ? env : stripAmbientCredentials(env);
  let who: string | null = null;
  if (mine["KITSHN_ATTEST"]) who = subjectOf(mine["KITSHN_ATTEST"]);
  else if (mine["KITSHN_ATTEST_FILE"])
    try {
      who = subjectOf(readFileSync(mine["KITSHN_ATTEST_FILE"], "utf8").trim());
    } catch {
      who = "no attestation";
    }
  else if (serviceToken(mine) !== null) who = JSON.stringify(serviceToken(mine));
  // Nobody presses Tab in a workflow, and all repositories on one runner would look the same.
  else if (hasOidc(mine)) return null;
  else if (line.asMachine) who = `machine ${machine?.clientId}`;
  const config = configDir(env);
  const key = createHash("sha256")
    .update(JSON.stringify(["names-1", origin, who, who === null ? config : ""]))
    .digest("hex")
    .slice(0, 32);
  const keyring =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Keychains", "login.keychain-db")
      : join(homedir(), ".local", "share", "keyrings");
  const stampNow = () => (who === null ? stampOf([config, join(config, "login.json"), keyring]) : null);
  return {
    server,
    file: join(cacheDir(env), "complete", `${key}.json`),
    stamp: stampNow(),
    stampNow,
  };
}

/** The person of a login and when it ends, or null with no login. */
export async function personOf(login: LoginStore, server: string) {
  const tokens = await login.read(new URL(server).origin);
  if (tokens === null) return null;
  const { exp, email } = jwtClaims(tokens.kitshn);
  const name = email ?? tokens.identity?.person.member ?? tokens.kitshn;
  return {
    who: createHash("sha256").update(name).digest("hex"),
    until: exp === null ? null : exp * 1000,
  };
}

/** The file of one caller: names, or why there are none. */
export interface Kept {
  readonly names?: Names;
  readonly why?: Why;
  readonly stamp: string | null;
  readonly who: string | null;
  /** When the login ends that read them. */
  readonly until: number | null;
}

/** The flag that opens a file only when it is no symlink; 0 on Windows, which has none. */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * Whether `dir` is a cache folder of this user only: made 0700 when missing, a real folder (no symlink) of this user,
 * and narrowed to 0700 when it is wider. A folder of another user is no cache.
 */
function ownFolder(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory()) return false;
    if (process.platform === "win32") return true;
    if (info.uid !== process.getuid?.()) return false;
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** Writes `kept` through a new random 0600 file and a rename, so a symlink there is replaced, never followed. */
export function keep(file: string, kept: Kept, now = Date.now()) {
  const dir = join(file, "..");
  if (!ownFolder(dir)) return;
  for (const name of readdirSync(dir)) {
    const old = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (old?.isFile() && now - old.mtimeMs > KEEP_MS) rmSync(join(dir, name), { force: true });
  }
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
  try {
    writeSync(fd, JSON.stringify(kept));
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
}

/** The kept file, or null when it is missing, a symlink, or broken. */
function readKept(file: string): Kept | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const kept: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return isRecord(kept) ? (kept as unknown as Kept) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Rejects after `ms`, so a Tab never waits longer on kitshn. */
export const within = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), ms);
    promise.then(
      (value) => (clearTimeout(timer), resolve(value)),
      (error: unknown) => (clearTimeout(timer), reject(error)),
    );
  });

/**
 * The names of a caller. Kept names answer at once, and `refresh` reads them again for the next Tab when they are not
 * fresh. With none, or after another login, it waits for `refresh`, for at most `waitMs`.
 */
export async function keptNames(
  caller: Caller,
  login: LoginStore,
  refresh: () => Promise<unknown>,
  waitMs: number,
  now = Date.now(),
): Promise<Names | Why> {
  const { file, stamp } = caller;
  const lock = `${file}.lock`;
  if (!ownFolder(join(file, ".."))) return "no-folder";
  // A keychain can take its time too.
  const until = performance.now() + waitMs;
  const inTime = <T>(promise: Promise<T>) => within(promise, until - performance.now()).catch(() => null);
  /** The kept file if it is for this caller: the names of a login only while that login lives and nobody else signed in. */
  const read = async (): Promise<Kept | null> => {
    const kept = readKept(file);
    if (kept?.names === undefined) return kept;
    if (kept.until !== null && kept.until <= Date.now()) return null;
    // The files of the login did not change, so nobody signed in or out. Else only the login itself can say who it is.
    if (kept.stamp === stamp) return kept;
    const person = await personOf(login, caller.server).catch(() => null);
    if (person === null || person.who !== kept.who) return null;
    keep(file, { ...kept, stamp }, now);
    return kept;
  };
  const kept = await inTime(read());
  /** Starts the one read of this caller, which frees the lock, or answers null while another Tab has one running. */
  const start = (): Promise<unknown> | null => {
    const running = statSync(lock, { throwIfNoEntry: false });
    if (running !== undefined && now - running.mtimeMs > REFRESH_MS) rmSync(lock, { force: true });
    try {
      closeSync(openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600));
    } catch {
      return null;
    }
    // What is there is not for this caller, so nobody may find it once the read ends without an answer.
    if (kept?.names === undefined) rmSync(file, { force: true });
    return refresh();
  };
  if (kept?.names !== undefined) {
    const age = now - statSync(file).mtimeMs;
    // The clock of a file is finer than ours, so a new one can look a moment ahead.
    if (age > FRESH_MS || age < -1000) {
      // The new time keeps the next Tabs from starting another one.
      utimesSync(file, now / 1000, now / 1000);
      void start()?.catch(() => {});
    }
    return kept.names;
  }
  const other = async () => {
    while (existsSync(lock) && performance.now() < until) await new Promise((done) => setTimeout(done, 20));
  };
  await inTime(start() ?? other());
  const fresh = await inTime(read());
  return fresh?.names ?? fresh?.why ?? "slow";
}

// ── one Tab ─────────────────────────────────────────────────────────────────

/** The words of `kitshn __complete`: one Tab of a shell, or a read of the names for the next one. */
export type Tab =
  | { readonly refresh: true; readonly plan: Pick<Plan, "server" | "asMachine"> }
  | {
      readonly refresh: false;
      readonly shell: Shell;
      readonly plan: Plan;
      /** What bash keeps of the word under the cursor, because it splits a word at `:` and `=`. */
      readonly held: string;
    };

export function tabOf(argv: readonly string[], scope: Scope): Tab | null {
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const flag = (name: string) => (own.includes(name) ? (own[own.indexOf(name) + 1] ?? "") : null);
  if (own.includes("--refresh"))
    return {
      refresh: true,
      plan: { server: flag("--server"), asMachine: own.includes(`--${AS_MACHINE_FLAG.name}`) },
    };
  const shell = flag("--shell") ?? undefined;
  if (!isShell(shell)) return null;
  const tail = split < 0 ? [] : argv.slice(split + 1);
  const cur = flag("--cur");
  if (shell === "powershell") {
    const words = Buffer.from(tail[0] ?? "", "base64")
      .toString("utf8")
      .split("\0");
    return { refresh: false, shell, plan: planCompletion(words, scope), held: "" };
  }
  if (cur === null)
    return {
      refresh: false,
      shell,
      plan: planCompletion(tail.map(shellUnquote), scope),
      held: "",
    };
  const line = tail[0] ?? "";
  const { words, at } = shellWords(line);
  const typed = line.slice(at);
  const held = typed.endsWith(cur) ? shellUnquote(typed.slice(0, typed.length - cur.length)) : "";
  return { refresh: false, shell, plan: planCompletion(words, scope), held };
}

/** The candidates that the typed word can mean: one of their texts starts with it, else a word inside one does. */
export function matching(candidates: readonly Candidate[], typed: string): readonly Candidate[] {
  const wanted = typed.toLowerCase();
  if (wanted === "") return candidates;
  const texts = (each: Candidate) =>
    [each.value, each.id ?? "", ...(each.also ?? [])].map((text) => text.toLowerCase());
  const starting = candidates.filter((each) => texts(each).some((text) => text.startsWith(wanted)));
  if (starting.length > 0) return starting;
  return candidates.filter((each) =>
    texts(each).some((text) => text.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(wanted))),
  );
}

export interface TabIo {
  /** The kept names of the caller of the line. */
  readonly names: (waitMs: number) => Promise<Names | Why>;
  /** The candidates that only kitshn knows now. Without it, `answerTab` answers null for them. */
  readonly live?: (wants: Wants, names: Names | null, waitMs: number) => Promise<readonly Candidate[] | Why>;
}

/** The lines that answer one Tab (the protocol above the scripts), or null when it needs `live`. */
export async function answerTab(tab: Extract<Tab, { refresh: false }>, io: TabIo): Promise<string[] | null> {
  const { plan, shell, held } = tab;
  const { wants } = plan;
  // One limit for the whole Tab: a keychain, the names and a live read share it.
  const until = performance.now() + REMOTE_TIMEOUT_MS;
  const left = () => Math.max(0, Math.ceil(until - performance.now()));
  if (wants !== null && isLive(wants) && io.live === undefined) return null;
  let found: { readonly candidates: readonly Candidate[]; readonly note?: string | undefined } = {
    candidates: [],
  };
  if (wants !== null) {
    // Members, Asks and Wires come from one read of their own. A Job or a key needs the card first.
    const needs = !isLive(wants) || wants.kind === "job" || wants.kind === "store-key";
    const names = needs ? await io.names(left()) : null;
    if (typeof names === "string") found = { candidates: [], note: NOTES[names] };
    else if (!isLive(wants)) found = namedCandidates(wants, names!);
    else {
      const live = await io.live!(wants, names, left());
      found = typeof live === "string" ? { candidates: [], note: NOTES[live] } : { candidates: live };
    }
  }
  // A flag stands last, after the names.
  const all = [...plan.candidates];
  const at = all.findIndex((each) => each.group === "Command" || each.group === "Flags");
  all.splice(at < 0 ? all.length : at, 0, ...found.candidates);
  const unique = new Map<string, Candidate>();
  for (const each of matching(all, plan.current)) {
    // fish matches again by itself, so an id that somebody types stays one there.
    const typedId =
      shell === "fish" &&
      plan.current !== "" &&
      !each.value.toLowerCase().startsWith(plan.current.toLowerCase()) &&
      each.id?.toLowerCase().startsWith(plan.current.toLowerCase())
        ? each.id
        : undefined;
    const value = printable(plan.prefix + (typedId ?? each.value));
    if (value !== "" && value.startsWith(held) && !unique.has(value)) unique.set(value, { ...each, value });
  }
  const shown = [...unique.values()];
  const none = wants !== null && shown.length === 0 && plan.files === null;
  const note =
    found.note ||
    plan.note ||
    (none ? (plan.current ? `No match for ${plan.current}.` : "Nothing to choose here.") : "");
  const typed = (plan.prefix + plan.current).toLowerCase();
  const start = shown.reduce((common, { value }) => {
    let end = 0;
    while (end < common.length && common[end] === value[end]) end++;
    return common.slice(0, end);
  }, shown[0]?.value ?? "");
  const directives = [
    ...(plan.files === null ? [] : [plan.files]),
    ...(plan.command ? ["command"] : []),
    ...(shown.length > 1 && !start.toLowerCase().startsWith(typed) ? ["menu"] : []),
  ];
  return [
    `:${directives.join(" ")}${note ? `\t${printable(note)}` : ""}`,
    ...shown.map(({ value, about = "", group, open }) => {
      const text = printable(about);
      if (shell === "fish") return text === "" ? value : `${value}\t${text}`;
      return [value.slice(held.length), text, group, open ? "1" : ""].join("\t");
    }),
  ];
}

/**
 * Answers a Tab without the app CLI: from the registry and the kept names, which another process of `self` reads again.
 * null: only kitshn knows the names now, so the app CLI answers (`complete` of cli.ts).
 */
export async function quickTab(
  tab: Tab | null,
  env: Env,
  machine: () => Machine | null,
  self: readonly string[],
  login: LoginStore = systemStore(env),
): Promise<string[] | null> {
  if (tab === null) return null;
  if (tab.refresh) {
    // It keeps nothing alive: a read that is done ends the process before.
    setTimeout(() => process.exit(1), REFRESH_MS).unref();
    return null;
  }
  return answerTab(tab, {
    names: async (waitMs) => {
      const { server, asMachine } = tab.plan;
      const caller = callerOf(tab.plan, env, machine());
      if (caller === null) return "no-server";
      const args = [
        COMPLETE_COMMAND,
        "--refresh",
        ...(server === null ? [] : ["--server", server]),
        ...(asMachine ? [`--${AS_MACHINE_FLAG.name}`] : []),
      ];
      // The words of the line stay out of it: another user could read them in the process list.
      const refresh = () =>
        new Promise<void>((done) => {
          const child = spawn(self[0]!, [...self.slice(1), ...args], {
            env,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.once("exit", () => done());
          child.once("error", () => done());
          child.unref();
        });
      return keptNames(caller, login, refresh, waitMs);
    },
  });
}
