import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

it.each([
  ["goes on after a request that failed", {}, 0, "still here"],
  [
    "ends while an update waits for its confirmation, so the version before comes back",
    { state: "pending" },
    1,
    "",
  ],
])("%s", (_, marker, code, said) => {
  const folder = mkdtempSync(join(tmpdir(), "kitshn-boot-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  // Nobody can run the version before here, so the end is an ordinary one.
  const update = { jobId: 0, from: "v1", to: "v2", previous: "", deadline: 0, starts: 0, ...marker };
  writeFileSync(join(folder, "update.json"), JSON.stringify(update));
  const daemon = `import { exitLog } from ${JSON.stringify(join(import.meta.dirname, "boot.ts"))};
    exitLog("win32", ${JSON.stringify(folder)}, "v2", () => {});
    void Promise.reject(new Error("one request failed"));
    setTimeout(() => console.log("still here"), 50);`;
  const { status, stdout } = spawnSync(process.execPath, ["-e", daemon], { encoding: "utf8" });
  expect([status, stdout.trim()]).toEqual([code, said]);
  expect(readFileSync(join(folder, "daemon.log"), "utf8")).toContain("one request failed");
});

it.each([
  ["ends when the loop of its connection ends, so the service manager starts it again", "", 1, ""],
  ["stops without an error", "stop.abort();", 0, "still here"],
])("%s", (_, first, code, said) => {
  const folder = mkdtempSync(join(tmpdir(), "kitshn-boot-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const from = (file: string) => JSON.stringify(join(import.meta.dirname, file));
  // Nobody listens there, and the callback that hears of it fails.
  const daemon = `import { endsDaemon, exitLog } from ${from("boot.ts")};
    import { connectLoop } from ${from("v3/connect.ts")};
    exitLog("win32", ${JSON.stringify(folder)}, "v2", () => {});
    const stop = new AbortController();
    const deps = { identity: { server: "http://127.0.0.1:1" }, log: () => {} };
    ${first}
    endsDaemon("The connection", connectLoop(deps, stop.signal, () => { throw new Error("a callback failed"); }), stop.signal);
    setTimeout(() => (console.log("still here"), process.exit(0)), 2000);`;
  const { status, stdout } = spawnSync(process.execPath, ["-e", daemon], { encoding: "utf8" });
  expect([status, stdout.trim()]).toEqual([code, said]);
  if (code === 1) expect(readFileSync(join(folder, "daemon.log"), "utf8")).toContain("a callback failed");
});
