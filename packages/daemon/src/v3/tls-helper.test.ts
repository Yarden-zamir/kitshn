// The helper that holds the TLS of the streams to other machines, as a process of its own. update-traffic.test.ts runs
// it over real updates.
import { dlopen } from "bun:ffi";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, connect, createServer as createListener } from "node:net";
import { join } from "node:path";
import { createServer } from "node:tls";
import { describe, expect, it, onTestFinished } from "vitest";
import { adopt } from "../kept.ts";
import { selfCommand } from "./self.ts";
import { tempFolder, until } from "./testkit.ts";
import { TlsHelper } from "./tls-helper.ts";

/** A server that sends each byte back, with a certificate for `name`, which the helper trusts. */
async function machine(name: string, answers = true) {
  const folder = tempFolder();
  const [key, cert] = [join(folder, "key"), join(folder, "cert")];
  const names = ["-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`];
  const args = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert];
  execFileSync("openssl", [...args, ...names], { stdio: "pipe" });
  const open = new Set<Socket>();
  const seen = { text: "", open };
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket)).on("error", () => socket.destroy());
    if (answers) socket.on("data", (data) => ((seen.text += String(data)), socket.write(data)));
  });
  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  return { seen, cert, port: (server.address() as AddressInfo).port };
}

function helperFor(cert: string, lease = () => Date.now() + 60_000) {
  const data = tempFolder();
  const before = process.env["NODE_EXTRA_CA_CERTS"];
  process.env["NODE_EXTRA_CA_CERTS"] = cert;
  onTestFinished(() => {
    if (before === undefined) delete process.env["NODE_EXTRA_CA_CERTS"];
    else process.env["NODE_EXTRA_CA_CERTS"] = before;
  });
  const logs: string[] = [];
  const helper = new TlsHelper({ data, command: selfCommand(), lease, log: (text) => logs.push(text) });
  onTestFinished(() => helper.stop());
  const path = () =>
    join(
      data,
      readdirSync(data).find((name) => name.startsWith("h."))!,
    );
  return { helper, logs, data, path };
}

const heard = (socket: Socket) => {
  const seen = { text: "", closed: false };
  socket.on("data", (data) => (seen.text += String(data)));
  socket.on("close", () => (seen.closed = true));
  socket.resume();
  return seen;
};

describe.skipIf(process.platform === "win32")("the TLS helper", () => {
  it("carries each stream to its host, and one process has them all", async () => {
    const far = await machine("localhost");
    const { helper, path } = helperFor(far.cert);
    const [one, two] = [await helper.open("localhost", far.port), await helper.open("localhost", far.port)];
    const [first, second] = [heard(one!), heard(two!)];
    one!.write("one");
    two!.write("two");
    await until(() => first.text === "one" && second.text === "two", "both answers");
    expect(helper.size).toBe(1);
    expect(statSync(path()).mode & 0o777).toBe(0o600);
    // Either side ends its stream, and only that one.
    one!.destroy();
    await until(() => far.seen.open.size === 1, "the end of the first stream");
    for (const socket of far.seen.open) socket.destroy();
    await until(() => second.closed, "the end of the second stream");
  });

  it("takes no certificate of another host, and sends it nothing", async () => {
    const far = await machine("other.example.com");
    const { helper } = helperFor(far.cert);
    await expect(helper.open("localhost", far.port)).rejects.toThrow(/altname|ERR_TLS|identity/i);
    expect(far.seen.text).toBe("");
    // Where nobody listens, the log needs the reason too.
    await expect(helper.open("localhost", 9)).rejects.toThrow("ECONNREFUSED");
  });

  it("serves nobody but the daemon, and only the address that the daemon named, once", async () => {
    const far = await machine("localhost");
    const { helper, path } = helperFor(far.cert);
    const stream = await helper.open("localhost", far.port);
    for (const line of [
      "0".repeat(64),
      JSON.stringify({ id: "x", host: "localhost", port: far.port }),
      JSON.stringify({ last: true }),
    ]) {
      const stranger = connect(path());
      const seen = heard(stranger);
      stranger.on("error", () => {});
      stranger.write(`${line}\nhello`);
      await until(() => seen.closed, `the refusal of ${line}`);
      expect(seen.text).toBe("");
    }
    expect([far.seen.text, far.seen.open.size, stream!.destroyed]).toEqual(["", 1, false]);
  });

  it("ends every stream, and itself, with the daemon", async () => {
    const far = await machine("localhost");
    const { helper, path } = helperFor(far.cert);
    await helper.open("localhost", far.port);
    const file = path();
    helper.stop();
    await until(() => far.seen.open.size === 0, "the end of the stream");
    await until(() => !existsSync(file), "the end of the helper");
  });

  it("ends every stream with the lease, when the daemon says nothing any more", async () => {
    const far = await machine("localhost");
    const end = Date.now() + 1500;
    const { helper } = helperFor(far.cert, () => end);
    await helper.open("localhost", far.port);
    await Bun.sleep(300);
    expect(far.seen.open.size).toBe(1);
    await until(() => far.seen.open.size === 0, "the end of the lease", 4000);
    expect(Date.now()).toBeGreaterThanOrEqual(end);
  });

  /** What an update leaves: a helper of the version before, and the daemon's connection to it. */
  async function prior(
    data: string,
    name: string,
    cert: string,
    port: number,
    version: string,
    initialMs: number,
    retired: boolean,
    early = "",
  ) {
    const path = join(data, name);
    const secret = "s".repeat(64);
    const child = Bun.spawn([...selfCommand(), "tls-helper"], {
      stdin: new Blob([JSON.stringify({ path, secret })]),
      stdout: "pipe",
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
    });
    onTestFinished(() => child.kill());
    await child.stdout.getReader().read();
    const daemon = connect(path);
    await once(daemon, "connect");
    const id = "a".repeat(64);
    const until = Date.now() + initialMs;
    daemon.write(
      `${secret}\n${JSON.stringify({ until })}\n${JSON.stringify({ id, host: "localhost", port })}\n`,
    );
    await once(daemon, "data");
    const stream = connect(path);
    stream.write(`${id}\n${early}`);
    await once(stream, "data");
    if (retired) daemon.write(JSON.stringify({ last: true }) + "\n");
    const { dup } = dlopen(process.platform === "darwin" ? "libSystem.dylib" : "libc.so.6", {
      dup: { args: ["i32"], returns: "i32" },
    }).symbols;
    const fd = dup((daemon as unknown as { _handle: { fd: number } })._handle.fd);
    daemon.destroy();
    onTestFinished(() => void stream.destroy());
    return { entry: ["tls-helper", { path, version }, fd], fd, stream, child, until };
  }

  async function left(
    cert: string,
    port: number,
    version: string,
    initialMs = 60_000,
    retired = false,
    early = "",
  ) {
    const { helper, data } = helperFor(cert);
    const { entry, fd, stream, child, until } = await prior(
      data,
      "h.before",
      cert,
      port,
      version,
      initialMs,
      retired,
      early,
    );
    const file = join(data, "kept");
    const own = [entry];
    writeFileSync(file, JSON.stringify({ files: [fd], listeners: [], resting: [], children: [], own }));
    adopt({ KITSHN_KEPT: String(openSync(file, "r")) });
    helper.stop();
    const next = new TlsHelper({
      data,
      command: selfCommand(),
      lease: () => (initialMs === 60_000 ? until : Date.now() + 60_000),
      log: () => {},
    });
    onTestFinished(() => next.stop());
    return { next, stream, child, sockets: () => readdirSync(data).filter((name) => name.startsWith("h.")) };
  }

  it("stays over an update, for old and new streams", async () => {
    const far = await machine("localhost");
    const { next, stream, child, sockets } = await left(far.cert, far.port, `1 ${Bun.version}`);
    const [before, after] = [heard(stream), heard((await next.open("localhost", far.port))!)];
    stream.write("still here");
    await until(() => before.text === "still here", "the stream from before");
    expect([next.size, sockets(), after.closed]).toEqual([1, ["h.before"], false]);
    stream.destroy();
    await Bun.sleep(500);
    expect([child.exitCode, after.closed]).toEqual([null, false]);
  });

  it("gives way to one of another version, and ends with its last stream", async () => {
    const far = await machine("localhost");
    const { next, stream, child } = await left(far.cert, far.port, "0 1.0.0");
    const [before, after] = [heard(stream), heard((await next.open("localhost", far.port))!)];
    stream.write("still here");
    await until(() => before.text === "still here", "the stream from before");
    expect(next.size).toBe(2);
    stream.destroy();
    expect(await child.exited).toBe(0);
    await until(() => next.size === 1, "the end of the old helper");
    expect(after.closed).toBe(false);
  });

  it("loses no byte when the next update begins before the policy came", async () => {
    const far = await machine("localhost", false);
    const data = tempFolder();
    const file = join(data, "daemon.ts");
    const from = (name: string) => JSON.stringify(join(import.meta.dirname, name));
    writeFileSync(
      file,
      `import { createServer } from "node:net";
      import { adopt, goes, leave, listen, replace, stream } from ${from("../kept.ts")};
      import { TlsHelper } from ${from("tls-helper.ts")};
      const bun = process.execPath;
      // This file stands for the program that knows KITSHN_PARCEL.
      process.execPath = import.meta.path;
      const [version, target, port, data] = process.argv.slice(2);
      adopt();
      const lease = () => Date.now() + 60_000;
      const helper = new TlsHelper({ data, command: [bun, ${from("main.ts")}], lease, log: console.log });
      const server = createServer();
      const next = (port) => replace(bun, [import.meta.path, String(Number(version) + 1), target, String(port), data]);
      const resume = async (info, near, far) => {
        if (version === "2") {
          await leave();
          console.log("taken", goes(near) && goes(far));
          await Bun.sleep(40);
        }
        stream(server, info, near, far);
        if (version === "3") return console.log("last", helper.size);
        if (version === "1") await leave();
        await Bun.sleep(version === "2" ? 350 : 0);
        next(version === "1" ? info.port : port);
      };
      server.on("connection", async (near) => {
        near.pause();
        const { port } = server.address();
        void resume({ port }, near, await helper.open("localhost", Number(target)));
      });
      await listen(server, { host: "127.0.0.1", port: Number(port) }, { resume });
      if (version === "1") console.log("port", server.address().port);`,
    );
    const child = Bun.spawn([process.execPath, file, "1", String(far.port), "0", data], {
      stdout: "pipe",
      env: { ...process.env, NODE_EXTRA_CA_CERTS: far.cert },
    });
    onTestFinished(() => child.kill("SIGKILL"));
    let said = "";
    void (async () => {
      for await (const text of child.stdout.pipeThrough(new TextDecoderStream())) said += text;
    })();
    await until(() => said.includes("port "), "the daemon", 8000);
    const writer = connect(Number(/port (\d+)/.exec(said)![1]), "127.0.0.1");
    onTestFinished(() => void writer.destroy());
    await until(() => said.includes("taken true"), `the update: ${said}`, 8000);
    const size = 16 * 1024 * 1024;
    const [remote] = far.seen.open;
    const content = (start: number) => {
      const bytes = Buffer.alloc(size);
      for (let i = 0; i < size; i++) bytes[i] = (start + i * 37 + (i >> 12)) & 255;
      return bytes;
    };
    const fromNear = content(39);
    const fromFar = content(175);
    remote!.write(fromFar);
    writer.write(fromNear);
    await until(() => said.includes("last"), `the last version: ${said}`, 8000);
    writer.write("!");
    remote!.write("?");
    const receive = async (socket: Socket, expected: Buffer, end: string) => {
      const chunks: Buffer[] = [];
      let n = 0;
      socket
        .on("data", (chunk) => {
          chunks.push(chunk);
          n += chunk.length;
        })
        .resume();
      await until(() => n >= expected.length + 1, "all data", 8000);
      await Bun.sleep(100);
      expect(Buffer.concat(chunks).equals(Buffer.concat([expected, Buffer.from(end)]))).toBe(true);
    };
    await Promise.all([receive(remote!, fromNear, "!"), receive(writer, fromFar, "?")]);
    expect(/last (\d)/.exec(said)![1]).toBe("1");
  }, 40_000);

  it("is a new one after it crashed, and no stream needs it", async () => {
    const far = await machine("localhost");
    const { helper, data, logs } = helperFor(far.cert);
    const seen = heard((await helper.open("localhost", far.port))!);
    const processes = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
    for (const line of processes.split("\n")) {
      const [pid, parent, name = ""] = line.trim().split(/\s+/);
      if (Number(parent) === process.pid && !name.endsWith("ps")) process.kill(Number(pid), "SIGKILL");
    }
    await until(() => seen.closed && helper.size === 0, "the end of the stream");
    expect(await helper.open("localhost", far.port)).not.toBeNull();
    const none = new TlsHelper({
      data,
      command: ["/usr/bin/false"],
      lease: () => 0,
      log: (text) => logs.push(text),
    });
    onTestFinished(() => none.stop());
    expect(await none.open("localhost", far.port)).toBeNull();
    expect(logs.at(-1)).toContain("no TLS helper");
  });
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

  it("a stalled receiver cannot keep a retired helper alive after local close", async () => {
    const far = await machine("localhost", false);
    const { stream, child, next } = await left(far.cert, far.port, "0 1.0.0", 6500);
    stream.on("error", () => {});
    stream.write(Buffer.alloc(16 * 1024 * 1024, 0x61));
    await Bun.sleep(400);
    const pending = stream.writableLength;
    stream.destroy();
    await Bun.sleep(2500);
    expect({ pending: pending > 0, exited: child.exitCode, helpers: next.size }).toEqual({
      pending: true,
      exited: 0,
      helpers: 0,
    });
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

  it("a stalled local reader cannot retain a retired helper after the other machine is gone", async () => {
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
    // It only waits, so the helper leaves it alone.
    expect([writer!.writableLength > 0, stream.destroyed, child.exitCode]).toEqual([true, false, null]);
    for (const wire of wires) wire.resetAndDestroy();
    await Bun.sleep(1500);
    expect([child.exitCode, next.size]).toEqual([0, 0]);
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
