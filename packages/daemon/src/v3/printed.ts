// What a command printed, for the check of its commit (events/commit-check): the end of its log, and a note for each
// `::error file=…,line=…::…`, `warning` or `notice`, as GitHub Actions reads them. The job-shim masked the values
// already. Everybody may read the commit, so no path tells where this machine keeps the checkout or who uses it.
import {
  MAX_LOG_TAIL_BYTES,
  MAX_NOTES,
  expandSecretVariants,
  scrubSecrets,
  type Printed,
} from "@kitshn/core";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";

type Note = Printed["notes"][number];
const LEVELS = { error: "failure", warning: "warning", notice: "notice" } as const;
const COMMAND = /^\s*::(error|warning|notice)(?:\s(.*?))?::(.*)$/;

/** GitHub escapes these in the values of a command. */
const unescaped = (text: string) =>
  text
    .replaceAll(/%0D/gi, "\r")
    .replaceAll(/%0A/gi, "\n")
    .replaceAll(/%3A/gi, ":")
    .replaceAll(/%2C/gi, ",")
    .replaceAll("%25", "%");
const upTo = (text: string, length: number) => text.slice(0, length).toWellFormed();

function noteOf(line: string, read: (text: string) => string): Note | null {
  const [, level, rest = "", said = ""] = COMMAND.exec(line) ?? [];
  if (level === undefined) return null;
  const values = new Map(
    rest.split(",").map((each) => {
      const at = each.indexOf("=");
      return [each.slice(0, at).trim(), read(each.slice(at + 1).trim())] as const;
    }),
  );
  const path = (values.get("file") ?? "").replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  const message = upTo(read(said).trim(), 2000);
  // GitHub refuses the whole check for a path outside the repository.
  if (path === "" || path.length > 500 || /^([/~]|[A-Za-z]:)|(^|\/)\.\.(\/|$)/.test(path) || message === "")
    return null;
  const number = (name: string) => {
    const value = Number(values.get(name));
    return Number.isSafeInteger(value) && value > 0 ? value : 1;
  };
  const startLine = number("line");
  const title = upTo(values.get("title") ?? "", 255);
  return {
    level: LEVELS[level as keyof typeof LEVELS],
    path,
    startLine,
    endLine: Math.max(startLine, number("endLine")),
    message,
    ...(title === "" ? {} : { title }),
  };
}

/** Matches a folder however the program wrote its separators. */
function folderPattern(folder: string, after: string) {
  const parts = folder.split(/[\\/]+/).map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(parts.join("[\\\\/]+") + after, process.platform === "win32" ? "gi" : "g");
}
const formsOf = (folder: string) => {
  try {
    return [...new Set([realpathSync(folder), folder])];
  } catch {
    return [folder];
  }
};

/** Reads the output of one build in its checkouts as it comes, and keeps only its end. */
export class PrintedLog {
  #log = "";
  /** The start of the log is not there any more. */
  #cut = false;
  readonly #notes: Note[] = [];
  /** The line that each stream did not end yet, so two streams never mix inside one line. */
  readonly #open = { stdout: "", stderr: "" };
  readonly #decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  readonly #paths: readonly (readonly [RegExp, string])[];

  readonly #values: readonly string[];

  constructor(folders: readonly string[], maskValues: readonly string[], home = homedir()) {
    this.#values = expandSecretVariants(maskValues);
    // A name that goes on is another folder.
    const end = "(?![A-Za-z0-9_-])";
    this.#paths = [
      ...folders.flatMap(formsOf).flatMap(
        (each) =>
          [
            [folderPattern(each, "[\\\\/]+(?=[^\\s\\\\/])"), ""],
            [folderPattern(each, end), "."],
          ] as const,
      ),
      ...formsOf(home).map((each) => [folderPattern(each, end), "~"] as const),
    ];
  }

  readonly take = (bytes: Uint8Array, stream: "stdout" | "stderr") => {
    const text = this.#open[stream] + this.#decoders[stream].decode(bytes, { stream: true });
    const lines = text.split("\n");
    this.#open[stream] = this.#last(lines.pop()!, 2 * MAX_LOG_TAIL_BYTES);
    for (const line of lines) this.#keep(line);
  };

  #last(text: string, length: number) {
    if (text.length > length) this.#cut = true;
    return text.slice(-length);
  }

  #keep(line: string) {
    this.#log += `${line}\n`;
    // A long log is not cut at each line. Twice the size is there in the end, because a clean line is shorter.
    if (this.#log.length > 4 * MAX_LOG_TAIL_BYTES) this.#log = this.#last(this.#log, 2 * MAX_LOG_TAIL_BYTES);
    if (this.#notes.length >= MAX_NOTES || !line.includes("::")) return;
    const note = noteOf(this.#plain(line), (text) => this.#masked(unescaped(text)));
    if (note !== null) this.#notes.push(note);
  }

  /** One line as a terminal shows it in the end, a progress bar wrote over itself, and without the folders of this machine. */
  #plain(line: string) {
    let text = stripVTControlCharacters(line).replace(/\r+$/, "");
    text = text.slice(text.lastIndexOf("\r") + 1);
    for (const [path, says] of this.#paths) text = text.replaceAll(path, says);
    // oxlint-disable-next-line no-control-regex -- GitHub refuses some of them.
    return text.replaceAll(/[\0-\x08\x0b-\x1f\x7f]/g, "").toWellFormed();
  }

  /** The job-shim masked what the command wrote. A value with a control character in it is whole only now. */
  #masked = (text: string) => scrubSecrets(text, this.#values);

  readonly clean = (line: string) => this.#masked(this.#plain(line));

  end(): Printed {
    for (const stream of ["stdout", "stderr"] as const) {
      const rest = this.#open[stream] + this.#decoders[stream].decode();
      this.#open[stream] = "";
      if (rest !== "") this.#keep(rest);
    }
    const lines = this.#log.split("\n").map((line) => this.#plain(line));
    const all = Buffer.from(this.#masked(lines.join("\n")).trim());
    let from = Math.max(0, all.length - MAX_LOG_TAIL_BYTES);
    // Never the second half of a character.
    while ((all[from]! & 0xc0) === 0x80) from += 1;
    const log = all.toString("utf8", from);
    // What is left of a line that was cut starts in the middle of a word, so only a line alone keeps that.
    return {
      log: this.#cut || from > 0 ? log.slice(log.indexOf("\n") + 1) : log,
      notes: [...this.#notes],
    };
  }
}
