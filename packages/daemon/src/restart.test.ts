import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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

  it("runs the file at its own path in the same process, after the daemon stopped (K-629)", async () => {
    // The real exec never returns; the fake one does, so the exit follows here.
    for (const os of ["linux", "darwin"] as const)
      expect(await restart(os)).toEqual(["stop", "exec:true:true", "exit:0"]);
  });

  it("starts again when a part of the daemon never closes", async () => {
    const late = "log:the daemon did not close in time and starts again anyway";
    const never = () => new Promise<void>(() => {});
    expect(await restart("linux", undefined, never)).toEqual([late, "exec:true:true", "exit:0"]);
  });

  it("exits when the file cannot run, so the service manager still starts the daemon", async () => {
    const order = await restart("linux", () => {
      throw new Error("ENOENT");
    });
    expect(order).toEqual([
      "stop",
      "exec:true:true",
      "log:the daemon could not start in place (Error: ENOENT); the service manager starts it",
      "exit:0",
    ]);
  });
});

describe.skipIf(process.platform === "win32")("a real update that crashes at its start (K-629)", () => {
  it("brings the version before it back, and only the crashes cost a new process", async () => {
    const folder = mkdtempSync(join(tmpdir(), "k3-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const [source, binary, next] = ["daemon.ts", "daemon", "daemon.new"].map((name) =>
      join(folder, name),
    ) as [string, string, string];
    const from = (file: string) => JSON.stringify(join(import.meta.dirname, file));
    // The start of a daemon, with the real gate, the real marker and the real restart.
    writeFileSync(
      source,
      `import { appendFileSync, copyFileSync, existsSync, renameSync } from "node:fs";
      import { exitLog, updateGate } from ${from("boot.ts")};
      import { restartSoon } from ${from("restart.ts")};
      import { writeMarker } from ${from("update.ts")};
      const version = process.env.TEST_VERSION, folder = process.argv[2];
      const log = (text) => appendFileSync(folder + "/log", [version, process.pid, text].join(" ") + "\\n");
      exitLog(process.platform, folder, version, log);
      log("starts");
      if (await updateGate(process.platform, folder, version, log)) {
        if (version === "v2") throw new Error("broken");
        if (existsSync(folder + "/daemon.new")) {
          copyFileSync(folder + "/daemon", folder + "/daemon.old");
          renameSync(folder + "/daemon.new", folder + "/daemon");
          const deadline = Date.now() + 300000;
          writeMarker(folder, { jobId: 0, from: "v1", to: "v2", previous: folder + "/daemon.old", deadline, starts: 0, state: "pending" });
          restartSoon(process.platform, log);
        } else log("serves");
        setInterval(() => {}, 1000);
      }`.replaceAll("\\\\n", "\\n"),
    );
    for (const [version, out] of [
      ["v1", binary],
      ["v2", next],
    ] as const)
      execFileSync(
        process.execPath,
        ["build", "--compile", "--define", `process.env.TEST_VERSION="${version}"`, source, "--outfile", out],
        { stdio: "pipe", cwd: folder },
      );
    const lines = () => (existsSync(join(folder, "log")) ? readFileSync(join(folder, "log"), "utf8") : "");
    const serves = () => /^v1 \d+ serves$/m.test(lines());
    // systemd and launchd: whatever ends starts again.
    const pids: number[] = [];
    while (!serves() && pids.length < 6) {
      const daemon = Bun.spawn([binary, folder], { stdout: "ignore", stderr: "ignore" });
      onTestFinished(() => daemon.kill("SIGKILL"));
      pids.push(daemon.pid);
      while (daemon.exitCode === null && !serves()) await Bun.sleep(50);
    }
    const starts = lines()
      .split("\n")
      .filter((line) => line.endsWith(" starts"))
      .map((line) => line.split(" ").slice(0, 2).join(" "));
    const [first, second, third, last] = pids;
    expect(starts).toEqual([
      `v1 ${first}`,
      // In the same process, so nothing waits for a service manager.
      `v2 ${first}`,
      `v2 ${second}`,
      `v2 ${third}`,
      `v2 ${last}`,
      `v1 ${last}`,
    ]);
    expect(JSON.parse(readFileSync(join(folder, "update.json"), "utf8"))).toMatchObject({
      state: "rolled-back",
      reason: expect.stringContaining("broken"),
    });
  }, 90_000);
});
