// The TLS helper (tls-helper.ts) beside slow, broken and closed ends: nothing is lost, and nothing stays for ever.
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, connect, createServer as createListener } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { tempFolder, until } from "./testkit.ts";
import { TlsHelper } from "./tls-helper.ts";
import { heard, helperFor, left, machine } from "./tls-helper.fixture.ts";

describe.skipIf(process.platform === "win32")("the TLS helper at its limits", () => {
  it.each(["hang", "close", "coalesce"])("%s after confirming the address", async (mode) => {
    const data = tempFolder();
    const program = join(data, "slow.ts");
    writeFileSync(
      program,
      `
      import { createServer } from "node:net";
      const { path } = JSON.parse(await Bun.stdin.text());
      let control;
      createServer(socket => {
        if (control) {
          socket.once("data", () => {
            if ("${mode}" === "close") process.exit(0);
            if ("${mode}" === "coalesce") {
              socket.write(Buffer.concat([Buffer.from('{"ok":true}\\n'), Buffer.from([0, 255, 10, 65, 10])]));
            }
          });
          return;
        }
        control = socket;
        socket.once("close", () => process.exit(0));
        let buffer = "";
        socket.on("data", data => {
          buffer += data;
          const lines = buffer.split("\\n");
          buffer = lines.pop();
          for (const line of lines) if (line.startsWith("{")) {
            const order = JSON.parse(line);
            if (order.id) socket.write(order.id + "\\n");
          }
        });
      }).listen(path, () => console.log("ready"));
      setTimeout(() => process.exit(0), 4500);
    `,
    );
    const h = new TlsHelper({
      data,
      command: [process.execPath, program],
      lease: () => Date.now() + 60000,
      log() {},
    });
    onTestFinished(() => h.stop());
    const far = await machine("localhost");
    const open = h.open("localhost", far.port);
    if (mode === "coalesce") {
      const stream = (await open)!;
      onTestFinished(() => void stream.destroy());
      const pieces: Buffer[] = [];
      stream.on("data", (chunk) => pieces.push(chunk)).resume();
      await until(() => Buffer.concat(pieces).length >= 5, "rest after reply");
      expect(Buffer.concat(pieces)).toEqual(Buffer.from([0, 255, 10, 65, 10]));
      return;
    }
    const outcome = open.then(
      (x) => (x === null ? "fallback" : "stream"),
      () => "rejected",
    );
    expect(await Promise.race([outcome, Bun.sleep(2600).then(() => "still waiting")])).toBe("fallback");
  });

  it("a carried stream survives a fresh policy before the old deadline", async () => {
    const far = await machine("localhost");
    const { stream } = await left(far.cert, far.port, `1 ${Bun.version}`, 1700);
    const seen = heard(stream);
    stream.write("early");
    await until(() => seen.text === "early", "the first answer");
    await Bun.sleep(2100);
    expect(seen.closed).toBe(false);
  });

  it("rollback still serves new streams after the retired helper goes idle", async () => {
    const far = await machine("localhost");
    const { next, stream, sockets } = await left(far.cert, far.port, `1 ${Bun.version}`, 60000, true);
    stream.destroy();
    await Bun.sleep(500);
    const after = (await next.open("localhost", far.port))!;
    onTestFinished(() => void after.destroy());
    const seen = heard(after);
    after.write("rollback");
    await until(() => seen.text === "rollback", "reply after rollback");
    expect(sockets()).toHaveLength(1);
  });

  it("stop during the first open leaves no helper", async () => {
    const far = await machine("localhost");
    const { helper } = helperFor(far.cert);
    const pending = helper.open("localhost", far.port);
    helper.stop();
    const result = await pending.catch(() => null);
    result?.destroy();
    await Bun.sleep(300);
    expect(helper.size).toBe(0);
  });

  it("ends a stream that the daemon closed, also when the other machine takes nothing and after an update", async () => {
    const far = await machine("localhost", false);
    const { stream, child, next } = await left(far.cert, far.port, "0 1.0.0");
    // What the link does with a stream of the version before.
    next.goesOn("a".repeat(64), stream);
    stream.on("error", () => {});
    stream.write(Buffer.alloc(16 * 1024 * 1024, 0x61));
    await Bun.sleep(1500);
    // It only waits.
    expect([stream.writableLength > 0, stream.destroyed, child.exitCode]).toEqual([true, false, null]);
    stream.destroy();
    await Bun.sleep(1500);
    expect([child.exitCode, next.size]).toEqual([0, 0]);
  }, 12000);

  it("a concurrent burst gives each caller the right answer", async () => {
    const far = await machine("localhost");
    const { helper } = helperFor(far.cert);
    const answers = await Promise.allSettled(
      Array.from({ length: 160 }, async (_, i) => {
        const socket = await helper.open("localhost", far.port);
        if (!socket) return "fallback";
        const seen = heard(socket);
        socket.on("error", () => {});
        socket.write(String(i));
        await until(() => seen.text === String(i), "reply");
        socket.destroy();
        return "ok";
      }),
    );
    const count: Record<string, number> = {};
    for (const result of answers) {
      const key =
        result.status === "fulfilled" ? result.value : String(result.reason.code || result.reason.message);
      count[key] = (count[key] ?? 0) + 1;
    }
    expect(Object.keys(count).filter((key) => key !== "ok" && key !== "fallback")).toEqual([]);
    expect((count["ok"] ?? 0) + (count["fallback"] ?? 0)).toBe(160);
  }, 15000);

  it("data followed by a local FIN reaches a slow receiver", async () => {
    const far = await machine("localhost", false);
    const { helper } = helperFor(far.cert);
    const stream = (await helper.open("localhost", far.port))!;
    stream.on("error", () => {}).resume();
    const expected = 16 * 1024 * 1024;
    stream.end(Buffer.alloc(expected, 0x62));
    await Bun.sleep(500);
    const [reader] = far.seen.open;
    let got = 0;
    reader!.on("data", (data) => {
      got += data.length;
    });
    await until(() => !far.seen.open.size, "far closes", 4500);
    expect(got).toBe(expected);
  }, 7000);

  it("data followed by a remote FIN reaches a slow reader", async () => {
    const far = await machine("localhost", false);
    const { helper } = helperFor(far.cert);
    const stream = (await helper.open("localhost", far.port))!;
    stream.on("error", () => {});
    await until(() => far.seen.open.size === 1, "far");
    const expected = 16 * 1024 * 1024;
    const [writer] = far.seen.open;
    writer!.end(Buffer.alloc(expected, 0x62));
    await Bun.sleep(500);
    let got = 0;
    stream
      .on("data", (data) => {
        got += data.length;
      })
      .resume();
    await until(() => stream.destroyed, "near closes", 4500);
    expect(got).toBe(expected);
  }, 7000);

  it("an unrelated policy transition does not end a healthy TLS stream", async () => {
    const far = await machine("localhost");
    const transition = Date.now() + 1800;
    const { helper } = helperFor(far.cert, () => (Date.now() < transition ? transition : transition + 60000));
    const stream = (await helper.open("localhost", far.port))!;
    const seen = heard(stream);
    stream.write("first");
    await until(() => seen.text === "first", "early answer");
    await Bun.sleep(2300);
    expect(seen.closed).toBe(false);
  });

  it("one late open leaves an existing TLS stream alone", async () => {
    const far = await machine("localhost");
    const { next, stream, child } = await left(far.cert, far.port, `1 ${Bun.version}`);
    const seen = heard(stream);
    stream.write("before");
    await until(() => seen.text === "before", "the stream from before");
    process.kill(child.pid, "SIGSTOP");
    try {
      expect(await next.open("localhost", far.port)).toBeNull();
    } finally {
      process.kill(child.pid, "SIGCONT");
    }
    await Bun.sleep(400);
    expect(seen.closed).toBe(false);
  }, 6000);

  it("early bytes after the stream id reach the TLS peer once", async () => {
    const far = await machine("localhost");
    const early = "early\nbytes\n";
    const { stream } = await left(far.cert, far.port, `1 ${Bun.version}`, 60000, false, early);
    stream.write("end");
    await until(() => far.seen.text.endsWith("end"), "bytes after stream id");
    expect(far.seen.text).toBe(early + "end");
  });

  it("a stop while ready is in the pipe leaves no helper after parent exit", async () => {
    const data = tempFolder();
    const far = await machine("localhost");
    const parent = join(data, "parent.ts");
    const child = join(data, "child.ts");
    const pidFile = join(data, "worker.pid");
    const source = JSON.stringify(join(import.meta.dirname, "tls-helper.ts"));
    writeFileSync(
      child,
      `
      import { runTlsHelper } from ${source};
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
      await runTlsHelper();
    `,
    );
    writeFileSync(
      parent,
      `
      import { TlsHelper } from ${source};
      const helper = new TlsHelper({
        data: ${JSON.stringify(data)}, command: [process.execPath, ${JSON.stringify(child)}],
        lease: () => Date.now() + 60000, log() {}
      });
      void helper.open("localhost", ${far.port}).catch(() => {});
      await Bun.sleep(5); // flush the child's stdin
      Bun.sleepSync(700); // ready arrives before the parent handles it
      helper.stop();
      process.exit(0);
    `,
    );
    const proc = Bun.spawn([process.execPath, parent], { stdout: "ignore", stderr: "ignore" });
    expect(await proc.exited).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await Bun.sleep(500);
    const leftBehind = alive() && readdirSync(data).some((file) => file.startsWith("h."));
    try {
      await until(() => !alive(), "unattached helper exits on its own", 12000);
    } finally {
      if (alive()) process.kill(pid, "SIGKILL");
    }
    expect(leftBehind).toBe(false);
  }, 16000);
  it("the upgrade caller gets an HTTP error for a mismatched certificate", async () => {
    const { linkListener, ReachTable } = await import("./link.ts");
    const far = await machine("other.example.com");
    const { helper, logs } = helperFor(far.cert);
    const { listener, stop } = linkListener(
      () => ({ cardId: null, target: new URL(`https://localhost:${far.port}/live`) }),
      {
        reach: new ReachTable(() => true),
        token: () => ({ clientId: "test", clientSecret: "test" }),
        log: (text) => logs.push(text),
        helper,
      },
    );
    onTestFinished(stop);
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const client = connect((listener.address() as AddressInfo).port, "127.0.0.1");
    onTestFinished(() => void client.destroy());
    client.on("error", () => {});
    const answer = heard(client);
    client.write(
      "GET /live HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    );
    await until(() => answer.closed, "the upgrade response", 4000);
    expect(far.seen.text).toBe("");
    expect(logs.join(" ")).toMatch(/altname|ERR_TLS|identity/i);
    expect(answer.text).toMatch(/^HTTP\/1\.1 5\d\d /);
  });

  it("leaves the rest to a slow reader when the other machine is gone", async () => {
    const far = await machine("localhost", false);
    // Between them, because a TLS server of this runtime keeps its connection until its own data is out.
    const wires: Socket[] = [];
    const between = createListener((near) => {
      const on = connect(far.port, "127.0.0.1");
      wires.push(near, on);
      for (const wire of [near, on]) wire.on("error", () => {});
      near.pipe(on).pipe(near);
    });
    between.listen(0, "127.0.0.1");
    await once(between, "listening");
    onTestFinished(() => void between.close());
    const { port } = between.address() as AddressInfo;
    const { stream, child, next } = await left(far.cert, port, "0 1.0.0");
    stream.on("error", () => {}).pause();
    onTestFinished(() => void stream.destroy());
    await until(() => far.seen.open.size === 1, "remote writer");
    const [writer] = far.seen.open;
    writer!.write(Buffer.alloc(16 * 1024 * 1024, 0x63));
    await Bun.sleep(1200);
    for (const wire of wires) wire.resetAndDestroy();
    await Bun.sleep(1500);
    // The daemon has the rest for its visitor, who may still read it.
    expect([stream.destroyed, child.exitCode]).toEqual([false, null]);
    let got = 0;
    stream.on("data", (data: Buffer) => (got += data.length)).resume();
    await until(() => stream.destroyed, "the end of the rest", 3000);
    expect(got).toBeGreaterThan(64 * 1024);
    await until(() => next.size === 0, "the end of the helper", 2000);
  }, 9000);

  it("a failed start after ready does not leave an unattached child", async () => {
    const data = tempFolder();
    const file = join(data, "failed.ts");
    const pidFile = join(data, "child.pid");
    writeFileSync(
      file,
      `
      import { writeFileSync } from "node:fs";
      const { path } = JSON.parse(await Bun.stdin.text());
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      writeFileSync(path, "");
      console.log("ready");
      setTimeout(() => process.exit(0), 10000);
    `,
    );
    const h = new TlsHelper({
      data,
      command: [process.execPath, file],
      lease: () => Date.now() + 60000,
      log() {},
    });
    onTestFinished(() => h.stop());
    const far = await machine("localhost");
    expect(await h.open("localhost", far.port)).toBeNull();
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await Bun.sleep(1200);
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(pid, "SIGKILL");
    }
  });

  it("a remote close while the daemon has queued data promptly releases the stream", async () => {
    const far = await machine("localhost", false);
    const { stream, child, next } = await left(far.cert, far.port, "0 1.0.0");
    stream.on("error", () => {});
    const seen = heard(stream);
    onTestFinished(() => void stream.destroy());
    stream.write(Buffer.alloc(16 * 1024 * 1024, 0x64));
    await Bun.sleep(400);
    const pending = stream.writableLength;
    for (const socket of far.seen.open) socket.destroy();
    await Bun.sleep(1300);
    expect({ pending: pending > 0, closed: seen.closed, exited: child.exitCode, helpers: next.size }).toEqual(
      {
        pending: true,
        closed: true,
        exited: 0,
        helpers: 0,
      },
    );
  }, 7000);
  it("startup and address confirmation share one fallback deadline", async () => {
    const data = tempFolder();
    const program = join(data, "slow-start.ts");
    writeFileSync(
      program,
      `
      import { createServer } from "node:net";
      const { path } = JSON.parse(await Bun.stdin.text());
      await Bun.sleep(1400);
      createServer(socket => {
        socket.resume();
        socket.once("close", () => process.exit(0));
      }).listen(path, () => console.log("ready"));
      setTimeout(() => process.exit(0), 4000);
    `,
    );
    const h = new TlsHelper({
      data,
      command: [process.execPath, program],
      lease: () => Date.now() + 60000,
      log() {},
    });
    onTestFinished(() => h.stop());
    const far = await machine("localhost");
    const start = performance.now();
    expect(await h.open("localhost", far.port)).toBeNull();
    expect(performance.now() - start).toBeLessThan(2600);
  }, 6000);

  it("an accepted connection with a silent TLS peer has a bounded wait", async () => {
    const { createServer } = await import("node:net");
    const peers = new Set<Socket>();
    const server = createServer((socket) => {
      peers.add(socket);
      socket.on("error", () => socket.destroy()).resume();
      socket.once("close", () => peers.delete(socket));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => {
      for (const socket of peers) socket.destroy();
      server.close();
    });
    const far = await machine("localhost");
    const { helper } = helperFor(far.cert);
    const pending = helper.open("localhost", (server.address() as AddressInfo).port).then(
      (socket) => (socket === null ? "fallback" : "ok"),
      () => "error",
    );
    await until(() => peers.size === 1, "the TLS hello");
    expect(await Promise.race([pending, Bun.sleep(2700).then(() => "waiting")])).toBe("fallback");
  }, 6500);
  it.each(["kill", "hang"])(
    "established streams end after parent %s",
    async (action) => {
      const far = await machine("localhost");
      const data = tempFolder();
      const parent = join(data, "parent.ts");
      const child = join(data, "child.ts");
      const pidFile = join(data, "worker.pid");
      const source = JSON.stringify(join(import.meta.dirname, "tls-helper.ts"));
      writeFileSync(
        child,
        `
      import { runTlsHelper } from ${source};
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
      await runTlsHelper();
    `,
      );
      writeFileSync(
        parent,
        `
      import { TlsHelper } from ${source};
      const helper = new TlsHelper({
        data: ${JSON.stringify(data)}, command: [process.execPath, ${JSON.stringify(child)}],
        lease: () => Date.now() + 1900, log() {}
      });
      const stream = await helper.open("localhost", ${far.port});
      stream.on("error", () => {}).resume();
      stream.write("alive");
      setInterval(() => {}, 500);
    `,
      );
      const proc = Bun.spawn([process.execPath, parent], {
        stdout: "ignore",
        stderr: "ignore",
        env: { ...process.env, NODE_EXTRA_CA_CERTS: far.cert },
      });
      try {
        await until(() => far.seen.text === "alive", "connected", 4000);
        if (action === "kill") proc.kill("SIGKILL");
        else process.kill(proc.pid, "SIGSTOP");
        await until(() => far.seen.open.size === 0, "remote end", action === "kill" ? 1100 : 2800);
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        await proc.exited;
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8"));
          const exited = () => {
            try {
              process.kill(pid, 0);
              return false;
            } catch {
              return true;
            }
          };
          try {
            await until(exited, "helper exit", 1500);
          } finally {
            if (!exited()) process.kill(pid, "SIGKILL");
          }
        }
      }
    },
    10000,
  );
});
