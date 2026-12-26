// A script that `exec.run` sends to a machine (`machines/whole-script`): what may be in it, which program runs it, and how a
// person reads it. kitshn and the machine use the same answer, so the page of a request never names another program.
import { visibleText } from "./ask.ts";

/** An approver reads all of it, and kitshn keeps it with the request. */
export const SCRIPT_MAX_BYTES = 64 * 1024;
/** A phone still shows this many. */
export const SCRIPT_MAX_LINES = 2000;
/** A file name that is safe in a path and in a line of text. */
export const SCRIPT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** The name of a script that has none, such as one from stdin. */
export const NO_SCRIPT_NAME = "script";

/** Whether a machine takes it as a script. */
export const isScript = (text: string): boolean =>
  text !== "" &&
  !text.includes("\0") &&
  new TextEncoder().encode(text).byteLength <= SCRIPT_MAX_BYTES &&
  scriptLines(text).length <= SCRIPT_MAX_LINES;

/**
 * The program of a script and at most one argument, as Linux reads the first line: `#!/usr/bin/env -S python3 -u` gives
 * `/usr/bin/env` and `-S python3 -u`. Without such a line it is `/bin/sh`, as a shell does it.
 */
export function scriptProgram(text: string): readonly [string, ...string[]] {
  const first = /^#![ \t]*([^ \t\n]+)[ \t]*([^\n]*)/.exec(text);
  if (first === null) return ["/bin/sh"];
  const argument = first[2]!.replace(/[ \t]+$/, "");
  return argument === "" ? [first[1]!] : [first[1]!, argument];
}

const UNNAMED = "the program of its first line";
/**
 * What a person calls that program: `python3` for `/usr/bin/env python3`. It is a plain name or none, because the first
 * line can hold any words, and `env` reads quotes in its own way.
 */
export function programName([program, argument = ""]: readonly [string, ...string[]]): string {
  const last = (path: string) => /(?:^|\/)([\w.+-]{1,64})$/.exec(path)?.[1] ?? UNNAMED;
  if (last(program) !== "env") return last(program);
  const words = argument.split(/[ \t]+/);
  // Without `-S`, `env` gets all of it as one word.
  if (words[0] === "-S") words.shift();
  else if (words.length > 1) return UNNAMED;
  const name = words.find((word) => !/^\w+=/.test(word)) ?? "-";
  return words.every((word) => /^[\w./:=+-]+$/.test(word)) && !name.startsWith("-") ? last(name) : UNNAMED;
}

/** The lines of a text that is a program. The break at its end starts no line. */
export const scriptLines = (text: string): readonly string[] => text.replace(/\n$/, "").split("\n");

const escaped = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
/**
 * Such a text as a person reads it, without quotes. `↵` ends each line, so a long line that wraps never looks like a new
 * one. A tab shows as `⇥`, and any other space or character that looks like nothing as its escape.
 */
export const programText = (text: string): string =>
  text
    .split("\n")
    .map((line) =>
      line
        .split("\t")
        // U+2800 is a braille letter without a dot, so no rule for spaces finds it.
        .map((part) => visibleText(part.replace(/[↵⇥\u2800]|[^\S ]/g, escaped)))
        .join("⇥ "),
    )
    .join("↵\n");
