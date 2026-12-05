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
      (bytes, output) => (text[output] += decoder.decode(bytes)),
      new AbortController().signal,
    );
    expect(code).toBe(7);
    expect(text).toEqual({ stdout: "out\n", stderr: "err\n" });
  });

  it.skipIf(process.platform === "win32")("a stop ends the program and its background program", async () => {
    const abort = new AbortController();
    let background = 0;
    const ended = bunRunner.stream(
      ["sh", "-c", "sleep 30 & echo $!; wait"],
      (bytes) => {
        background = Number(new TextDecoder().decode(bytes).trim());
        abort.abort();
      },
      abort.signal,
    );
    await ended;
    expect(background).toBeGreaterThan(0);
    expect(await until(() => !alive(background), 2000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("a clean end leaves a background program alone", async () => {
    let background = 0;
    const code = await bunRunner.stream(
      ["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"],
      (bytes) => (background = Number(new TextDecoder().decode(bytes).trim())),
      new AbortController().signal,
    );
    expect(code).toBe(0);
    expect(alive(background)).toBe(true);
    process.kill(background, "SIGKILL");
  });
});
