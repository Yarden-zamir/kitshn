import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { CliError } from "../cli-error.ts";
import { writeTo } from "./process-io.ts";

describe("processIo", () => {
  it("fails a write to a reader that went away (EPIPE) with a CliError, not a crash", async () => {
    const closed = new Writable({
      write: (_chunk, _encoding, done) => done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
    });
    const write = writeTo(closed);
    await expect(write(new Uint8Array([1]))).rejects.toBeInstanceOf(CliError);
    await expect(write(new Uint8Array([2]))).rejects.toThrow("the local output closed");
  });
});

it("knows a file with something in it, and takes nothing else for one", () => {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-stdin-"));
  const [some, none] = [join(dir, "some"), join(dir, "none")];
  writeFileSync(some, "x");
  writeFileSync(none, "");
  const script = `import { stdinIsFile } from ${JSON.stringify(import.meta.dirname + "/process-io.ts")}; console.log(stdinIsFile());`;
  const asked = (redirect: string) =>
    execFileSync("sh", ["-c", `"$0" -e "$1" ${redirect}`, "bun", script], { encoding: "utf8" }).trim();
  expect(asked(`< '${some}'`)).toBe("true");
  // Agents and schedules often have one of these, and none of them holds data for sure.
  for (const other of [`< '${none}'`, "< /dev/null", "<&-"]) expect(asked(other), other).toBe("false");
});
