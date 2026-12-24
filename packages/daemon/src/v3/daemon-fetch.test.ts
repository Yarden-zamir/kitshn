import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { daemonFetch } from "./daemon-fetch.ts";
import { newDaemonAnswers } from "./machine-cli.ts";
import type { LocalStatus } from "./protocol.ts";
import { tempFolder } from "./testkit.ts";

/** A fake daemon on a socket in a temporary folder: `onLine` sees each line that the CLI sends. */
async function fakeDaemon(onLine: (line: Record<string, unknown>, socket: Socket) => void) {
  const path = join(tempFolder(), "plugins.sock");
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        onLine(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>, socket);
        buffer = buffer.slice(newline + 1);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  onTestFinished(() => void server.close());
  return path;
}

const reply = (socket: Socket, message: object) => socket.write(`${JSON.stringify(message)}\n`);
const post = (body?: RequestInit["body"], signal?: AbortSignal): RequestInit => ({
  method: "POST",
  body: body ?? "{}",
  signal: signal ?? null,
});

describe("the fetch of the CLI through the daemon (forward)", () => {
  it("fails when the daemon ends the answer with no status", async () => {
    const path = await fakeDaemon((line, socket) => {
      if (line["type"] === "forward-end") reply(socket, { type: "forward-end", error: null });
    });
    const call = daemonFetch(path, "https://kit.example", () => "a.b");
    await expect(call(new URL("https://kit.example/op/state.read"), post())).rejects.toThrow(
      "ended the answer with no status",
    );
  });

  it("stops the upload of a body when the daemon refuses early", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    // A body that never ends: only a refusal stops it.
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(chunk),
      cancel: () => void (cancelled = true),
    });
    const path = await fakeDaemon((line, socket) => {
      if (line["type"] === "forward") reply(socket, { type: "forward-end", error: "the token expired." });
    });
    const call = daemonFetch(path, "https://kit.example", () => "a.b");
    await expect(call(new URL("https://kit.example/op/release.upload"), post(body))).rejects.toThrow(
      "refused the request: the token expired.",
    );
    expect(cancelled).toBe(true);
  });

  it("sends nothing for a signal that is already aborted", async () => {
    const lines: unknown[] = [];
    const path = await fakeDaemon((line) => void lines.push(line));
    const call = daemonFetch(path, "https://kit.example", () => "a.b");
    await expect(
      call(new URL("https://kit.example/op/state.read"), post(undefined, AbortSignal.abort())),
    ).rejects.toThrow("aborted");
    expect(lines).toEqual([]);
  });
});

describe("the wait for the daemon after a restart (K-601)", () => {
  const status = (pid?: number) =>
    ({
      version: "3",
      machineId: "m1",
      connected: false,
      server: "",
      plugins: [],
      grantsCount: 0,
      pid,
    }) as unknown as LocalStatus;

  it("ends when another process answers, not while the old one still does", async () => {
    let pid = 7;
    const path = await fakeDaemon((_line, socket) => reply(socket, { ok: true, data: status(pid) }));
    expect(await newDaemonAnswers(path, status(7), 300)).toBe(false);
    setTimeout(() => (pid = 8), 300);
    expect(await newDaemonAnswers(path, status(7), 5000)).toBe(true);
  });

  it("takes any daemon when none answered before, or when the old one does not name its process", async () => {
    const path = await fakeDaemon((_line, socket) => reply(socket, { ok: true, data: status(7) }));
    expect(await newDaemonAnswers(path, null, 300)).toBe(true);
    expect(await newDaemonAnswers(path, status(), 300)).toBe(true);
    expect(await newDaemonAnswers(join(tempFolder(), "none.sock"), null, 300)).toBe(false);
  });
});
