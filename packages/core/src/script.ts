// A script that `exec.run` sends to a machine (`machines/whole-script`): what may be in it, which program runs it, and how a
// person reads it. kitshn and the machine use the same answer, so the page of a request never names another program.
import { visibleText } from "./ask.ts";

/** An approver reads all of it, and kitshn keeps it with the request. */
export const SCRIPT_MAX_BYTES = 64 * 1024;
/** A file name that is safe in a path and in a line of text. */
export const SCRIPT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** The name of a script that has none, such as one from stdin. */
export const NO_SCRIPT_NAME = "script";

/** Whether a machine takes it as a script. */
export const isScript = (text: string): boolean =>
  text !== "" && !text.includes("\0") && new TextEncoder().encode(text).byteLength <= SCRIPT_MAX_BYTES;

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

/** What a person calls that program: `python3` for `/usr/bin/env python3`. The first line itself says all of it. */
export function programName([program, argument = ""]: readonly [string, ...string[]]): string {
  const last = (path: string) => path.split("/").at(-1) || path;
  if (last(program) !== "env") return last(program);
  const words = argument.split(/[ \t]+/).filter((word) => word !== "" && word !== "-S");
  const name = words.find((word) => !word.includes("="));
  return name === undefined || name.startsWith("-") ? "env" : last(name.replace(/^-S/, ""));
}

/** The lines of a text that is a program. The break at its end starts no line. */
export const scriptLines = (text: string): readonly string[] => text.replace(/\n$/, "").split("\n");

/**
 * Such a text as a person reads it, without quotes. `↵` ends each line, so a long line that wraps never looks like a new
 * one, and a character that nobody can see shows as its escape.
 */
export const programText = (text: string): string =>
  text.replaceAll("↵", "\\u21b5").replaceAll("\t", "  ").split("\n").map(visibleText).join("↵\n");
