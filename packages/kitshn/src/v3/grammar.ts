// Validate before identity selection. Only the words on our side of -- belong to Kitshn.
import { parseAccess, type AccessFlags } from "./access.ts";
import { WAIT_MAX_TIMEOUT_MS } from "@kitshn/core";
import { ACTION_NAME, INTENT_ARG } from "@kitshn/core/client";
import {
  INTENT_CONFLICT,
  dropTtlOf,
  PLUGIN_KIND,
  remoteEndpoint,
  shareTtlOf,
  ttlSecondsOf,
  validPort,
} from "./syntax.ts";
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  APPROVAL_MAX_S,
  COMMAND_SPECS,
  WAIT_FLAG,
  withDefaults,
  flagsOf,
  isServerUrl,
  serverUrlError,
  readSocketProblem,
  commandIndex,
  isAppRun,
  flagsFor,
  specsNamed,
  type Scope,
  type CommandSpec,
} from "./commands.ts";

function optionsOf(spec: CommandSpec, scope: Scope) {
  const options: NonNullable<ParseArgsConfig["options"]> = Object.create(null);
  for (const flag of flagsFor(spec, scope)) {
    options[flag.name] = {
      type: flag.value === undefined ? "boolean" : "string",
      ...(flag.multiple ? { multiple: true } : {}),
      ...(flag.short ? { short: flag.short } : {}),
    };
  }
  return options;
}

/** Return only syntax guidance. A rejected operand may be a secret or untrusted app text. */
function extra(name: string) {
  switch (name) {
    case "deploy":
      return "To deploy one app, use kitshn deploy --app <key>.";
    case "restart":
      return "Use kitshn restart <card> --service <name>.";
    case "rollback":
      return "Use kitshn rollback <card> --release <tag>.";
    case "vault set":
      return "vault set takes no value argument, which ps would show. Pipe the value on stdin.";
    case "send":
      return "send takes one file and one machine.";
    default:
      return `${name} takes no extra arguments.`;
  }
}

export function logLimitError(kind: string) {
  return `--tail is unavailable for ${kind} logs. Omit --tail or use it with Compose or supervised service history.`;
}

/** A null result permits parsing by the handler. This never reads files, credentials or server state. */
export function validateCommand(typed: readonly string[], scope: Scope): string | null {
  const argv = withDefaults(typed);
  const at = argv.indexOf("--");
  const own = at < 0 ? argv : argv.slice(0, at);
  const tail = at < 0 ? [] : argv.slice(at + 1);
  if (scope === "daemon" && (argv[0] === "--version" || argv[0] === "-v"))
    return argv.length === 1 ? null : "Use kitshn version --json for JSON output.";
  const index = commandIndex(own);
  if (index === undefined)
    return (own.length === 0 && at < 0) || own.includes("--help") || own.includes("-h")
      ? null
      : "Name a command. Run kitshn --help.";
  const name = own[index]!;
  const specs = specsNamed(name, scope);
  // Keep the existing unknown-command suggestions, help and private completion protocol.
  if (!specs.length || name === "__complete") return null;
  const first = own[index + 1];
  const spec =
    specs.find(
      (s) =>
        s.scope === "daemon" &&
        (name === "ssh"
          ? first === "install"
          : name === "skill"
            ? first !== "show"
            : name === "run"
              ? at < 0 && !isAppRun(own.slice(index + 1))
              : true),
    ) ?? specs[0]!;
  const childHint = "Pass -- before remote command flags (for example: kitshn run box -- df -h).";
  const options = optionsOf(spec, scope);
  const help = own.includes("--help") || own.includes("-h");
  if (help && !spec.passthrough && name !== "vault") return null;
  let parsed;
  try {
    parsed = parseArgs({ args: [...own], allowPositionals: true, options, tokens: true });
  } catch (error) {
    if (
      at < 0 &&
      ((spec.passthrough && (name === "run" || name === "ssh")) || (name === "vault" && first === "run")) &&
      error instanceof TypeError &&
      "code" in error &&
      error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
    )
      return childHint;
    if (name === "deploy" && own.includes("--check"))
      return "deploy takes no --check. Use kitshn check to validate a recipe.";
    if (name === "op" && own.some((w) => w === "--arg" || w.startsWith("--arg=")))
      return "op takes JSON. Pass a JSON argument or use kitshn tool call <tool> --arg key=value.";
    if (name === "do" && own.includes("--env"))
      return "An Action takes no --env. Use --secrets for its environment.";
    if (own.includes("--offline") && name !== "send") return `--offline goes with send, not ${name}.`;
    if (name === "tool" && own.includes("--passkey"))
      return "tool does not support --passkey. For an operation that needs caller proof use kitshn op <name> --passkey.";
    // Parser messages can include arbitrary command-line text. Only name flags from the registry.
    const option =
      error instanceof Error ? /^Unknown option '--([a-z0-9-]+)'/.exec(error.message)?.[1] : null;
    if (option && COMMAND_SPECS.some((command) => flagsOf(command).some((flag) => flag.name === option)))
      return `${name} takes no --${option}.`;
    return `Invalid flag or missing value. Run kitshn ${name} --help.`;
  }
  const [, ...rest] = parsed.positionals;
  const sub = spec.subcommands?.find((s) => s.name === rest[0]);
  // Keep legacy flagless child commands. After the first child word no option belongs to Kitshn.
  if (name === "run" || name === "ssh" || (name === "vault" && sub?.name === "run")) {
    const child = parsed.tokens.filter((t) => t.kind === "positional")[sub ? 3 : 2];
    if (child && (at >= 0 || parsed.tokens.some((t) => t.kind === "option" && t.index > child.index)))
      return childHint;
  }
  if (help) return null;
  if (spec.subcommands && !sub && spec.arity === undefined)
    return `${name} takes ${spec.subcommands.map((s) => s.name).join(", ")}.`;
  const form = sub ?? spec;
  const label = sub ? name + " " + sub.name : name;
  const operands = sub ? rest.slice(1) : rest;
  const allowed = flagsFor(spec, scope, sub?.name ?? "");
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    const flag = allowed.find((f) => f.name === token.name);
    if (!flag) return `${label} takes no --${token.name}.`;
    if (seen.has(token.name) && !flag.multiple) return `Pass --${token.name} only once.`;
    seen.add(token.name);
    if (token.value === "") return `--${token.name} needs a value.`;
    if (
      typeof flag.completes === "object" &&
      "values" in flag.completes &&
      token.value !== undefined &&
      !flag.completes.values.includes(token.value)
    )
      return `--${token.name} takes ${flag.completes.values.join(" or ")}.`;
  }
  const has = (f: string) => seen.has(f);
  const v = parsed.values;
  if (typeof v.server === "string" && !isServerUrl(v.server)) return serverUrlError("--server");
  if (at >= 0 && form.passthrough && (!tail.length || !tail[0])) return "Name a command after --.";
  if (at >= 0 && !form.passthrough) return `${label} takes no command after --.`;
  const arity = form.arity ?? 0;
  const [min, max] = typeof arity === "number" ? [arity, arity] : arity;
  if (operands.length > max) return extra(label);
  if (operands.length < min || operands.slice(0, min).some((word) => word === "")) {
    if (name === "send") return "send needs a file and a machine.";
    if (name === "vault") return `${label} needs ${operands[0] ? "a key" : "a store"}.`;
    return `${label} needs ${min === 1 ? "an argument" : min + " arguments"}.`;
  }
  if (name === "access") {
    try {
      // optionsOf and the token checks above establish the flag types and multiplicity.
      parseAccess(rest, v as AccessFlags);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid access conditions.";
    }
  }
  if (spec.scope === "daemon") {
    if (spec.server || name === "status" || name === "mesh") return readSocketProblem(seen);
    // Setup handlers take the subcommand or code first and read separate flag values.
    if ((sub || name === "join") && (index !== 0 || first !== rest[0]))
      return `Put the ${name} argument before its flags.`;
    for (const token of parsed.tokens) {
      if ((sub || name === "join") && token.kind === "option" && token.inlineValue)
        return `Give --${token.name} its value as a separate word.`;
    }
    if (name === "join" && !has("server")) return "join needs --server <address>.";
    if (has("lines") && !(Number.isInteger(Number(v.lines)) && Number(v.lines) > 0))
      return "--lines takes a positive whole number.";
    return null;
  }
  if (typeof v.cursor === "string" && (!/^\d+$/.test(v.cursor) || !Number.isSafeInteger(Number(v.cursor))))
    return "--cursor takes a nonnegative whole number.";
  if (name === "show" && operands.length === 2 && has("kind"))
    return "Omit --kind when naming a card and Action.";
  if (has("timeout") && has("detach")) return "Omit --detach to use --timeout.";
  if (
    has("timeout") &&
    !(
      typeof v.timeout === "string" &&
      v.timeout.trim() &&
      Number.isFinite(Number(v.timeout)) &&
      Number(v.timeout) >= 0
    )
  )
    return "--timeout takes seconds.";
  if (has("timeout") && name !== "asks") {
    const ms = Math.round(Number(v.timeout) * 1000);
    const max = has("json") ? WAIT_MAX_TIMEOUT_MS : 2_147_483_647;
    if (ms < 1 || ms > max) return `--timeout takes 0.001 to ${max / 1000} seconds.`;
  }
  if (has(WAIT_FLAG)) {
    const ms = Math.round(Number(v[WAIT_FLAG]) * 1000);
    if (!(ms > 0 && ms <= APPROVAL_MAX_S * 1000))
      return `--${WAIT_FLAG} takes positive seconds up to ${APPROVAL_MAX_S}.`;
  }
  if (has("port") && !validPort(Number(v.port))) return "--port takes a number from 1 to 65535.";
  if (typeof v.plugin === "string" && !PLUGIN_KIND.test(v.plugin)) return "--plugin takes a plugin kind.";
  const actionInput = name === "do" || name === "draft";
  if (name === "draft" && !has("detach"))
    return "A map draft requires --detach. Keep foreground Actions in the CLI.";
  if (actionInput && !ACTION_NAME.test(operands[1]!)) return "Use a valid Action name.";
  if (name === "cp" && !operands.some(remoteEndpoint))
    return "kitshn cp copies to or from a machine: name one side as <machine>:<path>.";
  if (name === "forward") {
    const ports = operands[1]!.split(":");
    if (ports.length > 2 || ports.some((p) => !validPort(Number(p))))
      return "forward takes <port>[:<local>] with ports from 1 to 65535.";
  }
  if (name === "share") {
    const port = operands[0]!.replace(/^localhost:/, "");
    if (port === operands[0] && !/^[0-9]+$/.test(port)) return SHARE_FILE;
    if (!validPort(Number(port))) return "Share a port from 1 to 65535.";
  }
  if (name === "publish" && has("to") && ["new", "name", "room", "public"].some(has))
    return "--to names a page that exists. Omit --new, --name, --room and --public.";
  if (typeof v.ttl === "string") {
    try {
      if (name === "clip") ttlSecondsOf(v.ttl);
      if (name === "send") dropTtlOf(v.ttl);
      if (name === "share") shareTtlOf(v.ttl);
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid --ttl.";
    }
  }
  let hasIntent = has("intent");
  if ((name === "op" || label === "tool call") && operands[1] !== undefined) {
    try {
      const data: unknown = JSON.parse(operands[1]);
      if (name === "tool") {
        if (!data || typeof data !== "object" || Array.isArray(data))
          return "The tool input is a JSON object.";
        if (Object.hasOwn(data, INTENT_ARG)) {
          if (hasIntent) return INTENT_CONFLICT;
          hasIntent = true;
        }
      }
    } catch {
      return "The input is not JSON.";
    }
  }
  if (has("tail")) {
    if (!(Number.isInteger(Number(v.tail)) && Number(v.tail) >= 1 && Number(v.tail) <= 5000))
      return "--tail takes a number from 1 to 5000.";
    if (has("live")) return logLimitError("live");
    if (typeof v.plugin === "string" && v.plugin !== "compose" && v.plugin !== "service")
      return logLimitError(v.plugin);
  }
  if (has("plugin") && has("dir")) return "--dir looks up the plugin. Omit it when using --plugin.";
  if (name === "run" || label === "vault run") {
    if (has("sh") && (operands.length !== 1 || at >= 0))
      return "Use kitshn run <machine> --sh '<line>' alone or pass a command after --.";
    if (has("script") && (has("sh") || has("sync")))
      return "run --script sends one script. Omit --sh and --sync.";
    if (v.script === "-" && (has("stdin") || has("stdin-file")))
      return "--script - reads the script from stdin, so it gets no other input. Name a file instead of -.";
    // `run` names the machines itself (`run` of remote.ts): `kitshn run ls` forgot one, not the command.
    if (name !== "run" && operands.length === 1 && !tail.length) return `${label} needs a command after --.`;
    if (has("sync") && (has("json") || has("detach")))
      return "run --sync streams the command in a Session. Omit --json and --detach.";
    if (has("sync") && has("no-stdin")) return "run --sync uses stdin to send the folder. Omit --no-stdin.";
    if (has("no-stdin") && (has("json") || has("detach")))
      return "run --json and --detach already disable stdin. Omit --no-stdin.";
    if (!has("sync") && (has("dir") || has("out"))) return "--dir and --out go with run --sync.";
  }
  const [stdin, file] = [has("stdin"), has("stdin-file")];
  if ((stdin || file) && (has("json") || has("detach") || has("sync")))
    return `--${file ? "stdin-file" : "stdin"} needs a command in the foreground. Omit --json, --detach and --sync.`;
  if (Number(stdin) + Number(file) + Number(has("no-stdin")) > 1)
    return "Pass only one of --stdin, --stdin-file and --no-stdin.";
  if (name === "ssh" && has("user") && operands[0]!.lastIndexOf("@") > 0)
    return "Give the SSH user once, with user@machine or --user.";
  if (name === "send" && has("ttl") && !has("offline")) return "--ttl goes with send --offline.";
  if (name === "clip" && has("clear") && (has("ttl") || has("once")))
    return "clip --clear takes no --ttl or --once.";
  if (has("card") && (has("from") || has("to")))
    return "Name the machine once with --card or a machine flag.";
  if (name === "share" && has("card")) {
    if (!has("hostname")) return "A localhost card needs --hostname.";
    if (["ttl", "room", "public", "machine"].some(has))
      return "Only a temporary share takes --ttl, --room, --public and --machine. Omit --card.";
  }
  if (name === "ssh-agent") {
    if (has("ask-timeout") && !(Number.isFinite(Number(v["ask-timeout"])) && Number(v["ask-timeout"]) > 0))
      return "--ask-timeout takes positive seconds.";
    if (!sub && !has("target")) return "ssh-agent needs --target <machine>.";
    if (has("env") && tail.length) return "--env prints the socket for a shell. Omit it with -- <command>.";
    if (has("target") && has("data")) return "Only local SSH keys use --data.";
    if (!has("target") && ["server", "as-machine", "intent", "passkey"].some(has))
      return "Local SSH keys take no server or identity flags.";
  }
  if (label === "tool list" && has("intent")) return "tool list takes no --intent.";
  if (has("input") && operands.length > 1)
    return `${label} takes its input as an argument or with --input, not both.`;
  if (v.input === "-" && v.body === "-") return "--body - cannot read stdin. Give --body a file path.";
  const pairs = actionInput ? operands.slice(2) : name === "tool" ? v.arg : v.env;
  if (Array.isArray(pairs)) {
    const keys = new Set<string>();
    for (const pair of pairs) {
      if (typeof pair !== "string") return "Expected a key=value pair.";
      const equals = pair.indexOf("=");
      if (equals < 1)
        return actionInput
          ? "An Action param is name=value."
          : name === "tool"
            ? "--arg takes key=value."
            : "--env takes KEY=VALUE.";
      const key = pair.slice(0, equals);
      if (actionInput && !ACTION_NAME.test(key)) return "Use a valid Action parameter name.";
      if (name === "tool" && hasIntent && key === INTENT_ARG) return INTENT_CONFLICT;
      if (keys.has(key)) return "Each input key may be given only once.";
      keys.add(key);
    }
  }
  return null;
}

export const SHARE_FILE = "share takes a port. Publish a file or a folder with kitshn publish <path>.";
