import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SSH_AGENT,
  SSH_SIGN_OP,
  SshReader,
  base64Of,
  bytesOfBase64,
  concatBytes,
  fingerprintOf,
  frame,
  identitiesRequest,
  parseIdentitiesAnswer,
  parseSignResponse,
  signRequest,
  sshString,
  takeFrames,
  utf8,
} from "../ssh-agent.ts";
import { keyBlobOf, signEd25519 } from "../ssh-key.ts";
import { EACH_ASKS } from "@kitshn/core/client";
import { EXIT, runCli, type CliIo } from "./cli.ts";
import { purposeOf } from "./ssh-agent.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

const STATE = {
  places: [{ placeId: "place-1", name: "home", connected: true }],
  cards: [],
  myAsks: [],
  asksToAnswer: [],
  zone: "example.com",
};

const key = generateKeyPairSync("ed25519").privateKey;
const keyBlob = keyBlobOf(key);

let server: FakeKitshn | undefined;
let lines: string[];
let dir: string;
let stopSignal: (() => void) | undefined;
beforeEach(() => {
  lines = [];
  stopSignal = undefined;
  // A short folder: a Unix socket path has at most 104 bytes on macOS.
  dir = mkdtempSync(join(tmpdir(), "ksa-"));
});
afterEach(async () => {
  stopSignal?.();
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const signCalls = () => server!.calls.filter((call) => call.path === `/op/${SSH_SIGN_OP}`);

/** A daemon of `home` that holds `key`: the identities op lists it and the sign op signs what it gets. */
const daemon =
  (
    sign: (call: Recorded, n: number) => Reply | null = () => null,
    asks: (n: number) => string = () => "approved",
  ) =>
  (call: Recorded): Reply => {
    if (call.path === "/op/state.read") return run(STATE);
    if (call.path === "/op/ssh-agent.identities")
      return run({
        identities: [{ keyBlob: base64Of(keyBlob), comment: "home key", fingerprint: "ignored" }],
      });
    if (call.path === "/op/ask.read") {
      const n = server!.calls.filter((c) => c.path === "/op/ask.read").length;
      return run({ state: asks(n), next: "" });
    }
    if (call.path === `/op/${SSH_SIGN_OP}`) {
      const own = sign(call, signCalls().length);
      if (own !== null) return own;
      const input = call.input as { data: string };
      return run({ signature: base64Of(signEd25519(key, bytesOfBase64(input.data))) });
    }
    return refuse(`no ${call.path}`, "not-found");
  };

function io(extra: Partial<CliIo> = {}): CliIo {
  return {
    env: { KITSHN_SERVER: server!.url, KITSHN_TOKEN: "id:secret", PATH: process.env["PATH"] },
    cwd: dir,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    write: () => {},
    sleep: async () => {},
    onSignal: (handler) => {
      stopSignal = () => handler("INT");
      return () => {};
    },
    ...extra,
  };
}

/** Sends one message to the agent at `path` and answers its reply. */
function request(path: string, message: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path, () => socket.write(frame(message)));
    let buffer: Uint8Array = new Uint8Array(0);
    socket.on("data", (chunk: Uint8Array) => {
      const { messages, rest } = takeFrames(concatBytes(buffer, chunk));
      buffer = rest;
      if (messages[0] !== undefined) {
        socket.end();
        resolve(messages[0]);
      }
    });
    socket.on("error", reject);
  });
}

/** Starts `kitshn ssh-agent --target home --socket <path>` and waits until it says that it listens. */
async function agent(answer: (call: Recorded) => Reply, flags: readonly string[] = []) {
  server = await fakeKitshn(answer);
  const path = join(dir, "s", "agent.sock");
  let listens = () => {};
  const ready = new Promise<void>((done) => (listens = done));
  const err = (line: string) => {
    lines.push(line);
    if (line.includes(`listens on ${path}`)) listens();
  };
  const exit = runCli(["ssh-agent", "--target", "home", "--socket", path, ...flags], io({ err }));
  await Promise.race([
    ready,
    exit.then((code) => Promise.reject(new Error(`The agent ended with ${code}: ${lines.join(" ")}`))),
  ]);
  return { path, exit };
}

const loginData = () =>
  concatBytes(
    sshString(new Uint8Array(32).fill(3)),
    Uint8Array.of(50),
    sshString("deploy"),
    sshString("ssh-connection"),
    sshString("publickey"),
    Uint8Array.of(1),
    sshString("ssh-ed25519"),
    sshString(keyBlob),
  );

function verifies(data: Uint8Array, reply: Uint8Array) {
  const reader = new SshReader(parseSignResponse(reply));
  expect(reader.text()).toBe("ssh-ed25519");
  return verify(null, data, createPublicKey(key), reader.string());
}

describe("kitshn ssh-agent", () => {
  it("lists the keys of the target and signs a login on it, on a 0600 socket that goes at Ctrl-C", async () => {
    const { path, exit } = await agent(daemon(), ["--env"]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "s")).mode & 0o777).toBe(0o700);
    expect(lines).toContain(`SSH_AUTH_SOCK='${path}'; export SSH_AUTH_SOCK;`);
    expect(parseIdentitiesAnswer(await request(path, identitiesRequest()))).toEqual([
      { keyBlob, comment: "home key" },
    ]);
    const data = loginData();
    expect(verifies(data, await request(path, signRequest(keyBlob, data, 0)))).toBe(true);
    expect(signCalls()[0]!.input).toMatchObject({
      cardId: "place-1",
      fingerprint: await fingerprintOf(keyBlob),
      keyBlob: base64Of(keyBlob),
      data: base64Of(data),
      flags: 0,
      purpose: "ssh-auth",
      summary: expect.stringMatching(/^SSH login as deploy \(#[0-9a-f]{8}\)$/),
    });
    stopSignal!();
    expect(await exit).toBe(EXIT.ok);
    expect(existsSync(path)).toBe(false);
  });

  it("waits for an Ask, then signs with the same input once it is approved", async () => {
    const { path, exit } = await agent(
      daemon(
        (_, n) => (n === 1 ? ask("a1") : null),
        (n) => (n < 2 ? "pending" : "approved"),
      ),
    );
    const data = concatBytes(
      utf8("SSHSIG"),
      sshString("git"),
      sshString(""),
      sshString("sha512"),
      sshString(new Uint8Array(64)),
    );
    expect(verifies(data, await request(path, signRequest(keyBlob, data, 0)))).toBe(true);
    const [first, second] = signCalls();
    expect(second!.input).toEqual(first!.input);
    expect((first!.input as { summary: string }).summary).toMatch(/^SSHSIG git \(#[0-9a-f]{8}\)$/);
    expect(
      lines.some(
        (line) =>
          line.includes(`${SSH_SIGN_OP} (SSHSIG git (#`) &&
          line.includes(`waits for approval: ${server!.url}/ask/a1`),
      ),
    ).toBe(true);
    stopSignal!();
    expect(await exit).toBe(EXIT.ok);
  });

  it("answers SSH_AGENT_FAILURE for a denied Ask, a mutating request and a login for another key", async () => {
    const { path, exit } = await agent(
      daemon(
        () => ask("a2"),
        () => "denied",
      ),
    );
    const data = loginData();
    expect(await request(path, signRequest(keyBlob, data, 0))).toEqual(Uint8Array.of(SSH_AGENT.FAILURE));
    expect(lines.some((line) => line.includes("is denied"))).toBe(true);
    // SSH_AGENTC_ADD_IDENTITY: kitshn never takes a key.
    expect(await request(path, concatBytes(Uint8Array.of(17), sshString("ssh-ed25519")))).toEqual(
      Uint8Array.of(SSH_AGENT.FAILURE),
    );
    const other = keyBlobOf(generateKeyPairSync("ed25519").privateKey);
    expect(await request(path, signRequest(other, data, 0))).toEqual(Uint8Array.of(SSH_AGENT.FAILURE));
    expect(signCalls()).toHaveLength(1);
    stopSignal!();
    expect(await exit).toBe(EXIT.ok);
  });

  it("runs a command with SSH_AUTH_SOCK, passes its exit code and removes the socket after", async () => {
    server = await fakeKitshn(daemon());
    const out = join(dir, "child.json");
    const script = `
      const net = require("node:net");
      const fs = require("node:fs");
      const sock = process.env.SSH_AUTH_SOCK;
      const c = net.createConnection(sock, () => c.write(Buffer.from([0, 0, 0, 1, 11])));
      c.on("data", (d) => { fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ sock, type: d[4] })); process.exit(7); });
    `;
    const code = await runCli(["ssh-agent", "--target", "home", "--", process.execPath, "-e", script], io());
    expect(code).toBe(7);
    const child = JSON.parse(readFileSync(out, "utf8")) as { sock: string; type: number };
    expect(child.type).toBe(SSH_AGENT.IDENTITIES_ANSWER);
    expect(child.sock).toContain("kitshn-ssh-agent-");
    expect(existsSync(child.sock)).toBe(false);
  });

  it("refuses a socket folder that other users can enter, and a socket where another agent listens", async () => {
    server = await fakeKitshn(daemon());
    const open = join(dir, "open");
    mkdirSync(open, { mode: 0o755 });
    expect(await runCli(["ssh-agent", "--target", "home", "--socket", join(open, "a.sock")], io())).toBe(
      EXIT.failed,
    );
    expect(lines.at(-1)).toContain("open to other users");
    const { path, exit } = await agent(daemon());
    expect(await runCli(["ssh-agent", "--target", "home", "--socket", path], io())).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain("already listens");
    stopSignal!();
    await exit;
  });

  it("makes a managed key with init and lists it, locally and on a target", async () => {
    server = await fakeKitshn(daemon());
    const data = join(dir, "data");
    expect(await runCli(["ssh-agent", "init", "--data", data, "--comment", "box"], io())).toBe(EXIT.ok);
    const line = lines[0]!;
    expect(line.startsWith("ssh-ed25519 ")).toBe(true);
    expect(line.endsWith(" box")).toBe(true);
    expect(await runCli(["ssh-agent", "init", "--data", data], io())).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain("--force");
    lines = [];
    expect(await runCli(["ssh-agent", "list", "--json"], io({ daemonData: data }))).toBe(EXIT.ok);
    const listed = JSON.parse(lines[0]!) as { fingerprint: string; type: string; comment: string }[];
    expect(listed).toEqual([
      {
        fingerprint: await fingerprintOf(bytesOfBase64(line.split(" ")[1]!)),
        type: "ssh-ed25519",
        comment: "box",
      },
    ]);
    lines = [];
    expect(await runCli(["ssh-agent", "list", "--target", "home"], io())).toBe(EXIT.ok);
    expect(lines).toEqual([`${await fingerprintOf(keyBlob)} home key (ssh-ed25519)`]);
    expect(await runCli(["ssh-agent", "init"], io())).toBe(EXIT.usage);
  });

  it("cancels a pending Ask on timeout so abandoned Asks do not linger", async () => {
    const cancelled: string[] = [];
    const base = daemon(
      () => ask("a-timeout"),
      () => "pending",
    );
    const { path, exit } = await agent(
      (call) => {
        if (call.path === "/op/ask.cancel") {
          cancelled.push(String((call.input as { askId?: string }).askId));
          return run({});
        }
        return base(call);
      },
      ["--ask-timeout", "0.05"],
    );
    const data = loginData();
    expect(await request(path, signRequest(keyBlob, data, 0))).toEqual(Uint8Array.of(SSH_AGENT.FAILURE));
    expect(cancelled).toEqual(["a-timeout"]);
    stopSignal!();
    expect(await exit).toBe(EXIT.ok);
  });
});

describe("an SSH key that several people approve", () => {
  const KEY_OP = "/op/exec.ssh_key";
  const asked = () => server!.calls.filter(({ path }) => path === KEY_OP);
  const endsAt = Date.now() + 15 * 60_000;
  const granted = () =>
    run({ keyBlob: base64Of(keyBlob), comment: "dana@macbook", fingerprint: "SHA256:x", endsAt });
  /** Nobody approved yet. The first call only wants to know whether it has to ask, and the next one asks. */
  const waiting = (call: Recorded): Reply => {
    if (call.path === "/op/ask.read")
      return run({
        askId: "a1",
        op: "exec.ssh_key",
        job: null,
        used: false,
        state: "approved",
        answer: { duration: "once" },
        nextAction: { kind: "retryExact" },
        expiresAt: Date.now() + 60_000,
      });
    if (call.path !== KEY_OP) return daemon()(call);
    if (call.headers["x-kitshn-no-ask"])
      return { json: { ok: false, error: { code: "approval", message: EACH_ASKS } }, status: 403 };
    return asked().length === 2
      ? { json: { ok: false, identityRequest: true, askId: "a1" }, status: 202 }
      : granted();
  };
  const paths = () =>
    server!.calls.map(({ path }) => path.slice("/op/".length)).filter((path) => path !== "state.read");

  it.each([
    [["ssh", "deploy@server"], "ssh-auth"],
    [["/usr/bin/scp", "a", "server:"], "ssh-auth"],
    [["git", "push"], "ssh-auth"],
    [["git", "-C", "repo", "commit", "-S", "-m", "push it"], "sshsig"],
    [["git", "tag", "-s", "v1"], "sshsig"],
    [["git", "-C", "push", "commit", "-S"], "sshsig"],
    [["git", "-c", "user.name=tag", "--no-pager", "push"], "ssh-auth"],
    [["git", "stash", "push"], null],
    [["git", "status"], null],
    [["make", "release"], null],
    [[], null],
  ] as const)("sees what the key is for in %j", (command, purpose) => {
    expect(purposeOf(undefined, command)).toBe(purpose);
    expect(purposeOf("sign", command)).toBe("sshsig");
    expect(purposeOf("login", command)).toBe("ssh-auth");
  });

  it("asks before it starts, then offers only this key and never asks for a list", async () => {
    const { path, exit } = await agent(waiting, ["--for", "login", "--wait-for-approval"]);
    expect(paths().filter((path) => path !== "ask.read")).toEqual([
      "exec.ssh_key",
      "exec.ssh_key",
      "exec.ssh_key",
    ]);
    expect(asked().at(-1)!.input).toEqual({ cardId: "place-1", purpose: "ssh-auth" });
    const listed = parseIdentitiesAnswer(await request(path, identitiesRequest()));
    expect(listed).toEqual([{ keyBlob, comment: "dana@macbook" }]);
    expect(paths()).not.toContain("ssh-agent.identities");
    expect(lines.join("\n")).toMatch(/home signs until .*, as approved/);
    stopSignal!();
    expect(await exit).toBe(EXIT.ok);
  });

  const start = (...flags: string[]) => {
    const child = [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(ran())}, "")`];
    return runCli(["ssh-agent", "--target", "home", "--for", "login", ...flags, "--", ...child], io());
  };
  const ran = () => join(dir, "ran");

  it("says why nobody can be asked, and does not start the command", async () => {
    const why = "This machine offers several SSH keys. Name the right one with --key <fingerprint>.";
    server = await fakeKitshn((call) => (call.path === KEY_OP ? refuse(why, "invalid") : daemon()(call)));
    expect(await start()).toBe(EXIT.failed);
    expect(lines.join("\n")).toContain(why);
    expect(existsSync(ran())).toBe(false);
  });

  it.each(["denied", "expired"])("does not start the command when the request is %s", async (state) => {
    server = await fakeKitshn((call) =>
      call.path === "/op/ask.read"
        ? run({
            askId: "a1",
            op: "exec.ssh_key",
            job: null,
            used: false,
            state,
            nextAction: { kind: "stop" },
          })
        : waiting(call),
    );
    expect(await start()).not.toBe(EXIT.ok);
    expect(existsSync(ran())).toBe(false);
  });

  it("waits before the start no longer than --wait-for-approval says", async () => {
    server = await fakeKitshn((call) =>
      call.path === "/op/ask.read"
        ? run({
            askId: "a1",
            op: "exec.ssh_key",
            job: null,
            used: false,
            state: "pending",
            nextAction: { kind: "wait" },
          })
        : waiting(call),
    );
    const began = Date.now();
    expect(await start("--wait-for-approval", "0.3")).not.toBe(EXIT.ok);
    expect(Date.now() - began).toBeLessThan(5000);
    expect(existsSync(ran())).toBe(false);
  });

  it("asks nobody when it cannot tell what the key is for", async () => {
    server = await fakeKitshn(waiting);
    const path = join(dir, "s", "agent.sock");
    expect(await runCli(["ssh-agent", "--target", "home", "--socket", path], io())).toBe(EXIT.usage);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]!.headers["x-kitshn-no-ask"]).toBe("1");
    expect(lines.join("\n")).toContain("--for login (ssh, git push) or --for sign (git commit -S)");
    expect(existsSync(path)).toBe(false);
  });

  it("names the key that the caller wants, and goes on with approvals that are open", async () => {
    const fingerprint = `SHA256:${"A".repeat(43)}`;
    const open = (call: Recorded) => (call.path === KEY_OP ? granted() : daemon()(call));
    await agent(open, ["--for", "sign", "--key", fingerprint]);
    expect(asked().map(({ input }) => input)).toEqual([
      { cardId: "place-1", purpose: "sshsig", fingerprint },
    ]);
  });

  it.each([
    ["a share", () => run({ keyBlob: "eA==", comment: "", fingerprint: "SHA256:x" })],
    ["one approval", () => refuse("This needs an approval, and nobody was asked.", "approval")],
    ["an older kitshn", () => refuse("No op exec.ssh_key.", "not-found")],
  ] as const)("signs as before with %s", async (_, answer) => {
    const { path } = await agent((call) => (call.path === KEY_OP ? answer() : daemon()(call)));
    expect(parseIdentitiesAnswer(await request(path, identitiesRequest()))).toMatchObject([
      { comment: "home key" },
    ]);
    expect(asked()).toHaveLength(1);
  });
});
