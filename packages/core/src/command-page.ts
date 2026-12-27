// What a request shows of a command, in the browser and in the terminal: the program itself, how it starts, where and
// with what it runs, and what of it nobody sees.
import { commandLines, visibleText } from "./ask.ts";
import type { RequestView } from "./request-contract.ts";
import { programText, scriptLines } from "./script.ts";
import { storageText } from "./size.ts";

export interface CommandPage {
  /** What the reader does not see, in whole sentences. */
  readonly hidden: readonly string[];
  readonly title: string;
  readonly program: readonly string[];
  /** Only for a script: the command that starts it. */
  readonly starts: readonly string[];
  readonly factsTitle: string;
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  readonly input: readonly string[];
}

export function commandPage(
  { argv, script, facts, variables, input, http, query, service }: NonNullable<RequestView["command"]>,
  caller: string,
): CommandPage {
  // A query has no arguments to keep apart, so it needs no quotes around it.
  // A script stands alone, as its file has it. The command that starts it follows.
  const code = script ? scriptLines(argv[script.at] ?? "").join("\n") : query ? argv.join(" ") : null;
  const program = code === null ? commandLines(argv) : programText(code).split("\n");
  const many = program.length > 1 ? `, ${program.length} lines` : "";
  const [values, they] = variables.length === 1 ? ["its value", "it"] : ["their values", "they"];
  const names = new Intl.ListFormat("en", { type: "conjunction" }).format(variables.map(visibleText));
  const file = typeof input === "object" ? input : null;
  return {
    hidden: [
      ...(variables.length > 0
        ? [`${caller} set ${names}. You do not see ${values}, and ${they} can change what the command does.`]
        : []),
      ...(file
        ? [`${caller} sends a file of ${storageText(file.bytes)} to it. You do not see what is in the file.`]
        : []),
      ...(input === "typed"
        ? [`${caller} can type anything into it while it runs, and you do not see it.`]
        : []),
    ],
    title: http ? "The call" : (script ? "The script" : query ? "The query" : "The command") + many,
    program,
    starts: script ? commandLines(argv.map((word, at) => (at === script.at ? script.name : word))) : [],
    factsTitle: query ? "The values in it" : service ? "How it runs" : "Where and with what",
    facts: facts.map(({ label, value }) => ({ label: visibleText(label), value: visibleText(value) })),
    input: file
      ? [`Input · ${storageText(file.bytes)}, exactly these: SHA-256 ${file.sha256.slice(0, 12)}`]
      : [],
  };
}
