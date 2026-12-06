import { describe, expect, it } from "vitest";
import type { Output } from "./run.ts";
import { bunRunner } from "./run.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (condition: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  return condition();
};

describe("bunRunner.stream", () => {
  it("returns the exit code and passes stdout and stderr on", async () => {
    const text: Record<Output, string> = { stdout: "", stderr: "" };
    const decoder = new TextDecoder();
    const code = await bunRunner.stream(
      ["sh", "-c", "echo out; echo err >&2; exit 7"],
      (bytes, output) => {
        text[output] += decoder.decode(bytes);
      },
      new AbortController().signal,
    );
    expect(code).toBe(7);
    expect(text).toEqual({ stdout: "out\n", stderr: "err\n" });
  });

  it.skipIf(process.platform === "win32")("a stop ends the program and its background program", async () => {
    const abort = new AbortController();
    const decoder = new TextDecoder();
    let stdout = "";
    let background = 0;
    try {
      const ended = bunRunner.stream(
        ["sh", "-c", "sleep 30 & echo $!; wait"],
        (bytes) => {
          stdout += decoder.decode(bytes, { stream: true });
          const newline = stdout.indexOf("\n");
          if (newline !== -1 && background === 0) {
            background = Number(stdout.slice(0, newline).trim());
            abort.abort();
          }
        },
        abort.signal,
      );
      await ended;
      expect(background).toBeGreaterThan(0);
      expect(await until(() => !alive(background), 2000)).toBe(true);
    } finally {
      if (background > 0)
        try {
          process.kill(background, "SIGKILL");
        } catch {
          // Already ended.
        }
    }
  });

  it.skipIf(process.platform === "win32")("a clean end leaves a background program alone", async () => {
    const decoder = new TextDecoder();
    let stdout = "";
    let background = 0;
    try {
      const code = await bunRunner.stream(
        ["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"],
        (bytes) => {
          stdout += decoder.decode(bytes, { stream: true });
        },
        new AbortController().signal,
      );
      background = Number(stdout.trim());
      expect(code).toBe(0);
      expect(background).toBeGreaterThan(0);
      expect(alive(background)).toBe(true);
    } finally {
      if (background > 0)
        try {
          process.kill(background, "SIGKILL");
        } catch {
          // Already ended.
        }
    }
  });
});
