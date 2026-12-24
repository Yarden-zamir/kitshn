import { MAX_LOG_TAIL_BYTES, MAX_NOTES } from "@kitshn/core";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { PrintedLog } from "./printed.ts";

const FOLDER = "/Users/ann/Library/kitshn/event-runs/x1";
const bytes = (text: string) => new TextEncoder().encode(text);
const read = (text: string, log = new PrintedLog([FOLDER], [], "/Users/ann")) => {
  log.take(bytes(text), "stdout");
  return log.end();
};

describe("the log", () => {
  it.each([
    [`${FOLDER}/src/a.ts:3 and ${FOLDER}`, "src/a.ts:3 and ."],
    [`(${FOLDER}/a) "${FOLDER}/b"`, '(a) "b"'],
    ["/Users/ann/.bun/bin and /Users/ann", "~/.bun/bin and ~"],
    // Another person and another folder keep their names.
    ["/Users/anna/x /Users/ann-2", "/Users/anna/x /Users/ann-2"],
    [`${FOLDER}2/a`, "~/Library/kitshn/event-runs/x12/a"],
    ["\u001b[31mred\u001b[0m \u001b]8;;http://x\u0007link\u001b]8;;\u0007", "red link"],
    ["10%\r50%\r100%\r\ndone\r\n", "100%\ndone"],
    ["a\u0000b\u0007\tc", "ab\tc"],
  ])("reads %j as %j", (text, says) => {
    expect(read(text).log).toBe(says);
  });

  it("hides a folder that a link leads to, by both of its names", () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), "kitshn-printed-")));
    const link = `${real}-link`;
    symlinkSync(real, link);
    onTestFinished(() => {
      rmSync(link);
      rmSync(real, { recursive: true });
    });
    expect(read(`${real}/a ${link}/b`, new PrintedLog([link], [], "/Users/ann")).log).toBe("a b");
  });

  it("keeps the end, starts at a line, and stays below what GitHub takes", () => {
    const lines = Array.from({ length: 40_000 }, (_, at) => `line ${at} é`);
    const { log } = read(lines.join("\n"));
    expect(new TextEncoder().encode(log).length).toBeLessThanOrEqual(MAX_LOG_TAIL_BYTES);
    expect(new TextEncoder().encode(log).length).toBeGreaterThan(MAX_LOG_TAIL_BYTES - 100);
    expect(log.endsWith("line 39999 é")).toBe(true);
    expect(log).toMatch(/^line \d+ é\n/);
    // One line with no end does not fill the memory.
    const long = new PrintedLog([FOLDER], [], "/Users/ann");
    for (let at = 0; at < 100; at++) long.take(bytes("x".repeat(10_000)), "stdout");
    expect(long.end().log).toHaveLength(MAX_LOG_TAIL_BYTES);
    const wide = read(`readable\n${"é".repeat(MAX_LOG_TAIL_BYTES)}failed\n\n`).log;
    expect(new TextEncoder().encode(wide).length).toBeLessThanOrEqual(MAX_LOG_TAIL_BYTES);
    expect(wide).toMatch(/^é+failed$/);
    // The rest of a cut path could name who uses this machine.
    expect(read(`${"/Users/ann/x ".repeat(20_000)}\nlast`).log).toBe("last");
  });

  it("masks a value that comes together only when the text is clean", () => {
    const value = "example-value, 100%";
    const log = new PrintedLog([FOLDER], [value], "/Users/ann");
    // Each line passes the mask of the job-shim, because the value is not in it yet.
    log.take(bytes("a example-\u001b[0mvalue, 100%\nb exam\u0000ple-value, 100%\n"), "stdout");
    log.take(bytes("::error file=a.ts,title=example-value%2C 100%25::is example-value, 100%25\n"), "stdout");
    const printed = log.end();
    expect(printed.log).toMatch(/^a \[secret\]\nb \[secret\]\n/);
    expect(printed.notes).toMatchObject([{ title: "[secret]", message: "is [secret]" }]);
    expect(log.clean("example-\u001b[0mvalue, 100%")).toBe("[secret]");
  });

  it("puts whole lines of both streams in their order, also when a character comes in two parts", () => {
    const log = new PrintedLog([FOLDER], [], "/Users/ann");
    const euro = bytes("€");
    log.take(bytes("out 1"), "stdout");
    log.take(bytes("err 1\n"), "stderr");
    log.take(euro.subarray(0, 1), "stdout");
    log.take(euro.subarray(1), "stdout");
    log.take(bytes("\nlast"), "stdout");
    expect(log.end().log).toBe("err 1\nout 1€\nlast");
  });
});

describe("the notes", () => {
  it("reads a line of spaces in no time", () => {
    const start = performance.now();
    expect(read(`::error${" ".repeat(59_000)}`).notes).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it.each([
    [
      `::error file=${FOLDER}/src/a.ts,line=3,endLine=5,title=Types%2C again::no%0Aname: 100%25`,
      {
        level: "failure",
        path: "src/a.ts",
        startLine: 3,
        endLine: 5,
        title: "Types, again",
        message: "no\nname: 100%",
      },
    ],
    [
      "  ::warning file=./b.ts::x",
      { level: "warning", path: "b.ts", startLine: 1, endLine: 1, message: "x" },
    ],
    [
      "::notice file=c\\d.ts,line=9,endLine=2::x",
      { level: "notice", path: "c/d.ts", startLine: 9, endLine: 9, message: "x" },
    ],
  ])("reads %s", (line, note) => {
    expect(read(line).notes).toEqual([note]);
  });

  it.each([
    "::error::no file",
    "::error file=a.ts::",
    "::debug file=a.ts::x",
    "::error file=/etc/passwd::x",
    "::error file=../a::x",
    "::error file=C:/a::x",
    "::error file=/Users/ann/x::x",
    "text ::error file=a.ts::x",
  ])("makes none of %s, which stays in the log", (line) => {
    const { log, notes } = read(line);
    expect(notes).toEqual([]);
    expect(log).not.toBe("");
  });

  it("keeps the first ones, also when their lines left the log", () => {
    const text = Array.from({ length: 5000 }, (_, at) => `::error file=a${at}.ts::${"x".repeat(100)}`).join(
      "\n",
    );
    const { notes, log } = read(text);
    expect(notes).toHaveLength(MAX_NOTES);
    expect(notes[0]?.path).toBe("a0.ts");
    expect(log).not.toContain("a0.ts");
  });
});
