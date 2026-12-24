import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { comesBack, serves, socketMade } from "./boot.ts";

const os = process.platform as "darwin" | "linux";

describe.skipIf(process.platform === "win32")("whether a daemon runs already (K-601)", () => {
  function socket() {
    const folder = mkdtempSync(join(tmpdir(), "kitshn-boot-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    return join(folder, "plugins.sock");
  }
  /** Something that listens there, as a daemon does: its start replaces the socket of the one before. */
  async function listen(path: string, answer: string | null) {
    rmSync(path, { force: true });
    const server: Server = createServer((client) => {
      client.on("error", () => {});
      client.on("data", () => answer !== null && client.write(answer));
    });
    await new Promise<void>((done) => server.listen(path, done));
    onTestFinished(() => void server.close());
    return server;
  }

  it("counts only a program that answers", async () => {
    const path = socket();
    expect(await serves(path)).toBe(false);
    await listen(path, '{"id":"status","ok":true}\n');
    expect(await serves(path)).toBe(true);
    // A process that kept the socket but no longer runs a daemon says nothing.
    await listen(path, null);
    expect(await serves(path, 50)).toBe(false);
    // The file of a daemon that crashed.
    rmSync(path);
    writeFileSync(path, "");
    expect(await serves(path)).toBe(false);
  });

  it("waits for the daemon that starts, not for the one that ends", async () => {
    const path = socket();
    await listen(path, "old\n");
    const made = socketMade(os, path);
    expect(await comesBack(os, path, made, 300)).toBe(false);
    const back = comesBack(os, path, made, 5000);
    setTimeout(() => void listen(path, "new\n"), 300);
    expect(await back).toBe(true);
  });

  it("takes the first answer when no daemon ran before", async () => {
    const path = socket();
    const back = comesBack(os, path, socketMade(os, path), 5000);
    setTimeout(() => void listen(path, "new\n"), 100);
    expect(await back).toBe(true);
  });
});
