// What both test files of the TLS helper need: another machine, a helper, and one from the version before.
import { dlopen } from "bun:ffi";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, connect } from "node:net";
import { join } from "node:path";
import { createServer } from "node:tls";
import { onTestFinished } from "vitest";
import { adopt } from "../kept.ts";
import { selfCommand } from "./self.ts";
import { tempFolder } from "./testkit.ts";
import { TlsHelper } from "./tls-helper.ts";

/** A server that sends each byte back, with a certificate for `name`, which the helper trusts. */
export async function machine(name: string, answers = true) {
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

export function helperFor(cert: string, lease = () => Date.now() + 60_000) {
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

export const heard = (socket: Socket) => {
  const seen = { text: "", closed: false };
  socket.on("data", (data) => (seen.text += String(data)));
  socket.on("close", () => (seen.closed = true));
  socket.resume();
  return seen;
};

/** What an update leaves: a helper of the version before, and the daemon's connection to it. */
export async function prior(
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

export async function left(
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
