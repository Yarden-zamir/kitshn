// What a person reads when kitshn does not answer, or when a command names something that is not there: one line and
// the right exit code, never a stack.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { READ_LIMIT_MS, credentials, opClient, plainError } from "./client.ts";
import type { CliIo } from "./common.ts";
import { fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

let dir: string;
let out: string[];
let err: string[];
let kitshn: FakeKitshn | null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-errors-"));
  [out, err, kitshn] = [[], [], null];
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await kitshn?.close();
});
const cli = (server: string, argv: readonly string[], extra: Partial<CliIo> = {}) =>
  runCli(argv, {
    env: { KITSHN_SERVER: server, KITSHN_TOKEN: "id:secret", HOME: dir },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    vaultKeychain: null,
    ...extra,
  });

/** An address where nothing listens. */
async function nowhere() {
  const server = createTcpServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return `http://127.0.0.1:${port}`;
}

it.each([
  [["ls"], EXIT.failed],
  [["whoami"], EXIT.failed],
  [["op", "state.read"], EXIT.failed],
  [["asks"], EXIT.failed],
  [["vault", "list"], EXIT.failed],
  [["vault", "get", "keys", "KEY"], EXIT.failed],
  [["tool", "list"], EXIT.failed],
  [["usage"], EXIT.failed],
  [["run", "box", "--", "df"], EXIT.remote],
] as const)("%j says in one line that kitshn does not answer", async (argv, code) => {
  const server = await nowhere();
  expect(await cli(server, argv)).toBe(code);
  expect(out).toEqual([]);
  expect(err).toEqual([
    expect.stringMatching(
      /^kitshn: http:\/\/127\.0\.0\.1:\d+ does not answer\. Check your connection and the address, then run the same command again\. \(.*ECONNREFUSED.*\)$/,
    ),
  ]);
});

it("does not follow a redirect with the credentials, and says what it means", async () => {
  const seen: string[] = [];
  const server: Server = createServer((request, response) => {
    seen.push(request.url!);
    if (request.url === "/elsewhere") return void response.end("{}");
    response.writeHead(307, { location: "/elsewhere" }).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const argv of [
      ["op", "state.read"],
      ["tool", "list"],
      ["tool", "call", "state.read"],
    ]) {
      err.length = 0;
      expect(await cli(origin, argv)).toBe(EXIT.failed);
      expect(err).toEqual([
        `kitshn: ${origin} sends this call to a sign-in page. Check the address, or sign in again with kitshn login.`,
      ]);
    }
    expect(seen).toEqual(["/op/state.read", "/mcp", "/mcp"]);
  } finally {
    server.close();
  }
});

it.each(["with no answer", "in the middle of the answer"])(
  "says that a change may have happened when kitshn closes the connection %s",
  async (when) => {
    const taken: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (bytes) => (body += String(bytes)));
      request.on("end", () => {
        taken.push(`${request.url} ${body}`);
        if (when === "with no answer") return void request.socket.destroy();
        response.writeHead(200, { "content-type": "application/json", "content-length": "500" });
        response.write('{"ok":', () => request.socket.destroy());
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const lost =
      /^kitshn: The reply to (\S+) got lost, so it may have happened\. Look at its target before you run it again\. \(.+\)$/;
    try {
      for (const name of ["site.rollback", "beam.send", "service.stop", "release.activate"]) {
        for (const argv of [
          ["op", name, '{"cardId":"web"}'],
          ["tool", "call", name, '{"cardId":"web"}'],
        ]) {
          [taken.length, err.length] = [0, 0];
          expect(await cli(origin, argv)).toBe(EXIT.failed);
          // Once: kitshn took it, and nothing sends it again.
          expect(taken.filter((call) => call.includes("web"))).toHaveLength(1);
          expect(err).toEqual([expect.stringMatching(lost)]);
          expect(lost.exec(err[0]!)![1]).toBe(name);
        }
      }
      // A read can go out again.
      for (const argv of [
        ["op", "jobs.list"],
        ["tool", "call", "jobs.list"],
      ]) {
        err.length = 0;
        expect(await cli(origin, argv)).toBe(EXIT.failed);
        expect(err.join()).not.toContain("may have happened");
      }
    } finally {
      server.close();
    }
  },
);

it("says to run a change again when it never went out", async () => {
  const server = await nowhere();
  for (const argv of [
    ["op", "site.rollback"],
    ["tool", "call", "site.rollback"],
  ]) {
    err.length = 0;
    expect(await cli(server, argv)).toBe(EXIT.failed);
    expect(err).toEqual([expect.stringContaining("then run the same command again.")]);
  }
});

it("gives up on a read without an answer, and never on a change or a command", async () => {
  vi.useFakeTimers();
  try {
    const signals: (AbortSignal | null | undefined)[] = [];
    const never = (_: URL, init: RequestInit) =>
      new Promise<Response>((_done, reject) => {
        signals.push(init.signal);
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
      });
    const server = "https://kit.example.com";
    const client = opClient(server, credentials(server, { KITSHN_TOKEN: "a:b" }), never);
    const ends = Promise.all(
      ["state.read", "secrets.inject", "compose.logs"].map((name) =>
        client.call(name, {}).then(
          () => null,
          (error: unknown) => (plainError(error, server) as Error).message,
        ),
      ),
    );
    for (const name of ["room.rename", "exec.run", "compose.restart", "release.activate"])
      void client.call(name, {}).catch(() => {});
    await vi.advanceTimersByTimeAsync(READ_LIMIT_MS + 1);
    for (const said of await ends)
      expect(said).toMatch(/^https:\/\/kit\.example\.com does not answer\..*in time/);
    const ended = signals.map((signal) => signal?.aborted ?? false);
    expect(ended.slice(0, 3)).toEqual([true, true, true]);
    expect(ended.slice(3)).toEqual([false, false, false, false]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the stack of a mistake in kitshn", () => {
  const mistake = new TypeError("Cannot read properties of undefined");
  expect(plainError(mistake, "https://kit.example.com")).toBe(mistake);
});

it.each([
  [
    ["op", "files.put", "{}", "--body", "nosuch.txt"],
    /^kitshn: The --body file .*nosuch\.txt does not exist\./,
  ],
  [["op", "files.put", "{}", "--body", "."], /^kitshn: The --body file .* does not exist\./],
  [["types", "--dir", "nosuch"], /^kitshn: The --dir folder .*nosuch does not exist\./],
  [["check", "--dir", "nosuch"], /^kitshn: The --dir folder .*nosuch does not exist\./],
] as const)("%j names what is missing and exits 2", async (argv, says) => {
  expect(await cli("https://kit.example.com", argv)).toBe(EXIT.usage);
  expect(err).toHaveLength(1);
  expect(err[0]).toMatch(says);
});

it("names an unknown guide, and does not blame the installation", async () => {
  expect(await cli(await nowhere(), ["skill", "show", "nosuch"])).toBe(EXIT.failed);
  expect(err).toEqual(["kitshn: Unknown guide nosuch. Run kitshn skill show to see the guides."]);
});

it("says that a folder holds only what a page leaves out", async () => {
  writeFileSync(join(dir, ".env"), "KEY=1");
  kitshn = await fakeKitshn(({ path }) =>
    path === "/op/state.read"
      ? run({
          viewer: { memberId: "me" },
          zone: "example.com",
          rooms: [{ id: "private", name: "Private", parentRoomId: null, wires: [] }],
          cards: [],
        })
      : refuse("no", "refused"),
  );
  expect(await cli(kitshn.url, ["publish", "."])).toBe(EXIT.failed);
  expect(err.join("\n")).toContain("has only files that a page leaves out: .env.");
});

it("runs an http Action without a login for a machine, and asks for that login before a command", async () => {
  const actions = {
    ping: { kind: "http", title: "Ping", level: "use", url: "https://shop.example.com" },
    backup: { title: "Back up", level: "use", run: ["backup"] },
  };
  kitshn = await fakeKitshn(({ path }) => {
    if (path === "/op/state.read")
      return run({
        viewer: { memberId: "me" },
        rooms: [],
        cards: [{ id: "shop", name: "Shop", roomId: "home", capabilities: { actions: { config: actions } } }],
      });
    if (path === "/op/action.ping")
      return run({ kind: "done", exitCode: 0, signal: null, stdout: "HTTP 200.\n", stderr: "" });
    return refuse("Card shop has no Action nosuch.", "not-found");
  });
  const wrote: string[] = [];
  const person: Partial<CliIo> = {
    env: { KITSHN_SERVER: kitshn.url, HOME: dir },
    credentials: async () => ({ "x-test": "person" }),
    login: { read: async () => null, write: async () => "nowhere" },
    write: (bytes) => void wrote.push(new TextDecoder().decode(bytes)),
  };
  expect(await cli(kitshn.url, ["do", "shop", "ping"], person)).toBe(EXIT.ok);
  expect(wrote).toEqual(["HTTP 200.\n"]);
  expect(kitshn.calls.at(-1)!.input).toMatchObject({ cardId: "shop", stdin: false, wait: true });
  expect(kitshn.calls.at(-1)!.input).not.toHaveProperty("key");

  expect(await cli(kitshn.url, ["do", "shop", "nosuch"], person)).toBe(EXIT.failed);
  expect(err.at(-1)).toContain("Card shop has no Action nosuch.");

  expect(await cli(kitshn.url, ["do", "shop", "backup"], person)).toBe(EXIT.failed);
  expect(err.at(-1)).toContain("kitshn login");
  expect(kitshn.calls.some(({ path }) => path === "/op/action.backup")).toBe(false);
});
