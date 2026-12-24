// What a command printed, for the check of its commit (events/commit-check): the end of its log, and a note for each
// `::error file=…,line=…::…`, `warning` or `notice`, as GitHub Actions reads them. The job-shim masked the values
// already. Everybody may read the commit, so no path tells where this machine keeps the checkout or who uses it.
import { MAX_LOG_TAIL_BYTES, MAX_NOTES, type Printed } from "@kitshn/core";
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

function noteOf(line: string): Note | null {
  const [, level, rest = "", said = ""] = COMMAND.exec(line) ?? [];
  if (level === undefined) return null;
  const values = new Map(
    rest.split(",").map((each) => {
      const at = each.indexOf("=");
      return [each.slice(0, at).trim(), unescaped(each.slice(at + 1).trim())] as const;
    }),
  );
  const path = (values.get("file") ?? "").replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  const message = upTo(unescaped(said).trim(), 2000);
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

/** Reads the output of one command in the checkout `folder` as it comes, and keeps only its end. */
export class PrintedLog {
  readonly #lines: string[] = [];
  #bytes = 0;
  readonly #notes: Note[] = [];
  /** The line that each stream did not end yet, so two streams never mix inside one line. */
  readonly #open = { stdout: "", stderr: "" };
  readonly #decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  readonly #paths: readonly (readonly [RegExp, string])[];

  constructor(folder: string, home = homedir()) {
    // A name that goes on is another folder.
    const end = "(?![A-Za-z0-9_-])";
    this.#paths = [
      ...formsOf(folder).flatMap(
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
    this.#open[stream] = lines.pop()!.slice(-MAX_LOG_TAIL_BYTES);
    for (const line of lines) this.#keep(line);
  };

  #keep(raw: string) {
    const line = raw.slice(-MAX_LOG_TAIL_BYTES);
    this.#lines.push(line);
    this.#bytes += Buffer.byteLength(line) + 1;
    // Twice the size, so a long log is not cut at each line.
    if (this.#bytes > 2 * MAX_LOG_TAIL_BYTES) this.#cut();
    if (this.#notes.length >= MAX_NOTES || !line.includes("::")) return;
    const note = noteOf(this.clean(line));
    if (note !== null) this.#notes.push(note);
  }

  #cut() {
    let from = this.#lines.length;
    let bytes = 0;
    while (from > 0) {
      const next = Buffer.byteLength(this.#lines[from - 1]!) + 1;
      if (bytes + next > MAX_LOG_TAIL_BYTES + 1) break;
      bytes += next;
      from -= 1;
    }
    this.#lines.splice(0, from);
    this.#bytes = bytes;
  }

  /** One line as a terminal shows it in the end, a progress bar wrote over itself, and without the folders of this machine. */
  clean(line: string) {
    let text = stripVTControlCharacters(line).replace(/\r+$/, "");
    text = text.slice(text.lastIndexOf("\r") + 1);
    for (const [path, says] of this.#paths) text = text.replaceAll(path, says);
    // oxlint-disable-next-line no-control-regex -- GitHub refuses some of them.
    return text.replaceAll(/[\0-\x08\x0b-\x1f\x7f]/g, "").toWellFormed();
  }

  end(): Printed {
    for (const stream of ["stdout", "stderr"] as const) {
      const rest = this.#open[stream] + this.#decoders[stream].decode();
      this.#open[stream] = "";
      if (rest !== "") this.#keep(rest);
    }
    this.#cut();
    const log = this.#lines.map((line) => this.clean(line)).join("\n");
    // A path that got shorter leaves room, and a home with a short name can make it longer.
    return { log: log.slice(-MAX_LOG_TAIL_BYTES).trim(), notes: [...this.#notes] };
  }
}
