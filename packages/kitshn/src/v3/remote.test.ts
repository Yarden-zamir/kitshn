import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { credentials } from "./client.ts";
import type { CliIo } from "./common.ts";
import type { LoginStore, LoginTokens } from "./login.ts";
import { askIdOf, cpEnd, exitCodeOf, sshArgs, tarCreate, tarExtract } from "./remote.ts";
import { dialOf } from "./session.ts";
import { runSshShim, sshShimArgs } from "./ssh-shim.ts";
import {
  ask,
  echoJob,
  fakeKitshn,
  fakeMachine,
  refuse,
  run,
  type FakeKitshn,
  type FakeMachine,
  type Recorded,
  type Reply,
} from "./testkit.ts";

const STATE = {
  places: [
    { placeId: "place-1", name: "box" },
    { placeId: "place-2", name: "Pi" },
  ],
  cards: [
    { id: "place-1", kind: "place", placeId: null, body: {} },
    { id: "web", kind: "compose-app", placeId: "place-1", body: {} },
  ],
  myAsks: [],
  asksToAnswer: [],
};

let server: FakeKitshn | undefined;
let stdout: Buffer[];
let stderr: Buffer[];
let lines: string[];
let dir: string;
beforeEach(() => {
  stdout = [];
  stderr = [];
  lines = [];
  dir = mkdtempSync(join(tmpdir(), "kitshn-remote-"));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const op = (name: string) => server?.calls.find((call) => call.path === `/op/${name}`);

async function* chunks(...parts: Uint8Array[]) {
  for (const part of parts) yield part;
}

/** Runs the CLI against a fake kitshn whose `state.read` holds two machines, and a fake machine. */
async function cli(
  argv: readonly string[],
  answer: (call: Recorded) => Reply,
  machine: FakeMachine | null,
  extra: Partial<CliIo> = {},
) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : answer(call)));
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: dir,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    write: (bytes) => void stdout.push(Buffer.from(bytes)),
    writeErr: (bytes) => void stderr.push(Buffer.from(bytes)),
    ...(machine === null ? {} : { openSocket: machine.open }),
    ...extra,
  });
}

describe("kitshn run", () => {
  it("streams stdin, stdout and stderr byte-exact over a Session with credit, and exits with the remote code", async () => {
    const machine = fakeMachine(echoJob(7));
    // More than the first credit window, and bytes that are no UTF-8.
    const input = Buffer.concat([randomBytes(150_000), Buffer.from([0xff, 0xfe, 0x00])]);
    const code = await cli(["run", "box", "--", "cat", "-"], (call) => machine.grant(call), machine, {
      input: () => chunks(input.subarray(0, 70_000), input.subarray(70_000)),
    });
    expect(code).toBe(7);
    expect(Buffer.concat(stdout).equals(input)).toBe(true);
    expect(Buffer.concat(stderr).toString()).toBe("bye\n");
    const sent = op("exec.run")?.input as Record<string, unknown>;
    expect(sent).toMatchObject({ cardId: "place-1", argv: ["cat", "-"], stdin: true });
    expect(sent["key"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [session] = machine.sessions;
    expect(session?.url).toMatch(/^wss:\/\/kitshn-s-place-1\.example\.com\/session\?pass=[\w-]{43}$/);
    expect(session?.headers).toEqual({ "cf-access-client-id": "id", "cf-access-client-secret": "secret" });
    // The client gave back the credit of every stdout byte, and ended stdin with `close` on stream 0.
    const credit = session!.frames.flatMap((frame) => (frame.channel === "credit" ? [frame.bytes] : []));
    expect(credit.reduce((sum, bytes) => sum + bytes, 0)).toBe(input.byteLength + "bye\n".length);
    const frames = session!.frames.map((frame) => frame.channel);
    expect(frames.indexOf("close")).toBeGreaterThan(frames.lastIndexOf("stdin"));
  });

  it("prints the /ask link and exits 3 when exec.run waits for approval, and opens no Session", async () => {
    const machine = fakeMachine(echoJob(0));
    const code = await cli(["run", "box", "--intent", "fix the disk", "--", "df"], () => ask("a1"), machine);
    expect(code).toBe(EXIT.asked);
    expect(lines.join("\n")).toContain("/ask/a1");
    expect(op("exec.run")?.headers["x-kitshn-intent"]).toBe(encodeURIComponent("fix the disk"));
    expect(machine.sessions).toEqual([]);
  });

  it("waits on kitshn with --json and needs no Session; --detach prints the Job", async () => {
    const done = {
      kind: "done",
      jobId: "j1",
      exitCode: 2,
      signal: null,
      stdout: "out",
      stderr: "",
      truncated: false,
    };
    expect(await cli(["run", "box", "--json", "--timeout", "30", "--", "false"], () => run(done), null)).toBe(
      2,
    );
    expect(op("exec.run")?.input).toEqual({
      cardId: "place-1",
      argv: ["false"],
      stdin: false,
      wait: true,
      timeoutMs: 30_000,
    });
    expect(JSON.parse(lines[0]!)).toEqual(done);
    await server?.close();
    lines = [];
    const started = { kind: "started", jobId: "j2" };
    expect(
      await cli(
        ["run", "Pi", "--detach", "--notify", "--secrets", "a,b", "--", "make"],
        () => run(started),
        null,
      ),
    ).toBe(EXIT.ok);
    expect(op("exec.run")?.input).toEqual({
      cardId: "place-2",
      argv: ["make"],
      secrets: ["a", "b"],
      stdin: false,
      detach: true,
      notify: true,
    });
    expect(lines[0]).toBe("j2");
  });

  it("exits 255 with the reason when the machine refuses the Session or kitshn refuses the op", async () => {
    const machine = fakeMachine(echoJob(0));
    const refusing: FakeMachine = {
      ...machine,
      open: (url, headers, events) => machine.open(url.replace(/pass=[^&]+/, "pass=forged"), headers, events),
    };
    expect(await cli(["run", "box", "--", "ls"], (call) => machine.grant(call), refusing)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain("refused the Pass or its key proof");
    await server?.close();
    expect(
      await cli(["run", "box", "--", "ls"], () => refuse("Refused: needs control on card:place-1."), machine),
    ).toBe(EXIT.remote);
  });

  it("names the machines that you reach, and what a card that is no machine is", async () => {
    expect(await cli(["run", "nas", "--", "ls"], () => run(null), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("box (place-1), Pi (place-2)");
    expect(await cli(["run", "web", "--", "ls"], () => run(null), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("web is a compose-app card, not a machine. It runs on box.");
    expect(server?.calls.some((call) => call.path === "/op/exec.run")).toBe(false);
  });

  it("maps a signal to 128 and its number, as a shell does", () => {
    expect(exitCodeOf({ code: 3, signal: null })).toBe(3);
    expect(exitCodeOf({ code: null, signal: "KILL" })).toBe(137);
    expect(exitCodeOf({ code: null, signal: null })).toBe(EXIT.remote);
  });
});

describe("kitshn do", () => {
  it("calls action.<name> with typed params, and refuses a name that could change the op path", async () => {
    const done = {
      kind: "done",
      jobId: "j1",
      exitCode: 0,
      signal: null,
      stdout: "ok\n",
      stderr: "",
      truncated: false,
    };
    expect(await cli(["do", "web", "restart", "service=api", "n=3", "--json"], () => run(done), null)).toBe(
      EXIT.ok,
    );
    expect(op("action.restart")?.input).toEqual({
      cardId: "web",
      params: { service: "api", n: "3" },
      stdin: false,
      wait: true,
    });
    for (const name of ["Restart", "a/b", "run#x"])
      expect(await cli(["do", "web", name], () => run(done), null)).toBe(EXIT.usage);
  });
});

describe("kitshn-ssh", () => {
  it("reads the host and command of git and rsync calls", () => {
    expect(
      sshShimArgs(["-o", "SendEnv=GIT_PROTOCOL", "-p22", "git@box", "git-upload-pack", "'repo.git'"]),
    ).toEqual({
      kind: "run",
      host: "box",
      command: "git-upload-pack 'repo.git'",
      stdin: true,
    });
    expect(sshShimArgs(["-l", "me", "-n", "box", "rsync", "--server", "."])).toEqual({
      kind: "run",
      host: "box",
      command: "rsync --server .",
      stdin: false,
    });
    expect(sshShimArgs(["proxy", "box"])).toEqual({ kind: "proxy", machine: "box" });
    // git runs `-G` to test for OpenSSH; a failure makes it use the plain variant.
    expect(() => sshShimArgs(["-G", "box"])).toThrow("-G");
    expect(() => sshShimArgs(["box"])).toThrow("kitshn ssh");
  });

  it("runs the command through sh -c with stdin, and exits with its code", async () => {
    const machine = fakeMachine(echoJob(5));
    server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : machine.grant(call)));
    const code = await runSshShim(["git@box", "git-receive-pack", "'r.git'"], {
      env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
      cwd: dir,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      write: (bytes) => void stdout.push(Buffer.from(bytes)),
      writeErr: (bytes) => void stderr.push(Buffer.from(bytes)),
      input: () => chunks(Buffer.from("pack")),
      openSocket: machine.open,
    });
    expect(code).toBe(5);
    expect(op("exec.run")?.input).toMatchObject({
      argv: ["sh", "-c", "git-receive-pack 'r.git'"],
      stdin: true,
    });
    expect(Buffer.concat(stdout).toString()).toBe("pack");
  });
});

describe("kitshn ssh", () => {
  it("passes the key, the certificate and the ProxyCommand to OpenSSH", () => {
    const args = sshArgs({
      dir: "/tmp/k",
      placeId: "place-1",
      user: "me",
      sshCommand: ["/usr/bin/node", "/opt/kitshn 100%/kitshn-ssh.mjs"],
      command: ["uptime"],
    });
    expect(args).toEqual([
      "-i",
      "/tmp/k/id",
      "-o",
      'CertificateFile="/tmp/k/id-cert.pub"',
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      'ProxyCommand="/usr/bin/node" "/opt/kitshn 100%%/kitshn-ssh.mjs" "proxy" "place-1"',
      "-o",
      "HostKeyAlias=kitshn-place-1",
      "-l",
      "me",
      "place-1",
      "uptime",
    ]);
  });
});

describe("kitshn cp", () => {
  it("reads machine and local ends", () => {
    expect(cpEnd("box:/srv/data", "/home")).toEqual({ kind: "remote", target: "box", path: "/srv/data" });
    expect(cpEnd("box:", "/home")).toEqual({ kind: "remote", target: "box", path: "." });
    expect(cpEnd("C:\\data", "/home").kind).toBe("local");
    expect(cpEnd("./a:b", "/home").kind).toBe("local");
    expect(tarCreate("/srv/data")).toEqual(["tar", "-cf", "-", "-C", "/srv", "data"]);
    expect(tarExtract("/tmp/x y")).toEqual([
      "sh",
      "-c",
      'mkdir -p -- "$1" && exec tar -xf - -C "$1"',
      "kitshn-cp",
      "/tmp/x y",
    ]);
  });

  it("copies from one machine to another through this client, with credit on both Sessions", async () => {
    const payload = randomBytes(200_000);
    const received: Buffer[] = [];
    const machine = fakeMachine((input) => {
      const reads = (input["argv"] as string[])[0] === "tar";
      return {
        ready: (session) => {
          if (!reads) return;
          for (let at = 0; at < payload.byteLength; at += 50_000)
            session.send({ channel: "stdout", stream: 0, bytes: payload.subarray(at, at + 50_000) });
          session.send({ channel: "exit", stream: 0, code: 0, signal: null });
        },
        frame: (session, frame) => {
          if (reads) return;
          if (frame.channel === "stdin") {
            received.push(Buffer.from(frame.bytes));
            session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
          }
          if (frame.channel === "close") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
        },
      };
    });
    expect(await cli(["cp", "box:/srv/data", "Pi:/backup"], (call) => machine.grant(call), machine)).toBe(
      EXIT.ok,
    );
    expect(Buffer.concat(received).equals(payload)).toBe(true);
    const calls = server!.calls.filter((call) => call.path === "/op/exec.run").map((call) => call.input);
    expect(calls).toMatchObject([
      { cardId: "place-1", argv: tarCreate("/srv/data"), stdin: false },
      { cardId: "place-2", argv: tarExtract("/backup"), stdin: true },
    ]);
  });
});

describe("kitshn cp from this machine", () => {
  it("sends a local folder as a tar stream that unpacks on the machine", async () => {
    mkdirSync(join(dir, "site/css"), { recursive: true });
    writeFileSync(join(dir, "site/index.html"), "<h1>hi</h1>");
    writeFileSync(join(dir, "site/css/a.css"), "h1{}");
    const received: Buffer[] = [];
    const machine = fakeMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel === "stdin") {
          received.push(Buffer.from(frame.bytes));
          session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
        }
        if (frame.channel === "close") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
    }));
    expect(await cli(["cp", "site", "box:/srv/www"], (call) => machine.grant(call), machine)).toBe(EXIT.ok);
    const out = join(dir, "out");
    mkdirSync(out);
    execFileSync("tar", ["-xf", "-", "-C", out], { input: Buffer.concat(received) });
    expect(readFileSync(join(out, "site/css/a.css"), "utf8")).toBe("h1{}");
    expect(op("exec.run")?.input).toMatchObject({
      cardId: "place-1",
      argv: tarExtract("/srv/www"),
      stdin: true,
    });
  });
});

describe("kitshn logs --live", () => {
  it("opens the Session of a session op with the key in its input", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => {
        session.send({ channel: "stdout", stream: 0, bytes: new TextEncoder().encode("live\n") });
        session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
    }));
    expect(
      await cli(["logs", "web", "--plugin", "compose", "--live"], (call) => machine.grant(call), machine),
    ).toBe(EXIT.ok);
    expect(op("compose.logs_live")?.input).toMatchObject({ cardId: "web", key: expect.any(String) });
    expect(Buffer.concat(stdout).toString()).toBe("live\n");
  });
});

describe("kitshn jobs and asks", () => {
  it("reads the output of a Job from its offsets until it ends", async () => {
    const pages = [
      { out: "a", err: "", next: { out: 1, err: 0 }, done: false },
      { out: "b", err: "e", next: { out: 2, err: 1 }, done: true },
    ];
    let page = 0;
    expect(await cli(["jobs", "logs", "box", "j1"], () => run(pages[page++]), null)).toBe(EXIT.ok);
    const reads = server!.calls.filter((call) => call.path === "/op/jobs.output").map((call) => call.input);
    expect(reads).toEqual([
      { cardId: "place-1", jobId: "j1", from: { out: 0, err: 0 } },
      { cardId: "place-1", jobId: "j1", from: { out: 1, err: 0 } },
    ]);
    expect(Buffer.concat(stdout).toString()).toBe("ab");
    expect(Buffer.concat(stderr).toString()).toBe("e");
  });

  it("waits for an Ask: 0 approved, 1 denied, 3 still waiting at the timeout", async () => {
    const status = (state: string) =>
      run({ askId: "a1", state, next: `it is ${state}`, expiresAt: Date.now() + 60_000 });
    expect(
      await cli(["asks", "wait", "https://kit.example.com/ask/a1"], () => status("approved"), null),
    ).toBe(EXIT.ok);
    expect(op("ask.read")?.input).toEqual({ askId: "a1" });
    expect(await cli(["asks", "wait", "a1"], () => status("denied"), null)).toBe(EXIT.failed);
    expect(await cli(["asks", "wait", "a1", "--timeout", "0"], () => status("pending"), null)).toBe(
      EXIT.asked,
    );
    expect(askIdOf("a%2F1")).toBe("a%2F1");
  });
});

describe("kitshn login", () => {
  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  const live = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, email: "me@example.com" });

  const memory = (): LoginStore & { tokens: Map<string, LoginTokens> } => {
    const tokens = new Map<string, LoginTokens>();
    return {
      tokens,
      read: async (origin) => tokens.get(origin) ?? null,
      write: async (origin, value) => {
        tokens.set(origin, value);
        return "memory";
      },
    };
  };

  it("logs in to the kitshn host, the sessions app of any machine and the passkey route", async () => {
    const store = memory();
    const urls: string[] = [];
    const plugins = { runtime: { zone: "example.com" }, machines: [{ placeId: "place-1" }] };
    server = await fakeKitshn(() => run(plugins));
    expect(
      await runCli(["login", "--passkey", "--server", server.url], {
        env: {},
        cwd: dir,
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        write: () => {},
        login: store,
        accessLogin: async (url) => {
          urls.push(url);
          return live;
        },
      }),
    ).toBe(EXIT.ok);
    const origin = new URL(server.url).origin;
    expect(urls).toEqual([`${origin}/`, "https://kitshn-s-place-1.example.com/", `${origin}/op/passkey/`]);
    expect(server.calls[0]?.headers["cf-access-token"]).toBe(live);
    expect(store.tokens.get(origin)).toEqual({ kitshn: live, sessions: live, passkey: live });
    expect(lines.at(-1)).toContain("as me@example.com");
  });

  it("sends the login token, the passkey token on the passkey route, and fails on an ended login", async () => {
    const store = memory();
    const origin = "https://kit.example.com";
    store.tokens.set(origin, { kitshn: live, sessions: null, passkey: null });
    const headers = credentials(origin, {}, fetch, store);
    expect(await headers()).toEqual({ "cf-access-token": live });
    await expect(headers({ passkey: true })).rejects.toThrow("kitshn login --passkey");
    store.tokens.set(origin, { kitshn: jwt({ exp: 1 }), sessions: null, passkey: null });
    await expect(headers()).rejects.toThrow("kitshn login again");
  });
});

describe("Session routes", () => {
  it("dials direct, or through the link socket of the daemon by the place card", () => {
    const grant = { direct: "wss://kitshn-s-place-1.example.com/session?pass=abc", placeId: "place-1" };
    expect(dialOf(grant, { kind: "direct", headers: { a: "b" } })).toEqual({
      url: grant.direct,
      headers: { a: "b" },
    });
    expect(dialOf(grant, { kind: "link", socket: "/run/kitshn-plugins/link.sock" })).toEqual({
      url: "ws+unix:///run/kitshn-plugins/link.sock:/place-1/session?pass=abc",
      headers: {},
    });
  });
});
