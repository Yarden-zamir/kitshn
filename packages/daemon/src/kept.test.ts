import { dlopen } from "bun:ffi";
import { once } from "node:events";
import { existsSync, mkdirSync, openSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Requests, adopt, holds, isLeaving, leave, listen, replace, rest } from "./kept.ts";
import { tempFolder, until } from "./v3/testkit.ts";

// restart.test.ts runs whole updates with the sockets, in compiled programs.

const answer = (path: string) =>
  new Promise<string>((resolve) => {
    const client = connect(path);
    client.on("data", (data) => resolve(String(data)));
    client.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "failed"));
  });

describe.skipIf(process.platform === "win32")("listen", () => {
  it("takes over the file of a program that crashed, and leaves none after a stop", async () => {
    const folder = tempFolder();
    const path = join(folder, "app.sock");
    const crashed = Bun.spawn(
      [
        process.execPath,
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`,
      ],
      { stdout: "pipe" },
    );
    await crashed.stdout.getReader().read();
    crashed.kill("SIGKILL");
    await crashed.exited;
    expect(await answer(path)).toBe("ECONNREFUSED");
    const server = createServer((socket) => socket.end("here"));
    await listen(server, { path });
    expect(statSync(path).isSocket()).toBe(true);
    expect(await answer(path)).toBe("here");
    await new Promise((resolve) => server.close(resolve));
    expect(existsSync(path)).toBe(false);
  });

  it("outlives a caller that it cannot take", async () => {
    const server = createServer((socket) => socket.end("here"));
    const path = join(tempFolder(), "app.sock");
    await listen(server, { path });
    onTestFinished(() => void server.close());
    for (let at = 0; at < 2; at++) server.emit("error", new Error("EMFILE"));
    expect(await answer(path)).toBe("here");
  });

  it("says why a port does not open", async () => {
    const first = createServer();
    await listen(first, { host: "127.0.0.1", port: 0 });
    onTestFinished(() => void first.close());
    const { port } = first.address() as { port: number };
    await expect(listen(createServer(), { host: "127.0.0.1", port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  });
});

describe.skipIf(process.platform === "win32")("a start that goes wrong", () => {
  const { dup } = dlopen(process.platform === "darwin" ? "libSystem.dylib" : "libc.so.6", {
    dup: { args: ["i32"], returns: "i32" },
  }).symbols;
  const fdOf = (of: object) => dup((of as { _handle: { fd: number } })._handle.fd);
  /** What the version before left, read as after an update. */
  function left(parcel: { files: number[]; listeners?: unknown[]; resting?: unknown[] }) {
    const file = join(tempFolder(), "kept");
    writeFileSync(file, JSON.stringify({ listeners: [], resting: [], children: [], ...parcel }));
    adopt({ KITSHN_KEPT: String(openSync(file, "r")) });
  }
  /** An open file that is no socket. */
  const noSocket = () => {
    const file = join(tempFolder(), "file");
    writeFileSync(file, "");
    return openSync(file, "r");
  };
  const here = () => createServer((socket) => void socket.on("error", () => {}).end("here"));

  it("rejects when the socket cannot get its name, and leaves nothing behind", async () => {
    const folder = tempFolder();
    const path = join(folder, "app.sock");
    mkdirSync(path);
    const server = here();
    await expect(listen(server, { path })).rejects.toMatchObject({ code: "EISDIR" });
    expect([server.listening, readdirSync(folder)]).toEqual([false, ["app.sock"]]);
  });

  it("touches no file of somebody else in the folder", async () => {
    const folder = tempFolder();
    const path = join(folder, "app.sock");
    writeFileSync(join(folder, ".k0"), "not mine");
    const server = here();
    await listen(server, { path });
    expect(readdirSync(folder).sort()).toEqual([".k0", "app.sock"]);
    await new Promise((resolve) => server.close(resolve));
    expect(readdirSync(folder)).toEqual([".k0"]);
  });

  it("opens a new socket when the one from before does not work, as privately as the caller wants", async () => {
    const path = join(tempFolder(), "app.sock");
    writeFileSync(path, "");
    const fd = noSocket();
    left({ files: [fd], listeners: [[`unix:${path}`, fd]] });
    const server = here();
    const before = process.umask(0o077);
    const listening = listen(server, { path });
    process.umask(before);
    await listening;
    onTestFinished(() => void server.close());
    expect([await answer(path), statSync(path).mode & 0o777, process.umask()]).toEqual([
      "here",
      0o700,
      before,
    ]);
  });

  it("opens a new socket when the file of the one from before is gone", async () => {
    const path = join(tempFolder(), "app.sock");
    const old = here();
    await listen(old, { path });
    const fd = fdOf(old);
    old.close();
    left({ files: [fd], listeners: [[`unix:${path}`, fd]] });
    const server = here();
    await listen(server, { path });
    onTestFinished(() => void server.close());
    expect(await answer(path)).toBe("here");
  });

  it("loses only the resting connection that does not work", async () => {
    const free = here();
    await listen(free, { host: "127.0.0.1", port: 0 });
    const { port } = free.address() as { port: number };
    await new Promise((resolve) => free.close(resolve));
    const accept = createServer({ pauseOnConnect: true });
    await listen(accept, { host: "127.0.0.1", port: 0 });
    onTestFinished(() => void accept.close());
    const caller = async () => {
      const client = connect((accept.address() as { port: number }).port, "127.0.0.1");
      const [inner] = (await once(accept, "connection")) as [Socket];
      const fd = fdOf(inner);
      inner.destroy();
      const seen = { text: "", closed: false };
      client.on("data", (data) => (seen.text += String(data))).on("close", () => (seen.closed = true));
      client.on("error", () => {});
      return { fd, seen };
    };
    const [refused, good] = [await caller(), await caller()];
    const files = [noSocket(), -1, refused.fd, good.fd];
    left({ files, resting: files.map((fd) => [`tcp:127.0.0.1:${port}`, fd, ""]) });
    let first = true;
    const server = createServer((socket) => {
      socket.on("error", () => {});
      if (socket.remotePort !== undefined && first) {
        first = false;
        throw new Error("this one is broken");
      }
      socket.end("here");
    });
    await listen(server, { host: "127.0.0.1", port });
    onTestFinished(() => void server.close());
    await until(() => refused.seen.closed && good.seen.closed, "both ends");
    expect([refused.seen.text, good.seen.text]).toEqual(["", "here"]);
    const next = connect(port, "127.0.0.1");
    const [data] = await once(next, "data");
    expect(String(data)).toBe("here");
  });
});

it("waits for a long request, and neither for a short one nor for a connection that rests", async () => {
  let finish = () => {};
  const server = createHttp((_, response) => (finish = () => void response.end("done")));
  const requests = new Requests(server);
  const listener = createServer((socket) => void server.emit("connection", socket));
  await listen(listener, { host: "127.0.0.1", port: 0 }, { requests });
  onTestFinished(() => void listener.close());
  const { port } = listener.address() as { port: number };
  const client = connect(port, "127.0.0.1");
  onTestFinished(() => void client.destroy());
  let got = "";
  client.on("data", (data) => (got += String(data)));
  // Half a request counts too: its bytes are read already, so no other version could answer it.
  client.write("GET / HTTP/1.1\r\n");
  await until(() => requests.working() === 1);
  expect(requests.take()).toEqual([]);
  client.write("Host: a\r\n\r\n");
  // A short one ends while the daemon takes no new ones, so it holds up no update.
  await rest(5000);
  expect(requests.working()).toBe(1);
  await until(() => requests.working(1000) === 1);
  let quiet = false;
  const resting = rest(5000).then(() => (quiet = true));
  await Bun.sleep(100);
  expect([quiet, requests.working()]).toEqual([false, 1]);
  finish();
  await resting;
  await until(() => got.includes("done"));
  expect(requests.working()).toBe(0);
  expect(requests.take()).toHaveLength(1);
});

it("tells the requests of one connection apart, also when the next one comes at once", async () => {
  const server = createHttp((_, response) => void setTimeout(() => response.end("done"), 5));
  const requests = new Requests(server);
  const listener = createServer((socket) => void server.emit("connection", socket));
  await listen(listener, { host: "127.0.0.1", port: 0 }, { requests });
  onTestFinished(() => void listener.close());
  const { port } = listener.address() as { port: number };
  let half = false;
  let answers = 0;
  const callers = Array.from({ length: 20 }, () => {
    const client = connect(port, "127.0.0.1");
    onTestFinished(() => void client.destroy());
    const ask = () => client.write(half ? "GET / HT" : "GET / HTTP/1.1\r\nHost: a\r\n\r\n");
    client.on("connect", ask);
    client.on("data", (data) => {
      if (!String(data).endsWith("done")) return;
      answers += 1;
      ask();
    });
    return client;
  });
  let long = 0;
  for (let at = 0; at < 130; at++) {
    await Bun.sleep(10);
    long = Math.max(long, requests.working(1000));
  }
  expect([long, answers > 1000]).toEqual([0, true]);
  half = true;
  await Bun.sleep(100);
  // Each of them is in the middle of a request, so none may go along as one that rests.
  expect([requests.working(), requests.take().length]).toEqual([callers.length, 0]);
});

describe("what goes along with a connection", () => {
  const head = (more = "") => `POST /one HTTP/1.1\r\nHost: a\r\n${more}\r\n`;
  const [half, rest] = ["GET /two HT", "TP/1.1\r\nHost: a\r\n\r\n"];

  /** Sends the pieces, 30 ms apart. `/one` gets its answer after all of them. */
  async function send(pieces: string[]) {
    const paths: string[] = [];
    let finish = () => {};
    const server = createHttp((request, response) => {
      paths.push(request.url!);
      request.resume();
      if (request.url === "/one") finish = () => void response.end("1");
      else response.end("2");
    });
    const requests = new Requests(server);
    const listener = createServer((socket) => void server.emit("connection", socket));
    await listen(listener, { host: "127.0.0.1", port: 0 }, { requests });
    onTestFinished(() => void listener.close());
    const client = connect((listener.address() as { port: number }).port, "127.0.0.1");
    onTestFinished(() => void client.destroy());
    const seen = { closed: false };
    client.on("data", () => {}).on("close", () => (seen.closed = true));
    await once(client, "connect");
    for (const piece of pieces) {
      client.write(piece);
      await Bun.sleep(30);
    }
    finish();
    await Bun.sleep(30);
    return { requests, paths, client, seen };
  }

  it.each([
    ["with the request before it", [head() + half]],
    ["while the answer before it runs", [head(), half]],
    ["at the end of a body", [head("Content-Length: 4\r\n"), "bo", `dy${half}`]],
  ])("waits for a request that begins %s", async (_, pieces) => {
    const { requests, paths, client } = await send(pieces);
    // The server read those bytes, so no other version could answer.
    expect([requests.working(), requests.take()]).toEqual([1, []]);
    client.write(rest);
    await until(() => paths.length === 2, "the second request");
    await until(() => requests.working() === 0, "its answer");
    expect([paths, requests.take().length]).toEqual([["/one", "/two"], 1]);
  });

  it.each([
    ["without a body", [head()]],
    ["with a body in the same piece", [`${head("Content-Length: 4\r\n")}body`]],
    ["with a body in pieces", [head("Content-Length: 4\r\n"), "bo", "dy"]],
    ["in pieces itself", ["POST /one HTTP/1.1\r\nHo", "st: a\r\n\r", "\n"]],
    ["together with the next one", [head() + half + rest]],
  ])("takes a connection after a request %s", async (_, pieces) => {
    const { requests } = await send(pieces);
    await until(() => requests.working() === 0, "the answers");
    expect(requests.take()).toHaveLength(1);
  });

  it("keeps no byte of a stream", async () => {
    const server = createHttp();
    const requests = new Requests(server);
    let near: Socket | undefined;
    let working = 0;
    server.on("upgrade", (_, socket: Socket) => {
      near = socket;
      // An upgrade is work until its owner says this.
      working = requests.working();
      requests.streams(socket);
      socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      socket.on("data", () => {});
    });
    const listener = createServer((socket) => void server.emit("connection", socket));
    await listen(listener, { host: "127.0.0.1", port: 0 }, { requests });
    onTestFinished(() => void listener.close());
    const client = connect((listener.address() as { port: number }).port, "127.0.0.1");
    onTestFinished(() => void client.destroy());
    client.write("GET /live HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    await once(client, "data");
    client.write("a stream");
    await Bun.sleep(50);
    // Only the listener of the stream itself is left.
    expect([working, near!.listenerCount("data"), requests.working()]).toEqual([1, 1, 0]);
  });

  it("closes a connection of which only the server knows where the last request ended", async () => {
    const { requests, seen } = await send([head("Transfer-Encoding: chunked\r\n"), "4\r\nbody\r\n0\r\n\r\n"]);
    expect([requests.working(), requests.take(), seen.closed]).toEqual([0, [], false]);
    await until(() => seen.closed, "the end of the connection");
  });
});

describe.skipIf(process.platform === "win32")("a stream while the daemon leaves", () => {
  /** A small daemon in its own process, because nothing goes on in one that left. */
  function program(body: string, ...args: string[]) {
    const file = join(tempFolder(), "daemon.ts");
    writeFileSync(
      file,
      `import { once } from "node:events";
      import { createServer as createHttp } from "node:http";
      import { connect, createServer } from "node:net";
      import { Requests, adopt, goes, holds, leave, listen, replace, stream } from ${JSON.stringify(join(import.meta.dirname, "kept.ts"))};
      const bun = process.execPath, host = "127.0.0.1";
      // This file stands for the program that knows KITSHN_PARCEL.
      process.execPath = import.meta.path;
      ${body}`,
    );
    const child = Bun.spawn([process.execPath, file, ...args], { stdout: "pipe" });
    onTestFinished(() => child.kill("SIGKILL"));
    const lines: string[] = [];
    void (async () => {
      for await (const text of child.stdout.pipeThrough(new TextDecoderStream()))
        lines.push(...text.split("\n").filter((line) => line !== ""));
    })();
    const said = async (word: string) => {
      await until(() => lines.some((line) => line.startsWith(word)), word, 8000);
      return lines.find((line) => line.startsWith(word))!.slice(word.length + 1);
    };
    return { said, exited: child.exited };
  }

  it("has no gap when the next update begins before its policy came", async () => {
    const app = createServer({ pauseOnConnect: true });
    await listen(app, { host: "127.0.0.1", port: 0 });
    onTestFinished(() => void app.close());
    const opened = once(app, "connection");
    const { said } = program(
      `const [version, target, kept] = process.argv.slice(2).map(Number);
      adopt();
      const server = createServer();
      const next = (port) => replace(bun, [import.meta.path, version + 1, target, port].map(String));
      let port = kept;
      const resume = async (info, near, far) => {
        if (version === 2) {
          // It waits for the policy, and the update takes it meanwhile.
          await leave();
          console.log("taken", goes(near));
          await Bun.sleep(40);
        }
        stream(server, info, near, far);
        if (version === 3) return console.log("last");
        if (version === 1) await leave();
        await Bun.sleep(version === 2 ? 350 : 0);
        next(port);
      };
      server.on("connection", (near) => void resume({}, near, connect(target, host)));
      await listen(server, { host, port }, { resume });
      if (version === 1) console.log("port", (port = server.address().port));`,
      "1",
      String((app.address() as { port: number }).port),
      "0",
    );
    const writer = connect(Number(await said("port")), "127.0.0.1");
    onTestFinished(() => void writer.destroy());
    const [reader] = (await opened) as [Socket];
    onTestFinished(() => void reader.destroy());
    expect(await said("taken")).toBe("true");
    const size = 16 * 1024 * 1024;
    writer.write(Buffer.alloc(size, 0x61));
    await said("last");
    writer.write("!");
    let got = 0;
    let end = false;
    reader.on("data", (data: Buffer) => {
      got += data.length;
      end = data.at(-1) === 0x21;
    });
    reader.resume();
    await until(() => end, "the last byte", 8000);
    expect(got).toBe(size + 1);
  }, 30_000);

  it("leaves the port of the direct route behind, open or not, while the others go along (#930)", async () => {
    const { said } = program(
      `const [version, kept, direct] = process.argv.slice(2).map(Number);
      adopt();
      const { LocalDoor } = await import(${JSON.stringify(new URL("./v3/local-door.ts", import.meta.url).pathname)});
      const server = createServer((socket) => socket.end("v" + version));
      const taken = holds({ host, port: kept });
      await listen(server, { host, port: kept });
      const reaches = (port) => new Promise((done) => {
        const socket = connect(port, host, () => (socket.destroy(), done(true)));
        socket.on("error", () => done(false));
      });
      if (version === 2) {
        console.log("after", JSON.stringify([taken, await reaches(kept), holds({ host, port: direct }), await reaches(direct)]));
        process.exit(0);
      }
      const free = createServer().listen(0, host);
      await once(free, "listening");
      const { port } = free.address();
      await new Promise((done) => free.close(done));
      const service = { kind: "port", port: 1 };
      const door = new LocalDoor({ service, port, wanted: () => true, log: () => {}, addresses: () => [host] });
      door.expect("a.local.invalid");
      while (!(await reaches(port))) await Bun.sleep(5);
      console.log("before", "open");
      // A caller is still expected here, as when a version crashes and nobody closes the door.
      const along = server.address().port;
      await leave();
      replace(bun, [import.meta.path, 2, along, port].map(String));`,
      "1",
      "0",
      "0",
    );
    expect(await said("before")).toBe("open");
    expect(JSON.parse(await said("after"))).toEqual([true, true, false, false]);
  }, 30_000);

  it("goes along when its upgrade ends in the last moment, costs no wait, and does not begin after that", async () => {
    const { said, exited } = program(
      `const app = createServer((socket) => socket.on("error", () => {})).listen(0, host);
      await once(app, "listening");
      const upstream = async () => {
        const socket = connect(app.address().port, host);
        await once(socket, "connect");
        return socket;
      };
      const web = createHttp();
      const listener = createServer((socket) => void web.emit("connection", socket));
      await listen(listener, { host, port: 0 }, { requests: new Requests(web), resume: () => {} });
      const upgrade = async () => {
        const client = connect(listener.address().port, host);
        client.on("error", () => {});
        const got = once(web, "upgrade");
        client.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n");
        return (await got)[1];
      };
      const [near, late] = [await upgrade(), await upgrade()];
      const [far, other] = [await upstream(), await upstream()];
      const begun = performance.now();
      const leaving = leave();
      setTimeout(() => stream(listener, {}, near, far), 30);
      // The answer to this one never comes in time.
      await leaving;
      const waited = performance.now() - begun;
      stream(listener, {}, late, other);
      console.log("result", JSON.stringify([goes(near), goes(late), late.destroyed, other.destroyed, waited > 1900]));
      process.exit(0);`,
    );
    expect(JSON.parse(await said("result"))).toEqual([true, false, true, true, true]);
    expect(await exited).toBe(0);
  });

  it("costs no wait when every upgrade ended", async () => {
    const { said } = program(
      `const web = createHttp();
      const listener = createServer((socket) => void web.emit("connection", socket));
      await listen(listener, { host, port: 0 }, { requests: new Requests(web), resume: () => {} });
      const app = createServer(() => {}).listen(0, host);
      await once(app, "listening");
      const client = connect(listener.address().port, host);
      const got = once(web, "upgrade");
      client.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n");
      const [, near] = await got;
      const begun = performance.now();
      setTimeout(() => stream(listener, {}, near, connect(app.address().port, host)), 30);
      await leave();
      console.log("result", JSON.stringify([goes(near), performance.now() - begun < 1000]));
      process.exit(0);`,
    );
    expect(JSON.parse(await said("result"))).toEqual([true, true]);
  });
});

it("keeps nothing for a program that does not know this module, which starts as it always did", async () => {
  const exec = vi.spyOn(process, "execve").mockImplementation((() => {}) as never);
  onTestFinished(() => exec.mockRestore());
  // The program of this test is the bare runtime.
  await leave();
  expect(isLeaving()).toBe(false);
  replace(process.execPath, ["run"]);
  expect(exec).toHaveBeenCalledWith(process.execPath, [process.execPath, "run"], process.env);
});

it.skipIf(process.platform === "win32")(
  "closes what it does not know, such as a file of a later version",
  async () => {
    const server = createServer({ pauseOnConnect: true });
    await listen(server, { host: "127.0.0.1", port: 0 });
    onTestFinished(() => void server.close());
    const caller = connect((server.address() as { port: number }).port, "127.0.0.1");
    const [left] = (await once(server, "connection")) as [Socket];
    const { fd } = (left as unknown as { _handle: { fd: number } })._handle;
    const { dup } = dlopen(process.platform === "darwin" ? "libSystem.dylib" : "libc.so.6", {
      dup: { args: ["i32"], returns: "i32" },
    }).symbols;
    const parcel = { files: [dup(fd)], listeners: [], resting: [], children: [], streams: [["later", 7]] };
    left.destroy();
    const file = join(tempFolder(), "kept");
    writeFileSync(file, JSON.stringify(parcel));
    let closed = false;
    caller.on("data", () => {}).on("close", () => (closed = true));
    vi.useFakeTimers();
    try {
      adopt({ KITSHN_KEPT: String(openSync(file, "r")) });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    await until(() => closed, "the end of the connection");
  },
);

it("starts as usual when the variable names no file", () => {
  // One that names a file which nobody can read ends the start (service-update.test.ts).
  for (const value of ["", "x"]) {
    const env = { KITSHN_KEPT: value };
    adopt(env);
    expect(env).toEqual({} as never);
  }
  expect(holds({ host: "127.0.0.1", port: 1 })).toBe(false);
});
