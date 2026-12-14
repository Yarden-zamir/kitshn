// `kitshn clip` and `kitshn paste`: a short-lived clipboard across devices, through the `clipboard` ops of the Worker
// (packages/edge/src/v3/plugins/clipboard.ts). The text stays in kitshn's memory until --ttl ends; `clip` never prints
// it, and `paste` writes its exact bytes. Without --to/--from the clipboard is the caller's own on every device of the
// same identity; with a machine it is that machine's, behind `use` on its card.
import { spawn } from "node:child_process";
import { CliError, errorText, fail } from "../cli-error.ts";
import { EXIT, callData, isRecord, nameWithId, usage, type CliIo } from "./common.ts";
import { expiresInMs } from "./recipe.ts";
import { machineOf, type Remote } from "./remote.ts";

/** The bounds of the Worker (`CLIPBOARD_*` of plugins/clipboard.ts), checked here too so a refusal comes early. */
export const MAX_CLIP_BYTES = 262_144;
const MIN_TTL_SECONDS = 5;
const MAX_TTL_SECONDS = 900;
const DEFAULT_TTL = "2m";

/** The clipboard of this computer. */
export interface LocalClipboard {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

export type Command = readonly [string, ...string[]];

/** UTF-8 in and out of PowerShell, with no newline added: `Out-String` and `$input` would change the bytes. */
const PS_READ = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Out.Write((Get-Clipboard -Raw))";
const PS_WRITE =
  "[Console]::InputEncoding=[Text.Encoding]::UTF8;Set-Clipboard -Value ([Console]::In.ReadToEnd())";
const powershell = (script: string): Command => [
  "powershell",
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  script,
];

/** The commands that read and write the clipboard of a platform, in the order to try them. */
export function clipboardCommands(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): { readonly read: readonly Command[]; readonly write: readonly Command[] } {
  if (platform === "darwin") return { read: [["pbpaste"]], write: [["pbcopy"]] };
  if (platform === "win32") return { read: [powershell(PS_READ)], write: [powershell(PS_WRITE)] };
  const wayland = env["WAYLAND_DISPLAY"] !== undefined && env["WAYLAND_DISPLAY"] !== "";
  return {
    read: [
      ...(wayland ? [["wl-paste", "--no-newline"] as const] : []),
      ["xclip", "-o", "-selection", "clipboard"],
      ["xsel", "--clipboard", "--output"],
    ],
    write: [
      ...(wayland ? [["wl-copy"] as const] : []),
      ["xclip", "-selection", "clipboard"],
      ["xsel", "--clipboard", "--input"],
    ],
  };
}

class MissingTool extends Error {}

/**
 * Runs one clipboard command. Reads capture stdout/stderr until `close`; writes ignore stdout/stderr and resolve on
 * `exit` so X11/Wayland clipboard daemons (`xclip`, `wl-copy`) that fork to own the selection never hang on open pipes.
 */
function runTool(command: Command, env: NodeJS.ProcessEnv, input: string | null): Promise<string> {
  const [file, ...args] = command;
  const writing = input !== null;
  return new Promise((done, failed) => {
    const child = spawn(file, args, {
      env,
      stdio: writing ? ["pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin?.on("error", () => {});
    child.once("error", (error: NodeJS.ErrnoException) =>
      failed(error.code === "ENOENT" ? new MissingTool(file) : error),
    );
    child.once(writing ? "exit" : "close", (code) => {
      if (code === 0) return done(Buffer.concat(out).toString("utf8"));
      const said = Buffer.concat(err).toString("utf8").trim();
      failed(new Error(`${file} exited with ${code}${said === "" ? "" : `: ${said}`}`));
    });
    child.stdin?.end(input ?? "");
  });
}

/** The first command that works, else a failure that names every tool that it tried. */
async function firstWorking(
  commands: readonly Command[],
  env: NodeJS.ProcessEnv,
  input: string | null,
): Promise<string> {
  const problems: string[] = [];
  for (const command of commands) {
    try {
      return await runTool(command, env, input);
    } catch (error) {
      problems.push(error instanceof MissingTool ? `${command[0]} is not installed` : errorText(error));
    }
  }
  const tools = commands.map((command) => command[0]).join(", ");
  return fail(`no clipboard tool of this computer worked (${tools}): ${problems.join("; ")}.`);
}

/** The clipboard of this computer through its command-line tools. */
export function systemClipboard(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): LocalClipboard {
  const commands = clipboardCommands(platform, env);
  // pbcopy and pbpaste read the text encoding from the locale; without UTF-8 (or under C/POSIX) they mangle non-ASCII.
  const lang = env["LANG"];
  const toolEnv: NodeJS.ProcessEnv =
    platform === "darwin" && (lang === undefined || lang === "" || lang === "C" || lang === "POSIX")
      ? { ...env, LANG: "en_US.UTF-8" }
      : { ...env };
  return {
    read: () => firstWorking(commands.read, toolEnv, null),
    write: async (text) => void (await firstWorking(commands.write, toolEnv, text)),
  };
}

/** `--ttl` in seconds: `30s`, `2m` or `15m`. */
export function ttlSecondsOf(text: string): number {
  const notDuration = () => usage(`--ttl takes a duration such as 30s, 2m or 15m, not ${text}.`);
  let seconds: number;
  if (text.endsWith("s")) {
    const digits = text.slice(0, -1);
    if (digits === "" || ![...digits].every((char) => char >= "0" && char <= "9")) return notDuration();
    seconds = Number(digits);
  } else {
    try {
      seconds = expiresInMs(text) / 1000;
    } catch {
      return notDuration();
    }
  }
  if (!Number.isInteger(seconds) || seconds < MIN_TTL_SECONDS || seconds > MAX_TTL_SECONDS)
    return usage(
      `--ttl takes whole seconds from ${MIN_TTL_SECONDS}s to ${MAX_TTL_SECONDS / 60}m, not ${text}.`,
    );
  return seconds;
}

const durationText = (seconds: number) => (seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`);

export interface ClipFlags {
  /** `--to` of `clip` or `--from` of `paste`: a machine by name or place card id. */
  readonly machine: string | undefined;
  /** `--card`: a place card id, sent as it is. */
  readonly card: string | undefined;
  readonly clear: boolean;
  readonly json: boolean;
}

/** Resolve the clipboard once for both the op input and the message. */
async function clipboardTarget(remote: Remote, flags: ClipFlags, machineFlag: string) {
  if (flags.machine !== undefined && flags.card !== undefined)
    return usage(`${machineFlag} and --card both name a machine: give one.`);
  if (flags.machine === undefined) return { cardId: flags.card, label: flags.card };
  const machine = await machineOf(remote.client, flags.machine);
  return { cardId: machine.placeId, label: nameWithId(machine.name, machine.placeId) };
}

const scope = (cardId: string | undefined) => (cardId === undefined ? {} : { cardId });

/** The text to clip: piped stdin, else the clipboard of this computer. */
async function clipText(io: CliIo, local: LocalClipboard): Promise<string> {
  const piped = io.stdinTTY !== true && io.stdin !== undefined;
  const text = piped ? await io.stdin!() : await local.read();
  if (text === "")
    return usage(
      piped
        ? 'stdin is empty: pipe the text, such as: printf %s "$TOKEN" | kitshn clip'
        : "the clipboard of this computer is empty: copy some text first, or pipe it to kitshn clip.",
    );
  return text;
}

export async function clip(
  remote: Remote,
  flags: ClipFlags & { readonly ttl: string | undefined; readonly once: boolean },
  local: LocalClipboard,
): Promise<number> {
  const { io, client } = remote;
  if (flags.clear && (flags.ttl !== undefined || flags.once))
    return usage("clip --clear takes no --ttl or --once.");
  const ttlSeconds = ttlSecondsOf(flags.ttl ?? DEFAULT_TTL);
  const { cardId, label } = await clipboardTarget(remote, flags, "--to");
  const where = label === undefined ? "your clipboard" : `the clipboard of ${label}`;
  if (flags.clear) {
    const data = await callData(client, "clipboard.clear", scope(cardId));
    if (flags.json) io.out(JSON.stringify(data));
    else
      io.err(
        `kitshn: ${isRecord(data) && data["cleared"] === true ? "cleared" : "nothing was on"} ${where}.`,
      );
    return EXIT.ok;
  }
  const text = await clipText(io, local);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_CLIP_BYTES)
    return usage(`kitshn clip takes at most ${MAX_CLIP_BYTES} bytes of text, not ${bytes}.`);
  const data = await callData(client, "clipboard.write", {
    ...scope(cardId),
    text,
    ttlSeconds,
    once: flags.once,
  });
  if (flags.json) io.out(JSON.stringify(data));
  else
    io.err(
      `kitshn: clipped ${bytes} bytes to ${where} (in memory for up to ${durationText(ttlSeconds)}${flags.once ? ", gone after the first paste" : ""}).`,
    );
  return EXIT.ok;
}

export async function paste(
  remote: Remote,
  flags: ClipFlags & { readonly copy: boolean },
  local: LocalClipboard,
): Promise<number> {
  const { io, client } = remote;
  const { cardId, label } = await clipboardTarget(remote, flags, "--from");
  const data = await callData(client, "clipboard.read", {
    ...scope(cardId),
    ...(flags.clear ? { clear: true } : {}),
  });
  if (!isRecord(data)) return fail("clipboard.read answered no clipboard.");
  const where = label === undefined ? "Your clipboard" : `The clipboard of ${label}`;
  if (data["empty"] === true) {
    if (flags.json) io.out(JSON.stringify(data));
    io.err(`kitshn: ${where} is empty, or its text expired.`);
    return EXIT.failed;
  }
  const text = data["text"];
  if (typeof text !== "string") return fail("clipboard.read answered no text.");
  // Write stdout before local clipboard copy so a missing or failing clipboard tool never loses a --once/--clear clip.
  if (flags.json) io.out(JSON.stringify(data));
  // The exact bytes with no newline, so `kitshn paste | tool` passes the text as it is.
  else await io.write(new TextEncoder().encode(text));
  if (flags.copy) {
    try {
      await local.write(text);
    } catch (error) {
      if (error instanceof CliError) throw error;
      return fail(errorText(error));
    }
    io.err(`kitshn: copied ${Buffer.byteLength(text, "utf8")} bytes to the clipboard of this computer.`);
  }
  return EXIT.ok;
}
