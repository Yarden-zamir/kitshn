// Shell completion: `kitshn completion <shell>` prints a script, and the script runs the hidden
// `kitshn __complete --shell <shell> -- <words...>` on each Tab. The static part comes from the command registry
// (commands.ts). Names from kitshn (machines, cards, Actions, stores, keys, ops, tools, Rooms, Asks) come with the
// identity the command line would use, within `REMOTE_TIMEOUT_MS`, and stay in a short cache, so rapid Tabs answer at
// once. A Tab never prints an error, never waits on an Ask and never asks to log in: any failure completes nothing.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AS_MACHINE_FLAG,
  COMPLETION_SHELLS,
  HELP_FLAG,
  commandNames,
  flagsOf,
  specsNamed,
  type Completes,
  type FlagSpec,
  type Scope,
} from "./commands.ts";
import { AskedError, callData, isRecord } from "./common.ts";
import { postMcp, type McpTarget } from "./tool.ts";
import { readState } from "./remote.ts";
import type { OpClient } from "./client.ts";
import { STORE_KINDS, slugOf } from "./vault.ts";

export type Shell = "zsh" | "bash" | "fish";
export const isShell = (value: string | undefined): value is Shell =>
  value !== undefined && COMPLETION_SHELLS.includes(value);

/** The hidden command that the scripts call. */
export const COMPLETE_COMMAND = "__complete";
/** How long one Tab waits for kitshn. */
export const REMOTE_TIMEOUT_MS = 1500;
/** How long names from kitshn stay in the cache. */
export const CACHE_TTL_MS = 15_000;

const ZSH = `#compdef kitshn
# kitshn completion for zsh. Load it in ~/.zshrc, after compinit:
#   eval "$(kitshn completion zsh)"
_kitshn() {
  local -a lines items
  local line value desc files="" nospace=""
  lines=("\${(@f)$("\${words[1]}" ${COMPLETE_COMMAND} --shell zsh -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  for line in "\${lines[@]}"; do
    case "$line" in
      "") ;;
      :files) files=files ;;
      :dirs) files=dirs ;;
      :nospace) nospace=1 ;;
      *)
        value="\${line%%$'\\t'*}"
        desc=""
        [[ "$line" == *$'\\t'* ]] && desc="\${line#*$'\\t'}"
        value="\${value//:/\\\\:}"
        if [[ -n "$desc" ]]; then items+=("$value:$desc"); else items+=("$value"); fi
        ;;
    esac
  done
  local ret=1
  if (( \${#items} )); then
    if [[ -n "$nospace" ]]; then _describe -t kitshn kitshn items -S '' && ret=0
    else _describe -t kitshn kitshn items && ret=0; fi
  fi
  if [[ "$files" == dirs ]]; then _files -/ && ret=0
  elif [[ "$files" == files ]]; then _files && ret=0; fi
  return ret
}
if [[ "\${funcstack[1]}" == _kitshn ]]; then _kitshn "$@"; else compdef _kitshn kitshn; fi
`;

// Known limit: bash splits words at the characters of COMP_WORDBREAKS (":" and "=" among them), so a
// <machine>:<path> of cp completes only its machine. Revisit with bash-completion's _get_comp_words_by_ref if it matters.
const BASH = `# kitshn completion for bash. Load it in ~/.bashrc:
#   source <(kitshn completion bash)
_kitshn() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" line files="" nospace=""
  COMPREPLY=()
  while IFS= read -r line; do
    case "$line" in
      "") ;;
      :files) files=files ;;
      :dirs) files=dirs ;;
      :nospace) nospace=1 ;;
      *) COMPREPLY+=("$line") ;;
    esac
  done < <("\${COMP_WORDS[0]}" ${COMPLETE_COMMAND} --shell bash -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
  if [[ -n "$files" ]]; then
    local flag=-f
    [[ "$files" == dirs ]] && flag=-d
    while IFS= read -r line; do COMPREPLY+=("$line"); done < <(compgen "$flag" -- "$cur")
    compopt -o filenames 2>/dev/null
  fi
  [[ -n "$nospace" ]] && compopt -o nospace 2>/dev/null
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
    for line in ($program ${COMPLETE_COMMAND} --shell fish -- $words "$current" 2>/dev/null)
        switch $line
            case ':files'
                __fish_complete_path "$current"
            case ':dirs'
                __fish_complete_directories "$current"
            case ':nospace'
            case '*'
                printf '%s\\n' $line
        end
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
      readonly kind: "machine" | "card" | "action-card" | "store" | "stores" | "op" | "tool" | "room" | "ask";
    }
  | { readonly kind: "machine-path" }
  | { readonly kind: "action"; readonly card: string }
  | { readonly kind: "store-key"; readonly store: string };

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
export function planCompletion(words: readonly string[], scope: Scope): Plan & Parsed {
  const current = words.at(-1) ?? "";
  const before = words.slice(0, -1);
  let command: string | null = null;
  let server: string | null = null;
  let asMachine = false;
  const positionals: string[] = [];
  let pending: FlagSpec | null = null;
  const specs = () => (command === null ? [] : specsNamed(command, scope));
  const flags = (): FlagSpec[] => [
    ...(command === null ? [] : specs().flatMap(flagsOf)),
    ...(scope === "daemon" ? [AS_MACHINE_FLAG] : []),
  ];
  // `--server <url>` takes a value anywhere on the line, also before the command.
  const known = (): FlagSpec[] => [SERVER_FLAG, ...flags()];
  const parsed = () => ({ command, server, asMachine });
  for (const word of before) {
    if (pending !== null) {
      if (pending.name === "server") server = word;
      pending = null;
      continue;
    }
    // The words after `--` are a command of their own: kitshn completes none of them.
    if (word === "--") return { ...NONE, ...parsed() };
    if (word.startsWith("-") && word !== "-") {
      if (word === `--${AS_MACHINE_FLAG.name}`) asMachine = true;
      const flag = flagOf(word, known());
      if (word.startsWith("--server=")) server = word.slice("--server=".length);
      else if (flag?.value !== undefined && !word.includes("=")) pending = flag;
      continue;
    }
    if (command === null) command = word;
    else positionals.push(word);
  }
  if (command !== null && specs().length === 0) return { ...NONE, ...parsed() };
  if (pending !== null) return { ...planOf(pending.completes, current, positionals, scope), ...parsed() };
  if (current.startsWith("-")) {
    const global = command === null ? [HELP_FLAG, { name: "version", about: "print the version" }] : [];
    return { ...NONE, candidates: flagCandidates([...flags(), ...global]), ...parsed() };
  }
  if (command === null) return { ...NONE, candidates: commandCandidates(scope), ...parsed() };
  const index = positionals.length;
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

/** The names of `state.read` that completion uses: no body, no value, nothing secret. */
export interface StateNames {
  readonly machines: readonly { readonly id: string; readonly name: string; readonly connected: boolean }[];
  readonly cards: readonly {
    readonly id: string;
    readonly title: string;
    readonly kind: string;
    readonly actions: readonly { readonly name: string; readonly title: string }[];
  }[];
  readonly rooms: readonly { readonly id: string; readonly name: string }[];
  readonly asks: readonly { readonly id: string; readonly text: string }[];
}

/** Where the names come from: kitshn, through a cache. */
export interface NameSource {
  readonly state: () => Promise<StateNames>;
  /** The key names of a store card: never its values. */
  readonly keys: (cardId: string) => Promise<readonly string[]>;
  /** The MCP tools, which are the ops that a call reaches. */
  readonly tools: () => Promise<readonly Candidate[]>;
}

const actionsOf = (body: unknown) => {
  const actions = isRecord(body) ? body["actions"] : undefined;
  if (!isRecord(actions)) return [];
  return Object.entries(actions).map(([name, action]) => ({
    name,
    title: isRecord(action) && typeof action["title"] === "string" ? action["title"] : "",
  }));
};

/** The names of `state.read`, with every body and value left out. */
export async function stateNames(client: OpClient): Promise<StateNames> {
  const state = await readState(client);
  return {
    machines: state.places.map((place) => ({
      id: place.placeId,
      name: place.name,
      connected: place.connected,
    })),
    cards: state.cards.map((card) => ({
      id: card.id,
      title: card.title,
      kind: card.kind,
      actions: actionsOf(card.body),
    })),
    rooms: state.rooms,
    asks: [...state.myAsks, ...state.asksToAnswer].map((ask) => ({ id: ask.id, text: ask.text || ask.op })),
  };
}

/** The names from kitshn: `state.read`, the key names of `stores.list` and the tools of `/mcp`. */
export function remoteSource(client: OpClient, mcp: McpTarget): NameSource {
  return {
    state: () => stateNames(client),
    keys: async (cardId) => {
      // Key names only: `stores.list` also answers the values of a value store, which never reach the cache.
      const data = await callData(client, "stores.list", { cardId });
      const keys = isRecord(data) && Array.isArray(data["keys"]) ? data["keys"] : [];
      return keys.flatMap((entry) =>
        isRecord(entry) && typeof entry["key"] === "string" ? [entry["key"]] : [],
      );
    },
    tools: async () => {
      const answer = await postMcp(mcp, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      const result = isRecord(answer) ? answer["result"] : undefined;
      const tools = isRecord(result) && Array.isArray(result["tools"]) ? result["tools"] : [];
      return tools.flatMap((tool) => {
        if (!isRecord(tool) || typeof tool["name"] !== "string") return [];
        const about =
          typeof tool["description"] === "string" ? (tool["description"].split("\n")[0] ?? "") : "";
        return [{ value: tool["name"], about: about.length > 80 ? `${about.slice(0, 79)}…` : about }];
      });
    },
  };
}

/** A name that is unique among `names`, else the id, so the command finds the one meant. */
const uniqueName = (name: string, id: string, names: readonly string[]) =>
  name !== "" && names.filter((each) => each === name).length === 1 ? name : id;

function storeCandidates(state: StateNames): Candidate[] {
  const stores = state.cards.filter((card) => STORE_KINDS.includes(card.kind));
  const slugs = stores.map((store) => slugOf(store.title));
  return stores.map((store) => ({
    value: uniqueName(slugOf(store.title), store.id, slugs),
    about: store.title,
  }));
}

/** The card id that a store word names, as `findStore` of vault.ts reads it, or the word itself. */
function storeIdOf(state: StateNames, word: string): string {
  const stores = state.cards.filter((card) => STORE_KINDS.includes(card.kind));
  const named = stores.filter(
    (store) =>
      store.id === word ||
      store.title.toLowerCase() === word.toLowerCase() ||
      slugOf(store.title) === slugOf(word),
  );
  return named.length === 1 ? named[0]!.id : word;
}

/** The candidates of one dynamic kind. */
export async function dynamicCandidates(dynamic: Dynamic, source: NameSource): Promise<Candidate[]> {
  switch (dynamic.kind) {
    case "op":
    case "tool":
      return [...(await source.tools())];
    case "store-key": {
      const state = await source.state();
      return (await source.keys(storeIdOf(state, dynamic.store))).map((value) => ({ value }));
    }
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
      return state.cards.map((card) => ({ value: card.id, about: `${card.title} (${card.kind})` }));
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
    case "ask":
      return state.asks.map((ask) => ({ value: ask.id, about: ask.text }));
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
  if (env["XDG_CACHE_HOME"]) return join(env["XDG_CACHE_HOME"], "kitshn");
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
 * How long a lookup that kitshn answered with an Ask stays off. Known limit: kitshn has no way to refuse a read rather
 * than ask, so under a Wire that asks before a read, the first Tab of that lookup makes one Ask; this keeps it to one an
 * hour. Revisit with a "refuse, never ask" header on `/op`.
 */
export const ASKED_TTL_MS = 60 * 60_000;

/** A source whose answers stay `CACHE_TTL_MS` in `<dir>/<key>-<entry>.json` (mode 0600 in a 0700 folder). */
export function cachedSource(
  source: NameSource,
  dir: string,
  key: string,
  now: () => number = Date.now,
): NameSource {
  const cached = async <T>(entry: string, load: () => Promise<T>): Promise<T> => {
    const file = join(dir, `${key}-${createHash("sha256").update(entry).digest("hex").slice(0, 16)}.json`);
    const save = (value: object) => {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify({ at: now(), ...value }), { mode: 0o600 });
        chmodSync(file, 0o600);
      } catch {
        // A cache that cannot be written only makes the next Tab slower.
      }
    };
    try {
      const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (isRecord(saved) && typeof saved["at"] === "number") {
        const age = now() - saved["at"];
        if (saved["asked"] === true && age < ASKED_TTL_MS)
          throw new AskedError("this lookup waits for an Ask");
        if (age < CACHE_TTL_MS && "data" in saved) return saved["data"] as T;
      }
    } catch (error) {
      if (error instanceof AskedError) throw error;
      // No cache yet, or a broken one: load it again.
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
    state: () => cached("state", source.state),
    keys: (cardId) => cached(`keys\n${cardId}`, () => source.keys(cardId)),
    tools: () => cached("tools", source.tools),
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
 * The lines that answer one Tab: `value<TAB>about` for zsh and fish, values that start with the current word for bash,
 * then `:files`, `:dirs` or `:nospace` for the script. `source`: the names from kitshn, or null with no server; any
 * failure of it completes the static part only.
 */
export async function completeLines(
  words: readonly string[],
  shell: Shell,
  scope: Scope,
  source: ((parsed: Parsed) => NameSource | null) | null,
  timeoutMs = REMOTE_TIMEOUT_MS,
): Promise<string[]> {
  const plan = planCompletion(words, scope);
  let candidates = [...plan.candidates];
  if (plan.dynamic !== null && source !== null) {
    try {
      const names = source(plan);
      if (names !== null)
        candidates.push(...(await within(dynamicCandidates(plan.dynamic, names), timeoutMs)));
    } catch {
      // Offline, signed out or slow: complete what the CLI knows by itself.
    }
  }
  candidates = candidates.map((candidate) => ({ ...candidate, value: plan.prefix + candidate.value }));
  const current = words.at(-1) ?? "";
  const unique = [...new Map(candidates.map((candidate) => [candidate.value, candidate])).values()];
  const lines =
    shell === "bash"
      ? unique.filter((candidate) => candidate.value.startsWith(current)).map((candidate) => candidate.value)
      : unique.map((candidate) =>
          candidate.about === undefined || candidate.about === ""
            ? candidate.value
            : `${candidate.value}\t${candidate.about.replaceAll("\t", " ").replaceAll("\n", " ")}`,
        );
  if (plan.files !== null) lines.push(`:${plan.files}`);
  if (plan.prefix !== "" || plan.dynamic?.kind === "machine-path") lines.push(":nospace");
  return lines;
}
