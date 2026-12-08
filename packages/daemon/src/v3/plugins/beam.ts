// The built-in `beam` plugin: `beam.send` takes one file over a live Session into the inbox of this machine
// (`~/Downloads/kitshn-inbox` by default). It runs no shell and touches no other folder, so a grant of `beam.send`
// lets a friend or another machine send files while this one is online, and nothing more.
import type { Caller } from "../protocol.ts";
import { Schema } from "effect";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { BEAM_OP, MAX_BEAM_BYTES, type BeamResult, beamNameProblem } from "kitshn/beam";
import type { MachinePlugin, SessionIo } from "../plugin.ts";
import { decode } from "./common.ts";

const BeamInput = Schema.Struct({
  filename: Schema.String,
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_BEAM_BYTES })),
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  notify: Schema.optionalKey(Schema.Boolean),
});

/** A taken name gets `-1`, `-2`, ... up to this many before the beam fails. */
const MAX_NAME_TRIES = 1000;

/** Shows a desktop notification. It never throws and never waits: a missing program only means no notification. */
export type Notify = (title: string, body: string) => void;

export interface BeamOptions {
  /** The folder that received files go into (`inboxOf`). */
  readonly inbox: string;
  readonly notify: Notify;
  readonly log: (text: string) => void;
}

/** The inbox: `KITSHN_INBOX_DIR` when it is set, else `Downloads/kitshn-inbox` in the home folder. */
export const inboxOf = (env: Readonly<Record<string, string | undefined>>, home: string) =>
  env["KITSHN_INBOX_DIR"] || join(home, "Downloads", "kitshn-inbox");

/** The inbox, made 0700 when missing. A symlink or a file in its place fails, so a beam never writes elsewhere. */
function inboxFolder(inbox: string): string {
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const stat = lstatSync(inbox);
  if (stat.isSymbolicLink())
    throw new Error(`the inbox ${inbox} is a symlink, so beam.send writes nothing there`);
  if (!stat.isDirectory()) throw new Error(`the inbox ${inbox} is no folder`);
  return inbox;
}

/** `name`, or `<stem>-<n><ext>` for the `n`th try. A name that starts with a dot keeps it as its stem. */
export function nameFor(name: string, n: number): string {
  if (n === 0) return name;
  const ext = extname(name);
  return `${name.slice(0, name.length - ext.length)}-${n}${ext}`;
}

/**
 * Moves the finished `.part` file to the first free name. `wx` (O_CREAT | O_EXCL) takes the name, so two beams never
 * pick the same one and no symlink is followed; the rename then replaces that empty file.
 */
function place(inbox: string, part: string, name: string): { path: string; filename: string } {
  for (let n = 0; n < MAX_NAME_TRIES; n++) {
    const filename = nameFor(name, n);
    const candidate = join(inbox, filename);
    try {
      closeSync(openSync(candidate, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      renameSync(part, candidate);
    } catch (error) {
      rmSync(candidate, { force: true });
      throw error;
    }
    return { path: candidate, filename };
  }
  throw new Error(`${MAX_NAME_TRIES} files named like ${name} are in the inbox already`);
}

/** Writes the bytes of `stdin` to a new `.part` file in `inbox`: exactly `size` of them, with their SHA-256. */
async function receive(part: string, stdin: SessionIo["stdin"], size: number, sha256?: string) {
  const file = await open(part, "wx", 0o600);
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of stdin) {
      bytes += chunk.byteLength;
      if (bytes > size) throw new Error(`the sender sent more than the ${size} bytes that it named`);
      hash.update(chunk);
      await file.write(chunk);
    }
    await file.sync();
  } finally {
    await file.close();
  }
  if (bytes < size) throw new Error(`the sender sent ${bytes} of the ${size} bytes that it named`);
  const digest = hash.digest("hex");
  if (sha256 !== undefined && digest !== sha256)
    throw new Error(`the SHA-256 of the bytes is ${digest}, not the ${sha256} that the sender named`);
  return digest;
}

/** Who sent a file, as a notification names them. */
const senderOf = (caller: Caller) => caller.externalId || caller.leafId;

export function beamPlugin(options: BeamOptions): MachinePlugin {
  return {
    name: "beam",
    version: "1.0.0",
    ops: {
      [BEAM_OP]: {
        mode: "session",
        level: "use",
        ask: { text: "send the file {filename} ({size} bytes) to {card}" },
        async open(context, io) {
          const input = decode(BeamInput, context.input);
          const problem = beamNameProblem(input.filename);
          if (problem !== null) throw new Error(problem);
          const inbox = inboxFolder(options.inbox);
          // A dot name, so a file browser hides it and a later beam never takes it as a name.
          const part = join(inbox, `.kitshn-beam-${randomUUID()}.part`);
          let result: BeamResult;
          try {
            const sha256 = await receive(part, io.stdin, input.size, input.sha256);
            result = { ok: true, ...place(inbox, part, input.filename), bytes: input.size, sha256 };
          } finally {
            rmSync(part, { force: true });
          }
          options.log(`beam.send: ${senderOf(context.caller)} sent ${result.filename} (${input.size} bytes)`);
          if (input.notify !== false)
            options.notify(
              "kitshn: file received",
              `${result.filename} (${input.size} bytes) from ${senderOf(context.caller)}`,
            );
          await io.write(new TextEncoder().encode(`${JSON.stringify(result)}\n`), "stdout");
          return { code: 0, signal: null };
        },
      },
    },
  };
}

/**
 * The AppleScript of the macOS notification. The title and the body come in as `argv`, never as script text, so a
 * file name cannot run AppleScript.
 */
const APPLE_SCRIPT = [
  "on run argv",
  "display notification (item 2 of argv) with title (item 1 of argv)",
  "end run",
];

/**
 * The PowerShell script of the Windows toast. The title and the body come in as environment variables and become XML
 * text nodes, so a file name is never script or markup. The AppUserModelID is the one of Windows PowerShell, which
 * every Windows has, because a toast of an unregistered app does not show.
 */
const POWERSHELL_TOAST = [
  "$ErrorActionPreference='Stop'",
  "$m=[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]",
  "$x=$m::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$t=$x.GetElementsByTagName('text')",
  "$t.Item(0).AppendChild($x.CreateTextNode($env:KITSHN_NOTIFY_TITLE)) > $null",
  "$t.Item(1).AppendChild($x.CreateTextNode($env:KITSHN_NOTIFY_BODY)) > $null",
  "$m::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
].join("; ");

/** notify-send bodies take simple markup, so the three markup characters become entities. */
const markupText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The command that shows a notification on this platform, or null for none. Text goes only into argv or env. */
export function notifyCommand(
  platform: NodeJS.Platform,
  title: string,
  body: string,
): { readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>> } | null {
  switch (platform) {
    case "darwin":
      // The fixed title is the first argument, so osascript reads every later word as an argument, not a flag.
      return { argv: ["osascript", ...APPLE_SCRIPT.flatMap((line) => ["-e", line]), title, body], env: {} };
    case "linux":
      return { argv: ["notify-send", "--app-name=kitshn", "--", title, markupText(body)], env: {} };
    case "win32":
      return {
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_TOAST],
        env: { KITSHN_NOTIFY_TITLE: title, KITSHN_NOTIFY_BODY: body },
      };
    default:
      return null;
  }
}

/** The desktop notification of this platform: a detached process whose failure goes nowhere. */
export function desktopNotify(platform: NodeJS.Platform = process.platform): Notify {
  return (title, body) => {
    const command = notifyCommand(platform, title, body);
    if (command === null) return;
    try {
      const child = spawn(command.argv[0]!, command.argv.slice(1), {
        stdio: "ignore",
        env: { ...process.env, ...command.env },
      });
      child.on("error", () => {});
      child.unref();
    } catch {
      // No notification program: the file is in the inbox all the same.
    }
  };
}
