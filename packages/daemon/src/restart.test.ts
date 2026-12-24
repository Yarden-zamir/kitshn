import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, type RequestOptions, request } from "node:http";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { restartSoon, windowsRestartArgs } from "./restart.ts";
import type { Platform } from "./service.ts";
import { until } from "./v3/testkit.ts";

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
  /** Asks one after the other until `stop`, and notes each answer that is not the one of a daemon that serves. */
  function ask(options: RequestOptions, stop: AbortSignal) {
    const seen = { answers: 0, failures: [] as string[], longestMs: 0 };
    const one = () =>
      new Promise<string>((resolve) => {
        const call = request(options, (answer) => {
          let body = "";
          answer.on("data", (chunk) => (body += chunk)).on("end", () => resolve(body));
        });
        call.on("error", (error) => resolve(String(error)));
        call.end();
      });
    const done = (async () => {
      while (!stop.aborted) {
        const begun = performance.now();
        const body = await one();
        seen.longestMs = Math.max(seen.longestMs, performance.now() - begun);
        if (body === "v1") seen.answers += 1;
        else seen.failures.push(body);
        await Bun.sleep(5);
      }
      return seen;
    })();
    return done;
  }

  /** A caller that sends a known row of bytes, and compares each one that comes back. */
  function talk(path: string) {
    const socket = connect(path);
    const byte = (at: number) => (at * 7 + (at >> 8)) & 0xff;
    const seen = {
      socket,
      sent: 0,
      got: 0,
      wrong: false,
      closed: false,
      send(count: number) {
        if (seen.closed) return;
        const from = seen.sent;
        seen.sent += count;
        socket.write(Uint8Array.from({ length: count }, (_, at) => byte(from + at)));
      },
    };
    socket.on("data", (data: Buffer) => {
      for (const value of data) if (value !== byte(seen.got++)) seen.wrong = true;
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => (seen.closed = true));
    onTestFinished(() => void socket.destroy());
    return seen;
  }
  type Talk = ReturnType<typeof talk>;
  /** Like `ask`, on one connection, and each request comes in pieces. */
  async function askInPieces(port: number, stop: AbortSignal) {
    const seen = { answers: 0, failures: [] as string[] };
    const socket = connect(port, "127.0.0.1");
    onTestFinished(() => void socket.destroy());
    let got = "";
    let closed = false;
    socket.on("data", (data) => (got += String(data)));
    socket.on("error", (error) => seen.failures.push(String(error)));
    socket.on("close", () => (closed = true));
    while (!stop.aborted && !closed) {
      got = "";
      for (const piece of ["GET / HT", "TP/1.1\r\nHo", "st: a\r\nX: ", "1\r", "\n\r\n"]) {
        socket.write(piece);
        await Bun.sleep(8);
      }
      await until(() => closed || got.endsWith("v1") || got.includes("HTTP/1.1 4"), "an answer", 20_000);
      if (got.startsWith("HTTP/1.1 200")) seen.answers += 1;
      else seen.failures.push(got || "closed");
    }
    return seen;
  }

  it("brings the version before it back in the same process, and no caller hears of it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "k3-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const [source, binary, next, log, socketPath] = ["daemon.ts", "daemon", "daemon.new", "log", "s"].map(
      (name) => join(folder, name),
    ) as [string, string, string, string, string];
    const from = (file: string) => JSON.stringify(join(import.meta.dirname, file));
    const free = createServer().listen(0, "127.0.0.1");
    await once(free, "listening");
    const { port } = free.address() as AddressInfo;
    await new Promise((resolve) => free.close(resolve));
    // What the streams of the daemon lead to: it sends each byte back.
    const echo = createServer((socket) => void socket.on("error", () => socket.destroy()).pipe(socket));
    echo.listen(0, "127.0.0.1");
    await once(echo, "listening");
    onTestFinished(() => void echo.close());
    const echoPort = (echo.address() as AddressInfo).port;
    // The start of a daemon, with the real gate, the real marker, the real sockets and the real restart.
    writeFileSync(
      source,
      `import { spawn, spawnSync } from "node:child_process";
      import { appendFileSync, copyFileSync, existsSync, renameSync } from "node:fs";
      import { once } from "node:events";
      import { createServer as createHttp } from "node:http";
      import { connect, createServer } from "node:net";
      import { exitLog, updateGate } from ${from("boot.ts")};
      import { Requests, adopt, listen, stream } from ${from("kept.ts")};
      import { restartSoon } from ${from("restart.ts")};
      import { writeMarker } from ${from("update.ts")};
      const version = process.env.TEST_VERSION, folder = process.argv[2];
      const log = (...words) => appendFileSync(folder + "/log", [version, process.pid, ...words].join(" ") + "\\n");
      adopt();
      exitLog(process.platform, folder, version, log);
      log("starts");
      const serve = async (place) => {
        const server = createHttp((_, answer) => answer.end(version));
        const listener = createServer((socket) => void server.emit("connection", socket));
        await listen(listener, place, { requests: new Requests(server) });
      };
      const serveStreams = async (place, resume) => {
        const server = createServer((near) => {
          near.on("error", () => near.destroy());
          stream(server, { of: version }, near, connect(${echoPort}, "127.0.0.1").on("error", () => {}));
        });
        await listen(server, place, { resume: (info, near, far) => resume(server, info, near, far) });
      };
      const children = async () => {
        const child = spawn("ls", ["/dev/fd"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
        const [data] = await once(child.stdout, "data");
        for (const list of [data, spawnSync("ls", ["/dev/fd"]).stdout])
          log("child has", String(list).trim().split("\\n").length, "files");
      };
      if (!process.env.KITSHN_KEPT && version === "v1" && !existsSync(folder + "/update")) await children();
      if (await updateGate(process.platform, folder, version, log)) {
        if (version === "v2") throw new Error("broken");
        await serve({ host: "127.0.0.1", port: ${port} });
        await serve({ path: folder + "/s" });
        // Each stream waits a while for its answer, as for the policy. The access to the second door ended meanwhile.
        await serveStreams({ path: folder + "/on" }, (server, info, near, far) => setTimeout(() => stream(server, info, near, far), 300));
        await serveStreams({ path: folder + "/off" }, (server, info, near) => setTimeout(() => near.destroy(), 300));
        await children();
        log("serves");
        const timer = setInterval(() => {
          if (!existsSync(folder + "/update") || !existsSync(folder + "/daemon.new")) return;
          clearInterval(timer);
          log("child", spawn("sleep", ["0.8"], { detached: true, stdio: "ignore" }).pid);
          copyFileSync(folder + "/daemon", folder + "/daemon.old");
          renameSync(folder + "/daemon.new", folder + "/daemon");
          const deadline = Date.now() + 300000;
          writeMarker(folder, { jobId: 0, from: "v1", to: "v2", previous: folder + "/daemon.old", deadline, starts: 0, state: "pending" });
          restartSoon(process.platform, log, () => Bun.sleep(300));
        }, 20);
      }`,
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
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const serves = (times: number) => () =>
      lines().filter((line) => line.endsWith(" serves")).length >= times;
    const daemon = Bun.spawn([binary, folder], { stdout: "ignore", stderr: "ignore" });
    onTestFinished(() => daemon.kill("SIGKILL"));
    await until(serves(1), "the first daemon", 20_000);
    const stop = new AbortController();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const tcp = { host: "127.0.0.1", port };
    const asked = [
      { ...tcp, agent: false as const },
      { ...tcp, agent },
      { socketPath, agent: false as const },
    ].map((options) => ask(options, stop.signal));
    const [numbers, bulk, refused] = ["on", "on", "off"].map((name) => talk(join(folder, name))) as [
      Talk,
      Talk,
      Talk,
    ];
    const counting = setInterval(() => (numbers.send(20), refused.send(20)), 1);
    // More than the queues of the system take, and a caller that reads slowly.
    bulk.send(30_000_000);
    const slow = setInterval(() => (bulk.socket.pause(), setTimeout(() => bulk.socket.resume(), 15)), 20);
    // Some of these requests begin while the daemon stops, on a connection that rested before.
    const pieces = Array.from({ length: 8 }, async (_, at) => {
      await Bun.sleep(at * 6);
      return askInPieces(port, stop.signal);
    });
    await Bun.sleep(200);
    writeFileSync(join(folder, "update"), "");
    await until(serves(2), "the daemon that came back", 30_000);
    await Bun.sleep(500);
    stop.abort();
    clearInterval(counting);
    clearInterval(slow);
    await until(() => numbers.got === numbers.sent, "the last numbers");
    // Not one byte less, more or twice, over five switches.
    expect([numbers.wrong, numbers.closed, numbers.sent > 20_000]).toEqual([false, false, true]);
    // A stream that is never quiet closes, or it goes on. It has no gap in either case.
    await until(() => bulk.closed || bulk.got === bulk.sent, "the end of the bulk", 10_000);
    expect([bulk.wrong, bulk.got > 0]).toEqual([false, true]);
    // Nobody hears a byte after the access ended, and the caller learns that the stream is over.
    expect([refused.wrong, refused.closed]).toEqual([false, true]);
    const pid = daemon.pid;
    expect(lines().filter((line) => line.endsWith(" starts"))).toEqual(
      // The service manager sees no end, so nobody waits for it.
      ["v1", "v2", "v2", "v2", "v2", "v1"].map((version) => `${version} ${pid} starts`),
    );
    expect(JSON.parse(readFileSync(join(folder, "update.json"), "utf8"))).toMatchObject({
      state: "rolled-back",
      reason: expect.stringContaining("broken"),
    });
    for (const seen of await Promise.all(asked)) {
      expect(seen.failures).toEqual([]);
      expect(seen.answers).toBeGreaterThan(20);
    }
    for (const seen of await Promise.all(pieces)) {
      expect(seen.failures).toEqual([]);
      expect(seen.answers).toBeGreaterThan(5);
    }
    // A child before the first port opened, and later ones beside the ports: none holds a port or a caller.
    const files = lines().filter((line) => line.endsWith(" files"));
    expect(files).toEqual(Array(6).fill(files[0]));
    // A child that ended while the versions changed leaves the process table.
    const child = lines()
      .find((line) => /child \d+$/.test(line))!
      .split(" ")
      .at(-1)!;
    expect(spawnSync("ps", ["-o", "pid,stat,comm", "-p", child], { encoding: "utf8" }).stdout).not.toContain(
      child,
    );
  }, 90_000);
});

describe.skipIf(process.platform === "win32")("a stop that somebody wants", () => {
  let folder = "";
  let binary = "";
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "k3-"));
    binary = join(folder, "daemon");
    const from = (file: string) => JSON.stringify(join(import.meta.dirname, file));
    writeFileSync(
      join(folder, "daemon.ts"),
      `import { createServer } from "node:net";
      import { exitLog, updateGate } from ${from("boot.ts")};
      import { adopt, listen } from ${from("kept.ts")};
      import { restartSoon } from ${from("restart.ts")};
      import { runDaemon } from ${from("v3/main.ts")};
      const [folder, kind] = process.argv.slice(2);
      if (kind === "once") process.exit(0);
      const log = () => {};
      console.log("starts");
      adopt();
      exitLog(process.platform, folder, "v2", log);
      void runDaemon({}, {
        gate: () => updateGate(process.platform, folder, "v2", log),
        start: async () => {
          const server = createServer();
          await listen(server, { path: folder + "/s" });
          console.log("serves");
          let stops = 0;
          // Whoever asks a second time finds nothing left to do.
          const stop = async () => {
            if (stops++ > 0) return;
            await Bun.sleep(600);
            if (kind === "fails") throw new Error("a part does not stop");
            server.close();
            console.log("closed");
          };
          if (kind === "planned") restartSoon(process.platform, log, stop);
          return stop;
        },
        onSignal: (signal, handler) => process.on(signal, handler),
        exit: (code) => process.exit(code),
        log,
      });`,
    );
    execFileSync(process.execPath, ["build", "--compile", "daemon.ts", "--outfile", binary], {
      stdio: "pipe",
      cwd: folder,
    });
    // A Mac checks a new program at its first start, and that can take seconds. No case should pay for it.
    const first = spawnSync(binary, [folder, "once"], { timeout: 25_000 });
    expect(first.status).toBe(0);
  }, 60_000);
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it.each([
    ["fails while an update waits for its confirmation", "fails", 50, 1],
    ["comes before a planned restart", "planned", 100, 0],
    ["comes while the daemon already leaves for its restart", "planned", 700, 0],
  ])(
    "is the end when it %s",
    async (_, kind, afterMs, code) => {
      const data = join(folder, `${kind}${afterMs}`);
      mkdirSync(data);
      const marker = { jobId: 0, from: "v1", to: "v2", previous: binary, starts: 0, state: "pending" };
      writeFileSync(join(data, "update.json"), JSON.stringify({ ...marker, deadline: Date.now() + 300_000 }));
      const daemon = Bun.spawn([binary, data, kind], { stdout: "pipe", stderr: "ignore" });
      onTestFinished(() => daemon.kill("SIGKILL"));
      let said = "";
      const reads = (async () => {
        for await (const text of daemon.stdout.pipeThrough(new TextDecoderStream())) said += text;
      })();
      await until(() => said.includes("serves"), "the daemon", 10_000);
      await Bun.sleep(afterMs);
      daemon.kill("SIGTERM");
      expect(await Promise.race([daemon.exited, Bun.sleep(5000)])).toBe(code);
      await reads;
      // Nothing starts again. The stop has its time, except when the restart began to close the parts already.
      const whole = kind === "planned" && afterMs < 500 ? "closed\n" : "";
      expect([said, existsSync(join(data, "s"))]).toEqual([`starts\nserves\n${whole}`, kind === "fails"]);
    },
    30_000,
  );
});
