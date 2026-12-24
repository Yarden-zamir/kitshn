// The TLS helper (tls-helper.ts) when one side reads slowly, stops sending or gives up: the other one still gets all.
import { dlopen } from "bun:ffi";
import { once } from "node:events";
import { openSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, createServer as createListener } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { adopt } from "../kept.ts";
import { selfCommand } from "./self.ts";
import { until } from "./testkit.ts";
import { TlsHelper } from "./tls-helper.ts";
import { heard, helperFor, left, machine, prior } from "./tls-helper.fixture.ts";

describe.skipIf(process.platform === "win32")("the ends of a stream of the TLS helper", () => {
  it.each(["near", "far"])(
    "%s waits three seconds, then receives every byte",
    async (side) => {
      const far = await machine("localhost", false);
      const { helper } = helperFor(far.cert);
      const near = (await helper.open("localhost", far.port))!;
      onTestFinished(() => void near.destroy());
      await until(() => far.seen.open.size === 1, "TLS connection");
      const remote = [...far.seen.open][0]!;
      const [reader, writer] = side === "near" ? [near, remote] : [remote, near];
      near.on("error", () => {});
      reader.pause();
      const expected = 16 * 1024 * 1024;
      writer.write(Buffer.alloc(expected, 0x65));
      await Bun.sleep(3000);
      expect(writer.writableLength).toBeGreaterThan(0);
      let got = 0;
      reader
        .on("data", (chunk) => {
          got += chunk.length;
        })
        .resume();
      await until(() => got === expected || reader.destroyed, "drain", 3500);
      expect(got).toBe(expected);
      expect(near.destroyed || remote.destroyed).toBe(false);
    },
    9000,
  );

  it("a silent TLS attempt releases the remote socket after fallback", async () => {
    const peers = new Set<Socket>();
    const server = createListener((socket) => {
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
    const pending = helper.open("localhost", (server.address() as AddressInfo).port);
    await until(() => peers.size === 1, "connection");
    expect(await pending).toBeNull();
    await Bun.sleep(2100);
    expect(peers.size).toBe(0);
  }, 6500);

  it.each(["near", "far"])(
    "%s half-closes its send side with a reply waiting to drain",
    async (side) => {
      const far = await machine("localhost", false);
      const { stream: near } = await left(far.cert, far.port, "0 1.0.0");
      await until(() => far.seen.open.size === 1, "TLS connection");
      const remote = [...far.seen.open][0]!;
      const [reader, writer] = side === "near" ? [near, remote] : [remote, near];
      near.on("error", () => {});
      reader.pause();
      const expected = 512 * 1024;
      writer.write(Buffer.alloc(expected, 0x65));
      await Bun.sleep(350);
      const { shutdown } = dlopen(process.platform === "darwin" ? "libSystem.dylib" : "libc.so.6", {
        shutdown: { args: ["i32", "i32"], returns: "i32" },
      }).symbols;
      const fd = (reader as unknown as { _handle: { fd: number } })._handle.fd;
      expect(shutdown(fd, 1)).toBe(0);
      await Bun.sleep(2500);
      let got = 0;
      reader
        .on("data", (chunk) => {
          got += chunk.length;
        })
        .resume();
      await Bun.sleep(700);
      expect(got).toBe(expected);
    },
    8500,
  );

  it.each(["near", "far"])(
    "%s sends a final payload and FIN to a slow reader",
    async (side) => {
      const far = await machine("localhost", false);
      const { stream: near } = await left(far.cert, far.port, "0 1.0.0");
      await until(() => far.seen.open.size === 1, "TLS connection");
      const remote = [...far.seen.open][0]!;
      const [writer, reader] = side === "near" ? [near, remote] : [remote, near];
      near.on("error", () => {});
      reader.pause();
      const expected = 512 * 1024;
      writer.end(Buffer.alloc(expected, 0x66));
      await Bun.sleep(2600);
      let got = 0;
      reader
        .on("data", (chunk) => {
          got += chunk.length;
        })
        .resume();
      await Bun.sleep(700);
      expect(got).toBe(expected);
    },
    8500,
  );
  it("policy arrives after adoption and outlives the old deadline plus grace", async () => {
    const far = await machine("localhost");
    const { helper, data } = helperFor(far.cert);
    const { entry, fd, stream } = await prior(
      data,
      "h.before",
      far.cert,
      far.port,
      `1 ${Bun.version}`,
      1500,
      false,
    );
    const file = join(data, "kept");
    writeFileSync(
      file,
      JSON.stringify({ files: [fd], listeners: [], resting: [], children: [], own: [entry] }),
    );
    adopt({ KITSHN_KEPT: String(openSync(file, "r")) });
    helper.stop();
    let lease = 0;
    const next = new TlsHelper({ data, command: selfCommand(), lease: () => lease, log() {} });
    onTestFinished(() => next.stop());
    const seen = heard(stream);
    await Bun.sleep(500);
    lease = Date.now() + 10000;
    next.renew();
    await Bun.sleep(2400);
    expect(seen.closed).toBe(false);
    stream.write("after");
    await until(() => seen.text === "after", "echo after the previous lease and grace");
  }, 7500);
});
