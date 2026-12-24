import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { isServed } from "./boot.ts";

it.skipIf(process.platform === "win32")(
  "a daemon counts as running while it serves its socket, not while only the file is there (K-601)",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "kitshn-boot-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const socket = join(folder, "plugins.sock");
    expect(await isServed(socket)).toBe(false);
    writeFileSync(socket, "");
    expect(await isServed(socket)).toBe(false);
    rmSync(socket);
    // It is too busy to answer.
    const daemon = createServer(() => {});
    await new Promise<void>((done) => daemon.listen(socket, done));
    expect(await isServed(socket)).toBe(true);
    // A crash leaves the file.
    renameSync(socket, `${socket}.left`);
    await new Promise((done) => daemon.close(done));
    expect(await isServed(`${socket}.left`)).toBe(false);
  },
);
