// A local intention only. Resolve exact IDs against the caller's current projection. The caller still
// checks the Action gate and version, and the server checks authority again at submission.
import { ACTION_NAME, isJsonObject } from "./card.ts";
import { REQUEST_ID } from "./commands.ts";
import { describeTarget, type VisibleState } from "./discovery.ts";

export interface DoDraft {
  readonly server: string;
  readonly cardId: string;
  readonly action: string;
  readonly detach: true;
  readonly params: Readonly<Record<string, string | number>>;
}

type Failure = {
  readonly ok: false;
  readonly code: "syntax" | "foreground" | "server" | "unavailable" | "private" | "input";
  readonly error: string;
  readonly field?: string;
};
export type DoDraftResult =
  | Failure
  | {
      readonly ok: true;
      readonly draft: DoDraft;
      readonly argv: readonly string[];
      readonly command: string;
    };

const fail = (code: Failure["code"], error: string): Failure => ({ ok: false, code, error });
const syntax = fail(
  "syntax",
  "Paste one kitshn do command with --detach, literal values and no shell syntax.",
);
const unavailable = fail("unavailable", "This Action is unavailable. Use an exact card ID and Action name.");
const privateInput = fail(
  "private",
  "Keep this Action in the original client. Only public choices and integers can transfer.",
);
const invalid = fail(
  "input",
  "Supply each declared input once, using its exact choice or an integer in range.",
);
const wrongServer = fail("server", "Use the map on the same server as the command.");
const foreground = fail(
  "foreground",
  "The map runs detached Actions only. Run foreground commands in the CLI.",
);

// Action parameters have no public-text annotation. Exclude free text, private fields and values
// outside the small vocabulary of printable choice labels even when quoted.
const PRIVATE_FIELD =
  /secret|password|passwd|passphrase|token|credential|session|proof|private|auth|key|cookie|payload|path|file|intent|stdin|header|signature|(^|_)(pin|otp|code|note|message|body|text)($|_)/;
const LABEL = /^[\p{L}\p{M}\p{N}\p{So} _,'"’-]{1,80}$/u;
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const INTEGER = /^-?[0-9]{1,15}$/;
const MAX_CHARS = 8192;
const MAX_PARAMS = 20;

function origin(server: string) {
  if (!/^https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/?$/.test(server) || !URL.canParse(server)) return null;
  return new URL(server).origin;
}

// POSIX literal words. Only the apostrophe itself needs a separate quoted fragment.
const quote = (word: string) =>
  /^[A-Za-z0-9_.,=:/-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\"'\"'") + "'";

/** Validate both directions before exposing a copyable command. The Action contract types false as
 * an enum string, never a boolean. An integer travels as decimal text on the CLI. */
export function formatDoDraft(draft: DoDraft, visible: VisibleState): DoDraftResult {
  if (Object.keys(draft).some((key) => !["server", "cardId", "action", "detach", "params"].includes(key)))
    return syntax;
  const { cardId, action, params } = draft;
  const server = origin(draft.server);
  if (!server) return wrongServer;
  if (draft.detach !== true) return foreground;
  if (!REQUEST_ID.test(cardId) || !ACTION_NAME.test(action)) return syntax;
  const target = describeTarget(visible, { kind: "action", cardId, id: action });
  if (!target || target.hidden) return unavailable;
  const fields = Object.entries(target.params);
  if (fields.length) {
    // Discovery intentionally strips extra metadata. Never drop a newer privacy marker on export.
    const card = visible.cards.find((entry) => entry.id === cardId)!;
    const actions = "configs" in card ? card.configs.actions : card.capabilities.actions?.config;
    const config = isJsonObject(actions) && actions[action];
    const raw = isJsonObject(config) && config.params;
    if (!isJsonObject(raw)) return unavailable;
    for (const [name, spec] of fields) {
      const input = raw[name];
      if (
        PRIVATE_FIELD.test(name) ||
        spec.type === "string" ||
        !isJsonObject(input) ||
        Object.keys(input).some((key) => !Object.hasOwn(spec, key))
      )
        return privateInput;
    }
  }
  if (fields.length > MAX_PARAMS || fields.length < Object.keys(params).length) return invalid;
  const checked: Record<string, string | number> = {};
  const argv = ["do", cardId, action];
  for (const [name, spec] of fields) {
    if (!Object.hasOwn(params, name))
      return { ...invalid, field: name, error: `Supply the missing input ${name}.` };
    const value = params[name];
    if (spec.type === "int") {
      if (!INTEGER.test(String(value)) || Number(value) < spec.min || Number(value) > spec.max)
        return {
          ...invalid,
          field: name,
          error: `Use an integer from ${spec.min} to ${spec.max} for ${name}.`,
        };
      checked[name] = Number(value);
    } else {
      if (spec.type !== "enum" || typeof value !== "string" || !spec.values.includes(value))
        return { ...invalid, field: name, error: `Use a declared choice for ${name}.` };
      if (
        !LABEL.test(value) ||
        value.trim() !== value ||
        value.startsWith("-") ||
        /[\w-]{32}|^(?:bearer |sk-|gh[oprsu]_)/i.test(value)
      )
        return privateInput;
      checked[name] = value;
    }
    argv.push(name + "=" + checked[name]);
  }
  argv.push("--detach", "--server", server);
  const command = ["kitshn", ...argv.map(quote)].join(" ");
  if (command.length > MAX_CHARS) return syntax;
  return {
    ok: true,
    draft: { server, cardId, action, detach: true, params: checked },
    argv,
    command,
  };
}

/** Original CLI argv after the executable. No ambient identity, extra flags or passthrough. */
export function parseDoDraft(argv: readonly string[], server: string, visible: VisibleState): DoDraftResult {
  if (argv[0] !== "do" || argv.length > MAX_PARAMS + 6) return syntax;
  let detach = false;
  let explicitServer: string | undefined;
  const words: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === "--detach" && !detach) detach = true;
    else if (word === "--server" && explicitServer === undefined && i + 1 < argv.length)
      explicitServer = argv[++i]!;
    else if (word.startsWith("-"))
      return fail(
        "syntax",
        "Only --detach and a matching --server are supported, each once. Keep other flags in the CLI.",
      );
    else words.push(word);
  }
  if (!detach) return foreground;
  if (explicitServer !== undefined && (!origin(explicitServer) || origin(explicitServer) !== origin(server)))
    return wrongServer;
  const [cardId, action, ...pairs] = words;
  if (!cardId || !action) return syntax;
  const params: Record<string, string> = {};
  for (const pair of pairs) {
    const equals = pair.indexOf("=");
    const name = pair.slice(0, equals);
    if (equals < 1 || !ACTION_NAME.test(name) || Object.hasOwn(params, name)) return invalid;
    params[name] = pair.slice(equals + 1);
  }
  return formatDoDraft({ cardId, action, detach, server, params }, visible);
}

/** Single-line literal words only. No escape processing, expansion, comments, operators or globbing. */
export function importDoDraft(text: string, server: string, visible: VisibleState): DoDraftResult {
  if (text.length > MAX_CHARS || CONTROL.test(text)) return syntax;
  const fragment = / +|[\p{L}\p{M}\p{N}\p{So}_.,=:/-]+|'[^']*'|"[^"$`\\!]*"/uy;
  const words: string[] = [];
  let adjacent = false;
  while (fragment.lastIndex < text.length) {
    const part = fragment.exec(text)?.[0];
    if (!part) return syntax;
    if (part.startsWith(" ")) {
      adjacent = false;
      continue;
    }
    const literal = part.startsWith("'") || part.startsWith('"') ? part.slice(1, -1) : part;
    if (adjacent) words[words.length - 1] += literal;
    else words.push(literal);
    adjacent = true;
  }
  if (words.shift() !== "kitshn") return syntax;
  return parseDoDraft(words, server, visible);
}
