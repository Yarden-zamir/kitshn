// Shell completion: `kitshn completion <shell>` prints a script, and the script runs the hidden
// `kitshn __complete --shell <shell> -- <words...>` on each Tab. The static part comes from the command registry
// (commands.ts). Names from kitshn (machines, cards, Actions, stores, ops, tools, Rooms, Asks) come with the
// identity the command line would use, within `REMOTE_TIMEOUT_MS`, and stay in a short cache, so rapid Tabs answer at
// once. A Tab never prints an error, never waits on an Ask and never asks to log in: any failure completes nothing.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  AS_MACHINE_FLAG,
  COMPLETION_SHELLS,
  HELP_FLAG,
  commandFirst,
  commandNames,
  prefixValueFlag,
  flagsFor,
  specsNamed,
  type Completes,
  type FlagSpec,
  type Scope,
} from "./commands.ts";
import { LEVELS } from "@kitshn/core/client";
import { choicesFor, describeTarget, type DiscoveryParam } from "@kitshn/core/discovery";
import { discoverySupport, paramHint, passiveState, supportsPassive } from "./discover.ts";
import { AskedError, callData, isRecord } from "./common.ts";
import type { McpTarget } from "./tool.ts";
import { readState } from "./remote.ts";
import type { OpClient } from "./client.ts";
import { isVault, matchingStores, slugOf } from "./vault.ts";

export type Shell = "zsh" | "bash" | "fish";
export const isShell = (value: string | undefined): value is Shell =>
  value !== undefined && COMPLETION_SHELLS.includes(value);

/** The hidden command that the scripts call. */
export const COMPLETE_COMMAND = "__complete";
/** How long one Tab waits for kitshn. */
export const REMOTE_TIMEOUT_MS = 1500;
/** The intent of every call of a Tab, for the approver of an older kitshn that does not know `NO_ASK_HEADER`. */
export const COMPLETION_INTENT = "shell completion (Tab)";
/** How long names from kitshn stay in the cache. */
export const CACHE_TTL_MS = 15_000;

// The protocol of `__complete`: the first line is a header, `:` and the directives (`files`, `dirs`, `nospace`) split
// by spaces; every other line is one candidate, `value<TAB>about` for zsh and fish and the value alone for bash. A
// candidate never holds a control character (`printable`), so it can neither break a line nor reach the terminal as
// an escape sequence, and the header keeps a card named `:files` a candidate like any other.
const ZSH = `#compdef kitshn
# kitshn completion for zsh. Load it in ~/.zshrc, after compinit:
#   eval "$(kitshn completion zsh)"
_kitshn() {
  local -a lines items
  local line value desc header
  lines=("\${(@f)$("\${words[1]}" ${COMPLETE_COMMAND} --shell zsh -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  header=" \${lines[1]#:} "
  for line in "\${(@)lines[2,-1]}"; do
    [[ -z "$line" ]] && continue
    value="\${line%%$'\\t'*}"
    desc=""
    [[ "$line" == *$'\\t'* ]] && desc="\${line#*$'\\t'}"
    # _describe reads a backslash as an escape and a colon as the end of the value.
    value="\${value//\\\\/\\\\\\\\}"
    value="\${value//:/\\\\:}"
    if [[ -n "$desc" ]]; then items+=("$value:$desc"); else items+=("$value"); fi
  done
  local ret=1
  if (( \${#items} )); then
    if [[ "$header" == *" nospace "* ]]; then _describe -t kitshn kitshn items -S '' && ret=0
    else _describe -t kitshn kitshn items && ret=0; fi
  fi
  if [[ "$header" == *" dirs "* ]]; then _files -/ && ret=0
  elif [[ "$header" == *" files "* ]]; then _files && ret=0; fi
  return ret
}
if [[ "\${funcstack[1]}" == _kitshn ]]; then _kitshn "$@"; else compdef _kitshn kitshn; fi
`;

// Known limit: bash splits words at the characters of COMP_WORDBREAKS (":" and "=" among them), so lines holding
// "--server <url>" or "<machine>:<path>" split around those characters. Revisit with _get_comp_words_by_ref if needed.
const BASH = `# kitshn completion for bash. Load it in ~/.bashrc:
#   eval "$(kitshn completion bash)"
_kitshn() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" line header="" first=1 quoted
  local -a names=()
  COMPREPLY=()
  while IFS= read -r line; do
    if [[ -n "$first" ]]; then header=" \${line#:} "; first=""; continue; fi
    [[ -n "$line" ]] && names+=("$line")
  done < <("\${COMP_WORDS[0]}" ${COMPLETE_COMMAND} --shell bash -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
  # Every candidate goes in as one %q-quoted shell word (never -o filenames, which leaves $(...) and \`...\` live
  # inside double quotes on bash 5 and does not exist on macOS bash 3.2), so a name never runs or splits on Enter.
  for line in "\${names[@]}"; do printf -v quoted '%q' "$line"; COMPREPLY+=("$quoted"); done
  if [[ "$header" == *" files "* || "$header" == *" dirs "* ]]; then
    local flag=-f
    [[ "$header" == *" dirs "* ]] && flag=-d
    while IFS= read -r line; do
      [[ -d "$line" ]] && line+="/"
      printf -v quoted '%q' "$line"
      COMPREPLY+=("$quoted")
    done < <(compgen "$flag" -- "$cur")
    compopt -o nospace 2>/dev/null
  fi
  [[ "$header" == *" nospace "* ]] && compopt -o nospace 2>/dev/null
  return 0
}
complete -F _kitshn kitshn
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
    set -l header (string split ' ' -- (string sub -s 2 -- $lines[1]))
    set -e lines[1]
    for line in $lines
        printf '%s\\n' $line
    end
    if contains -- dirs $header
        __fish_complete_directories "$current"
    else if contains -- files $header
        __fish_complete_path "$current"
    end
end
complete -c kitshn -f -a '(__kitshn_complete)'
`;

/** The script of `kitshn completion <shell>`. */
export const completionScript = (shell: Shell): string => ({ zsh: ZSH, bash: BASH, fish: FISH })[shell];

// ── what a Tab completes ────────────────────────────────────────────────────

export interface Candidate {
  readonly value: string;
  readonly about?: string;
}

/** A kind of name that comes from kitshn, with the word before it where it needs one. */
export type Dynamic =
  | {
      readonly kind:
        | "machine"
        | "card"
        | "member"
        | "action-card"
        | "store"
        | "stores"
        | "wire-op"
        | "op"
        | "tool"
        | "room"
        | "ask";
    }
  | {
      readonly kind: "param";
      readonly card: string;
      readonly action: string;
      readonly used: readonly string[];
      readonly key: string | null;
    }
  | { readonly kind: "target"; readonly type: "room" | "member" | "action" }
  | { readonly kind: "machine-path" }
  | { readonly kind: "action"; readonly card: string }
  | { readonly kind: "store-key"; readonly store: string };

/** The text of a name with every C0 and C1 control character (ESC, BEL, tab, newline, DEL...) left out. */
export const printable = (text: string): string =>
  [...text]
    .filter((char) => {
      const code = char.codePointAt(0)!;
      return code >= 0x20 && (code < 0x7f || code > 0x9f);
    })
    .join("");

/**
 * A word as the shell will pass it: zsh and bash hand the completion the words as typed, so `'my store'`,
 * `"my store"` and `my\ store` all name `my store`. An unclosed quote of the word under the cursor runs to its end.
 */
export function shellUnquote(word: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < word.length; index++) {
    const char = word[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else out += char;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && index + 1 < word.length && '"\\$`'.includes(word[index + 1]!))
        out += word[++index];
      else out += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "\\" && index + 1 < word.length) out += word[++index];
    else out += char;
  }
  return out;
}

export interface Plan {
  readonly candidates: readonly Candidate[];
  readonly dynamic: Dynamic | null;
  readonly files: "files" | "dirs" | null;
  /** The text that every candidate of a list word keeps before it (`a,b,` of `--secrets a,b,c`). */
  readonly prefix: string;
}

const SERVER_FLAG: FlagSpec = { name: "server", value: "url", about: "the kitshn server" };

const NONE: Plan = { candidates: [], dynamic: null, files: null, prefix: "" };

const flagCandidates = (flags: readonly FlagSpec[]): Candidate[] => [
  ...new Map(flags.map((flag) => [flag.name, { value: `--${flag.name}`, about: flag.about }])).values(),
];

/** The flag of a word such as `--json`, `-n` or `--server=x` among `flags`. */
function flagOf(word: string, flags: readonly FlagSpec[]): FlagSpec | undefined {
  if (word.startsWith("--")) {
    const name = word.slice(2).split("=")[0];
    return flags.find((flag) => flag.name === name);
  }
  return flags.find((flag) => flag.short !== undefined && word === `-${flag.short}`);
}

/** A word that completes to `completes`, with the positionals before it. */
function planOf(
  completes: Completes | undefined,
  current: string,
  before: readonly string[],
  scope: Scope,
): Plan {
  if (completes === undefined) return NONE;
  if (typeof completes === "object")
    return { ...NONE, candidates: completes.values.map((value) => ({ value })) };
  switch (completes) {
    case "file":
      return { ...NONE, files: "files" };
    case "dir":
      return { ...NONE, files: "dirs" };
    case "cp-end":
      return { ...NONE, files: "files", dynamic: { kind: "machine-path" } };
    case "level":
      return { ...NONE, candidates: LEVELS.map((value) => ({ value })) };
    case "shell":
      return { ...NONE, candidates: COMPLETION_SHELLS.map((value) => ({ value })) };
    case "command":
      return { ...NONE, candidates: commandCandidates(scope) };
    case "action":
      return before.length === 0 ? NONE : { ...NONE, dynamic: { kind: "action", card: before.at(-1)! } };
    case "store-key":
      return before.length === 0 ? NONE : { ...NONE, dynamic: { kind: "store-key", store: before.at(-1)! } };
    case "stores": {
      const comma = current.lastIndexOf(",");
      return { ...NONE, dynamic: { kind: "stores" }, prefix: comma < 0 ? "" : current.slice(0, comma + 1) };
    }
    default:
      return { ...NONE, dynamic: { kind: completes } };
  }
}

function commandCandidates(scope: Scope): Candidate[] {
  return commandNames(scope).map((name) => ({ value: name, about: specsNamed(name, scope)[0]!.summary }));
}

/** The words of a command line, as the parse of a Tab sees them. */
export interface Parsed {
  readonly command: string | null;
  readonly server: string | null;
  readonly asMachine: boolean;
}

/**
 * What the last word of `words` (the words after the program, the last one being the word under the cursor, maybe
 * empty) completes to, and what the line names for the remote names: its command, `--server` and `--as-machine`.
 */
export function planCompletion(typed: readonly string[], scope: Scope): Plan & Parsed {
  const words = typed.map(shellUnquote);
  const current = words.at(-1) ?? "";
  const before = commandFirst(words.slice(0, -1));
  let command: string | null = null;
  let server: string | null = null;
  let asMachine = false;
  const positionals: string[] = [];
  let kind: string | undefined;
  let pending: FlagSpec | null = null;
  const specs = () => {
    if (command === null) return [];
    const matches = specsNamed(command, scope);
    if (!positionals.length || matches.length < 2) return matches;
    const setup =
      command === "ssh" ? positionals[0] === "install" : command === "skill" && positionals[0] !== "show";
    return matches.filter((spec) => (spec.scope === "daemon") === setup);
  };
  const flags = (): FlagSpec[] => [
    ...(command === null && scope === "daemon" ? [AS_MACHINE_FLAG] : []),
    ...specs().flatMap((spec) =>
      flagsFor(
        spec,
        scope,
        positionals.length === 0
          ? undefined
          : (spec.subcommands?.find((sub) => sub.name === positionals[0])?.name ?? ""),
      ),
    ),
  ];
  const parsed = () => ({ command, server, asMachine });
  for (const [index, word] of before.entries()) {
    if (pending !== null) {
      if (pending.name === "kind") kind = word;
      if (pending.name === "server") server = word;
      pending = null;
      continue;
    }
    // The words after `--` are a command of their own: kitshn completes none of them.
    if (word === "--") return { ...NONE, ...parsed() };
    if (word.startsWith("-") && word !== "-") {
      if (word === `--${AS_MACHINE_FLAG.name}`) asMachine = true;
      const flag =
        command === null
          ? prefixValueFlag(word, before[index + 1] ?? current, scope)
          : flagOf(word, [SERVER_FLAG, ...flags()]);
      if (word.startsWith("--kind=")) kind = word.slice(7);
      if (word.startsWith("--server=")) server = word.slice("--server=".length);
      else if (flag?.value !== undefined && !word.includes("=")) pending = flag;
      continue;
    }
    if (command === null) command = word;
    else positionals.push(word);
  }
  if (command !== null && specs().length === 0) return { ...NONE, ...parsed() };
  if (pending !== null) {
    const plan = planOf(pending.completes, current, positionals, scope);
    // A prefix may select a local path, but cannot establish a caller for remote suggestions.
    return { ...plan, dynamic: command === null ? null : plan.dynamic, ...parsed() };
  }
  if (current.startsWith("-")) {
    const global =
      command === null
        ? [HELP_FLAG, ...(scope === "daemon" ? [{ name: "version", about: "print the version" }] : [])]
        : [];
    return { ...NONE, candidates: flagCandidates([...flags(), ...global]), ...parsed() };
  }
  if (command === null) return { ...NONE, candidates: commandCandidates(scope), ...parsed() };
  const index = positionals.length;
  if ((command === "ls" || command === "show") && kind === "machine")
    return { ...NONE, ...parsed(), dynamic: index === 0 ? { kind: "machine" } : null };
  if ((command === "ls" || command === "show") && (kind === "room" || kind === "member" || kind === "action"))
    return { ...NONE, ...parsed(), dynamic: index === 0 ? { kind: "target", type: kind } : null };
  if ((command === "do" || command === "draft") && index >= 2) {
    const eq = current.indexOf("=");
    return {
      ...NONE,
      ...parsed(),
      dynamic: {
        kind: "param",
        card: positionals[0]!,
        action: positionals[1]!,
        used: positionals.slice(2).flatMap((p, i, words) => {
          const at = p.indexOf("=");
          if (at > 0) return [p.slice(0, at)];
          return words[i + 1] === "=" ? [p] : [];
        }),
        key: eq < 0 ? null : current.slice(0, eq),
      },
    };
  }
  const plans = specs().map((spec): Plan => {
    const subs = spec.subcommands ?? [];
    const sub = subs.find((each) => each.name === positionals[0]);
    if (index === 0) {
      const own = planOf(spec.args?.[0], current, [], scope);
      return {
        ...own,
        candidates: [...subs.map((each) => ({ value: each.name, about: each.about })), ...own.candidates],
      };
    }
    if (sub !== undefined) return planOf(sub.args?.[index - 1], current, positionals.slice(1), scope);
    return planOf(spec.args?.[index], current, positionals, scope);
  });
  return {
    candidates: plans.flatMap((plan) => plan.candidates),
    dynamic: plans.find((plan) => plan.dynamic !== null)?.dynamic ?? null,
    files: plans.find((plan) => plan.files !== null)?.files ?? null,
    prefix: plans.find((plan) => plan.prefix !== "")?.prefix ?? "",
    ...parsed(),
  };
}

// ── names from kitshn ───────────────────────────────────────────────────────

/** The names of `state.read` that completion uses: no config, no value, nothing secret. */
export interface StateNames {
  readonly machines: readonly { readonly id: string; readonly name: string; readonly connected: boolean }[];
  readonly cards: readonly {
    readonly id: string;
    readonly title: string;
    /** What the card is (`cardLook`), such as `compose` or `vault`. */
    readonly look: string;
    /** The card holds `values_meta`: `kitshn vault` names it first. */
    readonly vault: boolean;
    readonly actions: readonly { readonly name: string; readonly title: string }[];
  }[];
  readonly rooms: readonly { readonly id: string; readonly name: string }[];
}

/** A pending Ask: its id, and its op as the description. Its text can hold a whole command line, so it is never cached. */
export interface AskName {
  readonly id: string;
  readonly op: string;
}

/** Where the names come from: kitshn, through a cache. */
export interface NameSource {
  readonly state: () => Promise<StateNames>;
  /** Member names stay out of the on-disk label cache. */
  readonly members?: () => Promise<readonly { id: string; name: string }[]>;
  readonly params?: (cardId: string, action: string) => Promise<Readonly<Record<string, DiscoveryParam>>>;
  /** The key names of a store card: never its values. */
  readonly keys: (cardId: string) => Promise<readonly string[]>;
  /** The MCP tools, which are the ops that a call reaches. */
  readonly tools: () => Promise<readonly Candidate[]>;
  /** The pending Asks of the caller, for `asks wait`; never cached. */
  readonly asks: () => Promise<readonly AskName[]>;
}

/** Only public labels, ids and names from the scoped state can enter the label cache. */
export function stateNames(state: Awaited<ReturnType<typeof readState>>): StateNames {
  return {
    machines: state.places.map((place) => ({
      id: place.placeId,
      name: place.name,
      connected: place.connected,
    })),
    cards: state.cards.map((card) => ({
      id: card.id,
      title: card.title,
      look: card.look,
      vault: isVault(card),
      actions:
        describeTarget({ cards: [card], rooms: [] }, card.id)?.actions.map(({ id, label }) => ({
          name: id,
          title: label,
        })) ?? [],
    })),
    rooms: state.rooms,
  };
}

/** One metadata check per Tab, one passive snapshot at most. Key names require their own advertised passive read. */
export async function remoteSource(
  client: OpClient,
  mcp: McpTarget,
  cache: { dir: string; key: string },
): Promise<NameSource> {
  const catalog = await discoverySupport(mcp);
  let snapshot: ReturnType<typeof readState> | undefined;
  const read = () => (snapshot ??= passiveState(client, catalog));
  const source: NameSource = {
    state: async () => stateNames(await read()),
    members: async () => (await read()).members,
    params: async (cardId, id) => {
      const action = describeTarget(await read(), { kind: "action", cardId, id });
      return action && !action.hidden ? action.params : {};
    },
    asks: async () => {
      const state = await read();
      return [...state.myAsks, ...state.asksToAnswer].map((ask) => ({ id: ask.id, op: ask.op }));
    },
    keys: async (cardId) => {
      if (!supportsPassive(catalog, "secrets.names")) return [];
      const data = await callData(client, "secrets.names", { cardId, _passive: true });
      const keys = isRecord(data) && data["keys"];
      return Array.isArray(keys) && keys.every((key) => typeof key === "string") ? keys : [];
    },
    tools: async () => {
      return catalog.tools.flatMap((tool) => {
        if (!isRecord(tool) || typeof tool["name"] !== "string") return [];
        const about =
          typeof tool["description"] === "string" ? (tool["description"].split("\n")[0] ?? "") : "";
        return [{ value: tool["name"], about: about.length > 80 ? `${about.slice(0, 79)}…` : about }];
      });
    },
  };
  if (!catalog.scope || !catalog.passive) return source;
  const key = createHash("sha256")
    .update(JSON.stringify([cache.key, catalog.scope]))
    .digest("hex")
    .slice(0, 32);
  return cachedSource(source, cache.dir, key);
}

/** A name that is unique among `names`, else the id, so the command finds the one meant. */
const uniqueName = (name: string, id: string, names: readonly string[]) =>
  name !== "" && names.filter((each) => each === name).length === 1 ? name : id;

function storeCandidates(state: StateNames): Candidate[] {
  const stores = state.cards.filter((card) => card.vault);
  const slugs = stores.map((store) => slugOf(store.title));
  return stores.map((store) => ({
    value: uniqueName(slugOf(store.title), store.id, slugs),
    about: store.title,
  }));
}

/** The candidates of one dynamic kind. */
export async function dynamicCandidates(dynamic: Dynamic, source: NameSource): Promise<Candidate[]> {
  switch (dynamic.kind) {
    case "wire-op":
      // These tool names need an Action name or key before they describe a Wire permission.
      return (await source.tools()).filter(
        ({ value }) => !["action.run", "secrets.read", "values.read"].includes(value),
      );
    case "op":
    case "tool":
      return [...(await source.tools())];
    case "member":
    case "target": {
      if (dynamic.kind === "target" && dynamic.type === "action")
        return (await source.state()).cards.flatMap((card) =>
          card.actions.map((a) => ({ value: a.name, about: card.title })),
        );
      const rows =
        dynamic.kind === "target" && dynamic.type === "room"
          ? (await source.state()).rooms
          : await source.members?.();
      return (rows ?? []).map(({ id, name }) => ({ value: id, about: name }));
    }
    case "param": {
      const params = (await source.params?.(dynamic.card, dynamic.action)) ?? {};
      return Object.entries(params).flatMap(([name, param]): Candidate[] => {
        if (dynamic.used.includes(name)) return [];
        if (dynamic.key === null) return [{ value: name + "=", about: paramHint(param) }];
        if (dynamic.key !== name) return [];
        const choice = choicesFor(param, {}, null);
        if (choice.kind !== "enum") return [];
        return choice.values.map((value) => ({ value: name + "=" + value }));
      });
    }
    case "store-key": {
      const state = await source.state();
      const matches = matchingStores(state.cards, dynamic.store, (card) => card.vault);
      if (matches.length > 1) return [];
      return (await source.keys(matches[0]?.id ?? dynamic.store)).map((value) => ({ value }));
    }
    case "ask":
      return (await source.asks()).map((ask) => ({ value: ask.id, about: ask.op }));
    default:
      break;
  }
  const state = await source.state();
  const machineNames = state.machines.map((machine) => machine.name);
  switch (dynamic.kind) {
    case "machine":
      return state.machines.map((machine) => ({
        value: uniqueName(machine.name, machine.id, machineNames),
        about: machine.connected ? "online" : "offline",
      }));
    case "machine-path":
      return state.machines.map((machine) => ({
        value: `${uniqueName(machine.name, machine.id, machineNames)}:`,
        about: machine.connected ? "online" : "offline",
      }));
    case "card":
      return state.cards.map((card) => ({ value: card.id, about: `${card.title} (${card.look})` }));
    case "action-card":
      return state.cards
        .filter((card) => card.actions.length > 0)
        .map((card) => ({ value: card.id, about: `${card.title} (${card.actions.length} Actions)` }));
    case "action":
      return (state.cards.find((card) => card.id === dynamic.card)?.actions ?? []).map((action) => ({
        value: action.name,
        about: action.title,
      }));
    case "store":
    case "stores":
      return storeCandidates(state);
    case "room":
      return state.rooms.map((room) => ({
        value: uniqueName(
          room.name,
          room.id,
          state.rooms.map((each) => each.name),
        ),
        about: room.id,
      }));
  }
}

// ── the cache ───────────────────────────────────────────────────────────────

/**
 * The cache folder of the CLI: `$XDG_CACHE_HOME/kitshn` when it is set, else `~/Library/Caches/kitshn` on macOS,
 * `%LOCALAPPDATA%\kitshn\Cache` on Windows and `~/.cache/kitshn` elsewhere.
 */
export function cacheDir(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  // The XDG spec ignores a relative path, which would put the cache in whatever folder the shell is in.
  const xdg = env["XDG_CACHE_HOME"];
  if (xdg && isAbsolute(xdg)) return join(xdg, "kitshn");
  if (platform === "darwin") return join(home, "Library", "Caches", "kitshn");
  if (platform === "win32")
    return join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "kitshn", "Cache");
  return join(home, ".cache", "kitshn");
}

/**
 * The cache key of a server and the identity that the line acts as. Only its hash names a file, so no token shows on
 * disk; the files hold names only.
 */
export function identityKey(
  server: string,
  env: Readonly<Record<string, string | undefined>>,
  asMachine: boolean,
): string {
  const identity = [
    new URL(server).origin,
    asMachine ? "machine" : "",
    env["KITSHN_TOKEN"] ?? "",
    env["CF_ACCESS_CLIENT_ID"] ?? "",
    env["KITSHN_ATTEST"] ?? "",
    env["KITSHN_ATTEST_FILE"] ?? "",
    env["ACTIONS_ID_TOKEN_REQUEST_URL"] ? "oidc" : "",
  ].join("\n");
  return createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

/**
 * How long a lookup that kitshn answered with an Ask stays off. A kitshn that knows `NO_ASK_HEADER` refuses instead
 * of asking; an older one makes one Ask, and this keeps it to one an hour.
 */
export const ASKED_TTL_MS = 60 * 60_000;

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

/** Deletes the cache files that no Tab reads any more: older than `ASKED_TTL_MS`, the longest that any entry lives. */
function sweep(dir: string, now: number) {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
    const file = join(dir, name);
    try {
      const info = lstatSync(file);
      if (info.isFile() && now - info.mtimeMs > ASKED_TTL_MS) unlinkSync(file);
    } catch {
      // Another Tab deleted it first.
    }
  }
}

/** Writes `text` to `file` through a new random 0600 file and a rename, so a symlink there is replaced, never followed. */
function writeAtomic(file: string, text: string) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
}

/** The JSON of `file`, or null when it is missing, a symlink, or broken. */
function readEntry(file: string): unknown {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * A source whose answers stay `CACHE_TTL_MS` in `<dir>/<key>-<entry>.json`, mode 0600 in a 0700 folder of this user.
 * Asks and vault key names pass through uncached.
 */
export function cachedSource(
  source: NameSource,
  dir: string,
  key: string,
  now: () => number = Date.now,
): NameSource {
  const cached = async <T>(entry: string, load: () => Promise<T>): Promise<T> => {
    const file = join(dir, `${key}-${createHash("sha256").update(entry).digest("hex").slice(0, 16)}.json`);
    const usable = ownFolder(dir);
    const save = (value: object) => {
      if (!usable) return;
      try {
        sweep(dir, now());
        writeAtomic(file, JSON.stringify({ at: now(), ...value }));
      } catch {
        // A cache that cannot be written only makes the next Tab slower.
      }
    };
    const saved = usable ? readEntry(file) : null;
    if (isRecord(saved) && typeof saved["at"] === "number") {
      const age = now() - saved["at"];
      // An entry from the future (a clock change, or a forged file) would live forever: it counts as none.
      if (age >= 0) {
        if (saved["asked"] === true && age < ASKED_TTL_MS)
          throw new AskedError("this lookup waits for an Ask");
        if (age < CACHE_TTL_MS && "data" in saved) return saved["data"] as T;
      }
    }
    try {
      const data = await load();
      save({ data });
      return data;
    } catch (error) {
      if (error instanceof AskedError) save({ asked: true });
      throw error;
    }
  };
  return {
    ...source,
    state: () => cached("state", source.state),
    ...(source.params
      ? {
          params: (card: string, action: string) =>
            cached(JSON.stringify(["params", card, action]), () => source.params!(card, action)),
        }
      : {}),
  };
}

/** Rejects after `ms`, so a Tab never waits longer on kitshn. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    promise.then(
      (value) => (clearTimeout(timer), resolve(value)),
      (error: unknown) => (clearTimeout(timer), reject(error)),
    );
  });

/**
 * The lines that answer one Tab (the protocol above the scripts): the header, then `value<TAB>about` for zsh and fish,
 * or the values that start with the current word for bash. `source`: the names from kitshn, or null with no server;
 * any failure of it completes the static part only.
 */
export async function completeLines(
  words: readonly string[],
  shell: Shell,
  scope: Scope,
  source: ((parsed: Parsed) => NameSource | Promise<NameSource> | null) | null,
  timeoutMs = REMOTE_TIMEOUT_MS,
): Promise<string[]> {
  // Bash normally splits a param=value word at "=". Complete only the part readline will replace.
  const original = planCompletion(words, scope);
  const split =
    shell === "bash" && original.dynamic?.kind === "param" && (words.at(-1) === "=" || words.at(-2) === "=");
  const index = words.length - (words.at(-1) === "=" ? 2 : 3);
  const prefix = split ? words[index] + "=" : "";
  const input = split
    ? [...words.slice(0, index), prefix + (words.at(-1) === "=" ? "" : words.at(-1))]
    : words;
  const plan = split ? planCompletion(input, scope) : original;
  if (
    split &&
    (plan.dynamic?.kind !== "param" || plan.dynamic.key !== words[index] || words[index]?.startsWith("-"))
  )
    return [":"];
  const candidates = [...plan.candidates];
  if (plan.dynamic !== null && source !== null) {
    try {
      const names = source(plan);
      if (names !== null)
        candidates.push(
          ...(await within(
            Promise.resolve(names).then((s) => dynamicCandidates(plan.dynamic!, s)),
            timeoutMs,
          )),
        );
    } catch {
      // Offline, signed out or slow: complete what the CLI knows by itself.
    }
  }
  const clean = candidates
    .map((candidate) => ({
      value: printable(plan.prefix + candidate.value),
      about: printable(candidate.about ?? ""),
    }))
    .filter((candidate) => candidate.value !== "");
  const current = shellUnquote(input.at(-1) ?? "");
  const unique = [...new Map(clean.map((candidate) => [candidate.value, candidate])).values()];
  const lines =
    shell === "bash"
      ? unique
          .filter((candidate) => candidate.value.startsWith(current))
          .map((candidate) => candidate.value.slice(prefix.length))
      : unique.map((candidate) =>
          candidate.about === "" ? candidate.value : `${candidate.value}\t${candidate.about}`,
        );
  const directives = [
    ...(plan.files === null ? [] : [plan.files]),
    ...(plan.prefix !== "" ||
    plan.dynamic?.kind === "machine-path" ||
    (plan.dynamic?.kind === "param" && plan.dynamic.key === null && lines.length > 0)
      ? ["nospace"]
      : []),
  ];
  return [`:${directives.join(" ")}`, ...lines];
}
