// The helper that holds the TLS of the streams to other machines, as a process of its own. update-traffic.test.ts runs
// it over real updates.
import { dlopen } from "bun:ffi";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, connect } from "node:net";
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
  async function left(cert: string, port: number, version: string) {
    const { helper, data } = helperFor(cert);
    const path = join(data, "h.before");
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
    const until = Date.now() + 60_000;
    daemon.write(
      `${secret}\n${JSON.stringify({ until })}\n${JSON.stringify({ id, host: "localhost", port })}\n`,
    );
    await once(daemon, "data");
    const stream = connect(path);
    stream.write(`${id}\n`);
    await once(stream, "data");
    const { dup } = dlopen(process.platform === "darwin" ? "libSystem.dylib" : "libc.so.6", {
      dup: { args: ["i32"], returns: "i32" },
    }).symbols;
    const fd = dup((daemon as unknown as { _handle: { fd: number } })._handle.fd);
    daemon.destroy();
    const file = join(data, "kept");
    const own = [["tls-helper", { path, version }, fd]];
    writeFileSync(file, JSON.stringify({ files: [fd], listeners: [], resting: [], children: [], own }));
    adopt({ KITSHN_KEPT: String(openSync(file, "r")) });
    helper.stop();
    const next = new TlsHelper({ data, command: selfCommand(), lease: () => until, log: () => {} });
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
    writer.write(Buffer.alloc(size, 0x61));
    await until(() => said.includes("last"), `the last version: ${said}`, 8000);
    writer.write("!");
    let got = 0;
    let end = false;
    const [reader] = far.seen.open;
    reader!.on("data", (chunk: Buffer) => {
      got += chunk.length;
      end = chunk.at(-1) === 0x21;
    });
    await until(() => end, "the last byte", 8000);
    // And the same helper had it over both updates.
    expect([got, /last (\d)/.exec(said)![1]]).toEqual([size + 1, "1"]);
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
});
