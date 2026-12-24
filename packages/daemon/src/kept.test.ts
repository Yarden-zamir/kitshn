import { dlopen } from "bun:ffi";
import { once } from "node:events";
import { createHash } from "node:crypto";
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

  it("clears what a crash left before the socket had its name", async () => {
    const folder = tempFolder();
    const path = join(folder, "app.sock");
    const id = createHash("sha256").update("app.sock").digest("hex").slice(0, 4);
    writeFileSync(join(folder, `.k${id}`), "");
    const server = here();
    await listen(server, { path });
    expect([readdirSync(folder), await answer(path)]).toEqual([["app.sock"], "here"]);
    server.close();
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
  await listen(listener, { host: "127.0.0.1", port: 0 }, requests);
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
  await listen(listener, { host: "127.0.0.1", port: 0 }, requests);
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

it("starts without anything that an older version left broken", () => {
  for (const value of ["", "x", "999"]) {
    const env = { KITSHN_KEPT: value };
    adopt(env);
    expect(env).toEqual({} as never);
  }
  expect(holds({ host: "127.0.0.1", port: 1 })).toBe(false);
});
