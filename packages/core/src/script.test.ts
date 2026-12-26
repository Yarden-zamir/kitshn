import { expect, test } from "bun:test";
import { decodeExecOpInput } from "./exec-ops.ts";
import {
  SCRIPT_MAX_BYTES,
  isScript,
  programName,
  programText,
  scriptLines,
  scriptProgram,
} from "./script.ts";

const UNNAMED = "the program of its first line";
test.each([
  ["echo hi", ["/bin/sh"], "sh"],
  ["\n#!/bin/bash\n", ["/bin/sh"], "sh"],
  ["#!\necho", ["/bin/sh"], "sh"],
  ["#!/bin/bash", ["/bin/bash"], "bash"],
  ["#! /bin/bash -eu \necho", ["/bin/bash", "-eu"], "bash"],
  // One argument at most, as written.
  ["#!/bin/awk -v a=1 -f\n", ["/bin/awk", "-v a=1 -f"], "awk"],
  ["#!/usr/bin/env python3\n", ["/usr/bin/env", "python3"], "python3"],
  ["#!/usr/bin/env -S python3 -u\n", ["/usr/bin/env", "-S python3 -u"], "python3"],
  ["#!/usr/bin/env -S A=1 /opt/node\n", ["/usr/bin/env", "-S A=1 /opt/node"], "node"],
  ["#!/usr/bin/env -i sh\n", ["/usr/bin/env", "-i sh"], UNNAMED],
  // `env` gets both words as one here, and reads the quotes there. So neither starts python3.
  ["#!/usr/bin/env python3 -u\n", ["/usr/bin/env", "python3 -u"], UNNAMED],
  ["#!/usr/bin/env -S A='1 python3 2' evil\n", ["/usr/bin/env", "-S A='1 python3 2' evil"], UNNAMED],
  // A name is no sentence, whatever the first line says.
  [
    "#!/usr/bin/env python3\u00a0on\u00a0Kitchen\n",
    ["/usr/bin/env", "python3\u00a0on\u00a0Kitchen"],
    UNNAMED,
  ],
  [`#!/${"x".repeat(65)}`, [`/${"x".repeat(65)}`], UNNAMED],
])("the first line of %j starts its program", (text, program, name) => {
  expect<readonly string[]>(scriptProgram(text)).toEqual(program);
  expect(programName(scriptProgram(text))).toBe(name);
});

test("nothing in a script hides from its reader or looks like another line", () => {
  expect(programText("a\tb\nc\u202Ed ↵⇥\n\u0000")).toBe("a⇥ b↵\nc\\u202ed \\u21b5\\u21e5↵\n\\u0000");
  // Spaces that a shell takes for a part of a word.
  expect(programText("rm a\u00a0b\u3000c\r")).toBe("rm a\\u00a0b\\u3000c\\u000d");
  expect(scriptLines("a\nb\n")).toEqual(["a", "b"]);
  expect(scriptLines("a\n\n")).toEqual(["a", ""]);
});

test("different scripts look different, and each character that looks like nothing shows", () => {
  const alike = ["a\tb", "a  b", "a b", "a\u00a0b", "a⇥ b", "a\\u0009b", "a↵b", "a\nb"].map(programText);
  expect(new Set(alike).size).toBe(alike.length);
  const spaces = Array.from({ length: 11 }, (_, at) => String.fromCharCode(0x2000 + at));
  const blank = Array.from(
    "\t\r\v\f\u0085\u00a0\u00ad\u115f\u1680\u200b\u2028\u2029\u202f\u205f\u2800\u3000\u3164\ufeff\uffa0\u{e0020}",
  );
  expect([...blank, ...spaces].filter((char) => !/\\u|⇥/.test(programText(`a${char}b`)))).toEqual([]);
});

test("a call holds a command or a script, never both or none", () => {
  const input = (more: object) => () => decodeExecOpInput("exec.run", { cardId: "box", ...more });
  expect(input({ script: { text: "ls" } })()).toMatchObject({ script: { text: "ls" }, stdin: false });
  for (const wrong of [
    {},
    { argv: ["ls"], script: { text: "ls" } },
    { script: { text: "" } },
    { script: { text: "a\0" } },
    { script: { text: "a\n".repeat(2000) + "b" } },
    { script: { text: "ä".repeat(SCRIPT_MAX_BYTES / 2) + "x" } },
    ...["../x", "a/b", ".profile", "a b", "-x", ""].map((name) => ({ script: { text: "ls", name } })),
  ])
    expect(input(wrong)).toThrow();
  expect(isScript("ä".repeat(SCRIPT_MAX_BYTES / 2))).toBe(true);
  expect(isScript("a\n".repeat(2000))).toBe(true);
  // The refusal goes to logs, so it holds nothing of the script.
  expect(input({ script: { text: "TOKEN=hunter2\0" } })).not.toThrow("hunter2");
});
