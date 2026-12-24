import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const folder = mkdtempSync(join(tmpdir(), "kitshn-stdin-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

// Pass a real, partly read fd as the child's stdin. Feeding spawnSync an input buffer would test a pipe.
function readFrom(module: string, bytes: Buffer, offset: number, mode: "input" | "stdin") {
  const file = join(folder, "source");
  writeFileSync(file, bytes);
  const fd = openSync(file, "r");
  try {
    if (offset) expect(readSync(fd, Buffer.alloc(offset), 0, offset, null)).toBe(offset);
    const script = `
      import { processIo } from "${module}";
      import { createHash } from "node:crypto";
      const io = processIo("test");
      const hash = createHash("sha256");
      ${mode === "input" ? "for await (const chunk of io.input()) hash.update(chunk);" : "hash.update(await io.stdin());"}
      io.close?.();
      console.log(hash.digest("hex"));
    `;
    const result = spawnSync("bun", ["-e", script], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      stdio: [fd, "pipe", "pipe"],
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(createHash("sha256").update(bytes.subarray(offset)).digest("hex"));
  } finally {
    closeSync(fd);
  }
}

describe.each(["./src/v3/machine-cli.ts", "../kitshn/src/v3/process-io.ts"])("%s", (module) => {
  it("streams binary stdin from the inherited file position through EOF", () => {
    const bytes = randomBytes(1024 * 1024 + 65539);
    for (const offset of [0, 65539, bytes.length]) readFrom(module, bytes, offset, "input");
  });
  it("reads text from the inherited position too", () => {
    readFrom(module, Buffer.from('skip{"text":"こんにちは"}'), 4, "stdin");
  });
});
