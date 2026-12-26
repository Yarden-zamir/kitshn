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
  ["#!/usr/bin/env -i sh\n", ["/usr/bin/env", "-i sh"], "env"],
])("the first line of %j starts its program", (text, program, name) => {
  expect<readonly string[]>(scriptProgram(text)).toEqual(program);
  expect(programName(scriptProgram(text))).toBe(name);
});

test("nothing in a script hides from its reader or looks like another line", () => {
  expect(programText("a\tb\nc\u202Ed ↵\n\u0000")).toBe("a  b↵\nc\\u202ed \\u21b5↵\n\\u0000");
  expect(scriptLines("a\nb\n")).toEqual(["a", "b"]);
  expect(scriptLines("a\n\n")).toEqual(["a", ""]);
});

test("a call holds a command or a script, never both or none", () => {
  const input = (more: object) => () => decodeExecOpInput("exec.run", { cardId: "box", ...more });
  expect(input({ script: { text: "ls" } })()).toMatchObject({ script: { text: "ls" }, stdin: false });
  for (const wrong of [
    {},
    { argv: ["ls"], script: { text: "ls" } },
    { script: { text: "" } },
    { script: { text: "a\0" } },
    { script: { text: "ä".repeat(SCRIPT_MAX_BYTES / 2) + "x" } },
    ...["../x", "a/b", ".profile", "a b", "-x", ""].map((name) => ({ script: { text: "ls", name } })),
  ])
    expect(input(wrong)).toThrow();
  expect(isScript("ä".repeat(SCRIPT_MAX_BYTES / 2))).toBe(true);
});
