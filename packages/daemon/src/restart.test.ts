import { describe, expect, it, vi } from "vitest";
import { restartSoon, windowsRestartArgs } from "./restart.ts";
import type { Platform } from "./service.ts";

describe("the restart of the Windows task (K-622)", () => {
  it("starts the task from a waiter outside the task's run, after that run is over", () => {
    const [, , , launcher = ""] = windowsRestartArgs("\\kitshn\\daemon");
    // WMI makes the waiter, so it does not belong to the run that `IgnoreNew` would keep.
    expect(launcher).toContain("Invoke-CimMethod -ClassName Win32_Process -MethodName Create");
    const encoded = /-EncodedCommand (\S+)'/.exec(launcher)?.[1] ?? "";
    const waiter = Buffer.from(encoded, "base64").toString("utf16le");
    expect(waiter).toContain("while ($state -eq 'Running'");
    expect(waiter).toContain("Start-ScheduledTask -TaskPath '\\kitshn\\' -TaskName 'daemon'");
  });
});

describe("restartSoon", () => {
  /** Runs one restart with a fake exec and a fake exit, and returns the steps in order. */
  async function restart(
    platform: Platform,
    exec: (order: Array<string>) => void = () => {},
    stop: () => Promise<void> = () => Promise.resolve(),
  ) {
    vi.useFakeTimers();
    const order: Array<string> = [];
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      order.push(`exit:${String(code)}`);
      return undefined as never;
    }) as typeof process.exit);
    try {
      restartSoon(
        platform,
        (text) => order.push(`log:${text}`),
        async () => {
          await stop();
          order.push("stop");
        },
        (file, args) => {
          order.push(
            `exec:${file === process.execPath}:${args.join(" ") === process.argv.slice(2).join(" ")}`,
          );
          exec(order);
        },
      );
      expect(order).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      if (order.length === 0) await vi.advanceTimersByTimeAsync(10_000);
      return order;
    } finally {
      exit.mockRestore();
      vi.useRealTimers();
    }
  }

  it("exits after the daemon stopped, so systemd starts it", async () => {
    expect(await restart("linux")).toEqual(["stop", "exit:0"]);
  });

  it("runs the file at its own path in the same process on macOS, after the daemon stopped (K-629)", async () => {
    // The real exec never returns; the fake one does, so the exit follows here.
    expect(await restart("darwin")).toEqual(["stop", "exec:true:true", "exit:0"]);
  });

  it("starts again when a part of the daemon never closes", async () => {
    const late = "log:the daemon did not close in time and starts again anyway";
    const never = () => new Promise<void>(() => {});
    expect(await restart("darwin", undefined, never)).toEqual([late, "exec:true:true", "exit:0"]);
    expect(await restart("linux", undefined, never)).toEqual([late, "exit:0"]);
  });

  it("exits on macOS when the file cannot run, so launchd still starts the daemon", async () => {
    const order = await restart("darwin", () => {
      throw new Error("ENOENT");
    });
    expect(order).toEqual([
      "stop",
      "exec:true:true",
      "log:the daemon could not start in place (Error: ENOENT); launchd starts it",
      "exit:0",
    ]);
  });
});
