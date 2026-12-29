import type { JobId } from "@kitshn/core/client";
import {
  INITIAL_CREDIT_BYTES,
  SESSION_CLOSE,
  STREAM_WINDOW_BYTES,
  STREAM_WINDOW_EXTRA,
  type SessionFrame,
  decodeFrame,
  encodeFrame,
  newSessionKey,
  newPassId,
  parseHandshake,
  proveSession,
} from "@kitshn/core/client";
import { createHash } from "node:crypto";
import { Session as ClientSession, sessionKey } from "../../../kitshn/src/v3/session.ts";
import { runCli } from "kitshn/v3";
import { fakeKitshn, run as answer, refuse } from "../../../kitshn/src/v3/testkit.ts";
import { writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { UpdateHub } from "./update.ts";
import { type Connection, recoveryFiles } from "./connect.ts";
import { selfCommand } from "./self.ts";
import { type JobEvent, type JobHandle, Jobs } from "./jobs.ts";
import { type ExitStatus, type MachinePlugin, PluginHost } from "./plugin.ts";
import { beamPlugin } from "./plugins/beam.ts";
import { Schema } from "effect";
import { existsSync } from "node:fs";
import { type JobCommand, JobSpec, type Redeemed, UPDATE_REASON } from "./protocol.ts";
import { type RedeemRequest, Session, SessionServer, execPort, processOf } from "./sessions.ts";
import { largePasses } from "./session-health.ts";
import { C, SHIM, owner, tempFolder, until } from "./testkit.ts";

const PASS = "p".repeat(43);
const J = (id: string) => id as JobId;

const demo: MachinePlugin = {
  name: "demo",
  version: "1.0.0",
  capability: { targets: ["place"] },
  ops: {
    "demo.tail": {
      mode: "session",
      level: "use",
      async open(_context, io) {
        await io.write(new TextEncoder().encode("line\n"), "stdout");
        return { code: 0, signal: null };
      },
    },
    /** Reads all of stdin and answers how many bytes came. */
    "demo.count": {
      mode: "session",
      level: "use",
      async open(_context, io) {
        let size = 0;
        for await (const chunk of io.stdin) {
          size += chunk.byteLength;
          // A slow reader, so the client has to wait for the credit that each chunk gives back.
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await io.write(new TextEncoder().encode(`${size}\n`), "stdout");
        return { code: 0, signal: null };
      },
    },
  },
};

/** A session endpoint on a loopback port whose redeem answers `answer`. */
function endpoint(
  answer: (request: RedeemRequest) => Redeemed | Error | Promise<Redeemed>,
  host = new PluginHost([demo]),
  authorized: () => boolean = () => true,
  diagnostics?: string[],
) {
  const data = tempFolder();
  const reports: Array<{ jobId: string; event: JobEvent }> = [];
  const jobs = new Jobs({
    data,
    shimCommand: async () => selfCommand(),
    log: () => {},
    report: (jobId, event) => {
      reports.push({ jobId, event });
      return true;
    },
  });
  const redeems: RedeemRequest[] = [];
  const server = new SessionServer({
    generation: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    authorized,
    jobs,
    host,
    redeem: async (request) => {
      redeems.push(request);
      const result = await answer(request);
      if (result instanceof Error) throw result;
      return result;
    },
    log: (line) => diagnostics?.push(line),
    env: { ...process.env, KITSHN_SESSION_DIAGNOSTICS: diagnostics ? "1" : "0" },
    home: data,
  });
  server.listen({ port: 0 });
  onTestFinished(() => {
    server.stop();
    jobs.close();
  });
  const port = (server.service as { port: number }).port;
  return { server, jobs, reports, redeems, port };
}

/** A client that opens a Session, answers the nonce with a real proof, and keeps what it gets. */
async function client(port: number, options: { credit?: boolean } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/session?pass=${PASS}`);
  ws.binaryType = "arraybuffer";
  const frames: SessionFrame[] = [];
  const texts: string[] = [];
  const key = await newSessionKey();
  let closed: { code: number; reason: string } | null = null;
  let ended = (_close: { code: number; reason: string }) => {};
  /** The close of the Session, as an event: a test that starts a job-shim waits for it with no fixed limit. */
  const end = new Promise<{ code: number; reason: string }>((resolve) => (ended = resolve));
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      texts.push(event.data);
      const hello = parseHandshake(event.data, "nonce");
      if (hello !== null)
        void proveSession(key, { passId: PASS, jobId: "j", placeId: "m1", nonce: hello.nonce }).then(
          (proof) => ws.send(JSON.stringify(proof)),
        );
      return;
    }
    const frame = decodeFrame(new Uint8Array(event.data as ArrayBuffer));
    frames.push(frame);
    // By default the client reads at once and gives the credit back, as a CLI does.
    if (options.credit !== false && (frame.channel === "stdout" || frame.channel === "stderr"))
      ws.send(encodeFrame({ channel: "credit", stream: frame.stream, bytes: frame.bytes.byteLength }));
  });
  ws.addEventListener("close", (event) => {
    closed = { code: event.code, reason: event.reason };
    ended(closed);
  });
  const text = (channel: "stdout" | "stderr", stream = 0) =>
    new TextDecoder().decode(
      Buffer.concat(
        frames
          .filter((frame) => frame.channel === channel && frame.stream === stream)
          .map((frame) => (frame as { bytes: Uint8Array }).bytes),
      ),
    );
  return {
    ws,
    frames,
    texts,
    text,
    send: (frame: SessionFrame) => ws.send(encodeFrame(frame)),
    closed: () => closed as { code: number; reason: string } | null,
    ended: end,
    ready: () => until(() => texts.includes('{"type":"ready"}'), "ready"),
  };
}

const run = (script: string, stdin = false): JobSpec => ({
  kind: "run",
  argv: ["sh", "-c", script],
  cwd: null,
  env: {},
  tty: false,
  stdin,
});

it("never takes a script for a copy of files", async () => {
  // What kitshn makes of `#!kitshn-cp-v1 read` in a file named "notes".
  const spec = {
    ...run("", true),
    argv: ["kitshn-cp-v1", "read", "notes"],
    script: { at: 2, text: "#!kitshn-cp-v1 read\necho hello\n" },
  } as JobSpec;
  const { jobs, port } = endpoint(() => ({ jobId: "j" as JobId, spec }) as Redeemed);
  const c = await client(port);
  await until(() => c.texts.includes('{"type":"ready"}') || c.closed() !== null, "an answer");
  await Bun.sleep(300);
  const opened = existsSync(join(jobs.folder("j"), "session.json"));
  c.ws.close();
  expect(opened).toBe(false);
});

describe("processOf", () => {
  it("hands the script of a command to the shim, apart from its argv", () => {
    const script = { at: 1, text: "echo secret-line" };
    const spec = { ...run(""), argv: ["/bin/sh", "a.sh", "x"], script } as Extract<JobSpec, { kind: "run" }>;
    const made = processOf(Schema.decodeUnknownSync(JobSpec)(spec) as typeof spec, "/home/me", {});
    expect(made).toMatchObject({ argv: ["/bin/sh", "a.sh", "x"], script });
    expect(made.argv.join(" ")).not.toContain("secret-line");
  });

  it("runs an Action of a Compose service inside it, with its variables by name only", () => {
    const action: JobSpec = {
      kind: "action",
      cardId: C("shop"),
      service: "web",
      argv: ["rake", "db:migrate"],
      cwd: "/app",
      env: { TOKEN: "s3cret", MODE: "production" },
      secretKeys: ["TOKEN"],
      tty: false,
      stdin: false,
    };
    const process = processOf(action as Extract<JobSpec, { kind: "action" }>, "/home/me", { PATH: "/bin" });
    expect(process.argv).toEqual([
      "docker",
      "compose",
      "-p",
      "shop",
      "exec",
      "-T",
      "-w",
      "/app",
      "-e",
      "TOKEN",
      "-e",
      "MODE",
      // A service named like a flag stays the service.
      "--",
      "web",
      "rake",
      "db:migrate",
    ]);
    expect(process.argv.join(" ")).not.toContain("s3cret");
    expect(process.env).toEqual({ PATH: "/bin", TOKEN: "s3cret", MODE: "production" });
    // Only the store secrets are masked in the output: a plain value and the daemon's own environment are not.
    expect(process.maskValues).toEqual(["s3cret"]);
    // A blue/green app runs its Action in the slot that serves now.
    const slotted = processOf(action as Extract<JobSpec, { kind: "action" }>, "/home/me", {}, () => "shop-g");
    expect(slotted.argv.slice(0, 4)).toEqual(["docker", "compose", "-p", "shop-g"]);
    const host = processOf(
      { ...action, service: null } as Extract<JobSpec, { kind: "action" }>,
      "/home/me",
      {},
    );
    expect(host).toMatchObject({ argv: ["rake", "db:migrate"], cwd: "/app" });
  });

  it("refuses an Action variable that changes how the host runs programs, and lets exec.run set any", () => {
    const action = (env: Record<string, string>, service: string | null = "web") =>
      ({
        kind: "action",
        cardId: C("shop"),
        service,
        argv: ["true"],
        cwd: null,
        env,
        tty: false,
        stdin: false,
      }) as Extract<JobSpec, { kind: "action" }>;
    for (const name of ["DOCKER_HOST", "LD_PRELOAD", "PATH", "Path", "https_proxy", "A=B", "1X", ""])
      expect(() => processOf(action({ [name]: "x" }), "/home/me", {}), name).toThrow();
    expect(() => processOf(action({ BASH_ENV: "x" }, null), "/home/me", {})).toThrow("BASH_ENV");
    expect(processOf(action({ API_TOKEN: "x" }), "/home/me", {}).env).toEqual({ API_TOKEN: "x" });
    const run = { ...action({}), kind: "run", env: { LD_PRELOAD: "x" } } as unknown as Extract<
      JobSpec,
      { kind: "run" }
    >;
    expect(processOf(run, "/home/me", {}).env).toEqual({ LD_PRELOAD: "x" });
  });
});

describe("the session endpoint", () => {
  it.each([-1, 0])(
    "handles Bun send status %i without skipping a frame or sending a false exit",
    async (status) => {
      const { jobs } = endpoint(() => new Error("unused"));
      const frames: SessionFrame[] = [];
      const logs: string[] = [];
      let closed = 0;
      const socket = {
        data: { passId: PASS },
        sendText: () => 1,
        getBufferedAmount: () => 10,
        sendBinary: (raw: Uint8Array) => {
          const frame = decodeFrame(raw);
          frames.push(frame);
          return frame.channel === "stdout" ? status : 1;
        },
        ping: (mark: string) => {
          expect([frames.at(-1)?.channel, closed]).toEqual(["exit", 0]);
          queueMicrotask(() => session.heard(mark));
          return 1;
        },
        close: (code: number) => {
          closed = code;
        },
      } as unknown as ConstructorParameters<typeof Session>[0];
      const session = new Session(
        socket,
        {
          jobs,
          host: new PluginHost([demo]),
          home: tempFolder(),
          log: (line) => logs.push(line),
          env: { KITSHN_SESSION_DIAGNOSTICS: "1" },
          redeem: async () => ({
            jobId: J("send"),
            spec: { kind: "op", op: "demo.tail", cardId: C("test"), caller: owner, input: {} },
          }),
        },
        () => {},
      );
      const proof = await proveSession(await newSessionKey(), {
        passId: PASS,
        jobId: "j",
        placeId: "m1",
        nonce: session.nonce,
      });
      session.message(JSON.stringify(proof));
      await until(() => frames.some((f) => f.channel === "stdout"), "first write");
      expect(frames.some((f) => f.channel === "exit")).toBe(false);
      if (status === -1) {
        expect(closed).toBe(0);
        session.drain();
        await until(() => closed === 1000, "exit after drain");
        expect(frames.at(-1)).toMatchObject({ channel: "exit", code: 0 });
      } else expect(closed).toBe(1011);
      expect(frames.filter((f) => f.channel === "stdout")).toHaveLength(1);
      expect(JSON.parse(logs[0]!)).toMatchObject({
        side: "daemon",
        backpressure: status === -1 ? 1 : 0,
        dropped: status === 0 ? 1 : 0,
        closeCode: closed,
      });
    },
  );

  it.each([1, 2])(
    "compares %i concurrent echo streams and both endpoint counts across the credit windows",
    async (count) => {
      const echo = createServer((socket) => socket.pipe(socket));
      await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => void echo.close());
      const tcp = (echo.address() as { port: number }).port;
      const logs: string[] = [];
      const { port } = endpoint(
        () => ({ jobId: J("echo"), spec: { kind: "forward", ports: [tcp] } }),
        undefined,
        undefined,
        logs,
      );
      const key = await sessionKey();
      const session = await ClientSession.open(
        {
          jobId: J("echo"),
          placeId: C("box"),
          pass: PASS,
          direct: `ws://127.0.0.1:${port}/session?pass=${PASS}`,
        },
        key,
        { kind: "direct", headers: {} },
        undefined,
        undefined,
        (line) => logs.push(line),
      );
      const size = 2 * STREAM_WINDOW_BYTES + 13;
      await Promise.all(
        Array.from({ length: count }, async (_, index) => {
          const stream = session.nextStream();
          const data = Buffer.alloc(size, index + 8);
          const checksum = createHash("sha256");
          const end = Promise.withResolvers<void>();
          session.on(stream, (frame) => {
            if (frame.channel === "stdout") {
              checksum.update(frame.bytes);
              session.grant(stream, frame.bytes.length);
            }
            if (frame.channel === "close") end.resolve();
          });
          session.send({ channel: "dial", stream, port: tcp });
          session.grant(stream, STREAM_WINDOW_EXTRA);
          await session.write(stream, data);
          session.send({ channel: "close", stream });
          await end.promise;
          expect(checksum.digest("hex")).toBe(createHash("sha256").update(data).digest("hex"));
        }),
      );
      session.close(1000, "private reason");
      await session.ended;
      await until(() => logs.length === 2, "client and daemon close records");
      for (const line of logs) {
        expect(line).not.toContain("private reason");
        expect(line).not.toContain(PASS);
        expect(JSON.parse(line)).toMatchObject({
          streams: count,
          receivedBytes: count * size,
          sentBytes: count * size,
          closeCode: 1000,
          reason: "ended",
          startUtc: expect.stringMatching(/Z$/),
          endUtc: expect.stringMatching(/Z$/),
        });
      }
      expect(JSON.parse(logs.find((line) => line.includes('"client"'))!).creditWaits).toBeGreaterThan(0);
    },
    SHIM.timeout,
  );

  it.skipIf(process.platform === "win32")(
    "runs only explicit shell lines and stops a timed out CLI Session in the shim",
    async () => {
      const grants = new Map<string, Redeemed>();
      const { port, reports } = endpoint(({ passId }) => grants.get(passId) ?? new Error("unknown Pass"));
      const ways = new Set<Socket>();
      const way = createServer((near) => {
        const far = connect(port, "127.0.0.1");
        for (const socket of [near, far]) ways.add(socket.on("error", () => {}));
        near.pipe(far).pipe(near);
      }).listen(0, "127.0.0.1");
      await once(way, "listening");
      onTestFinished(() => void way.close());
      const api = await fakeKitshn((call) => {
        if (call.path === "/op/state.read")
          return answer({ places: [{ placeId: "box", name: "box", os: process.platform }] });
        const { argv } = call.input as { argv: string[] };
        const pass = newPassId();
        const jobId = J("run" + grants.size);
        grants.set(pass, {
          jobId,
          spec: { kind: "run", argv, cwd: null, env: {}, tty: false, stdin: false },
        });
        return answer({
          kind: "session",
          pass,
          placeId: "box",
          jobId,
          direct: `ws://127.0.0.1:${(way.address() as AddressInfo).port}/session?pass=${pass}`,
          relay: "",
        });
      });
      onTestFinished(() => api.close());
      const lines: string[] = [];
      const cli = (...args: string[]) =>
        runCli(["run", "box", "-n", ...args], {
          env: { KITSHN_SERVER: api.url, KITSHN_TOKEN: "id:secret" },
          cwd: tempFolder(),
          out: (line) => lines.push(line),
          err: (line) => lines.push(line),
          write: (chunk) => void lines.push(Buffer.from(chunk).toString()),
        });
      const line = "printf a; printf b";
      expect(await cli("--", line)).toBe(127);
      expect(lines[0]).toContain("kitshn run box --sh 'printf a; printf b'");
      expect(grants.size).toBe(1);
      lines.length = 0;
      expect(await cli("--sh", line)).toBe(0);
      expect(lines.join("")).toBe("ab");
      expect(await cli("--timeout", "0.5", "--", "sleep", "30")).toBe(255);
      // The way breaks in the middle of the output.
      lines.length = 0;
      const broken = cli("--sh", "printf 12345; sleep 30");
      await until(() => lines.includes("12345"), "the first output", SHIM.waitMs);
      for (const socket of ways) socket.destroy();
      expect(await broken).toBe(255);
      expect(lines.at(-1)).toContain("Its output is not complete: 5 bytes arrived.");
      await until(
        () => reports.some((r) => r.jobId === "run2" && r.event.kind === "exit" && r.event.signal === "TERM"),
        "timeout stops the Job",
        SHIM.waitMs,
      );
    },
    SHIM.timeout,
  );

  it(
    "copies regular files in all directions across real Sessions, and rechecks access on retry",
    async () => {
      const grants = new Map<string, Redeemed>();
      const records: string[] = [];
      const { port, redeems } = endpoint(
        ({ passId }) => grants.get(passId) ?? new Error("unknown Pass"),
        undefined,
        undefined,
        records,
      );
      const dir = tempFolder();
      const bytes = Buffer.alloc(2 * STREAM_WINDOW_BYTES + 19, 43);
      writeFileSync(join(dir, "payload.bin"), bytes);
      let revoked = false;
      const api = await fakeKitshn((call) => {
        if (call.path === "/op/state.read")
          return answer({
            places: [
              { placeId: "box", name: "box" },
              { placeId: "target", name: "target" },
            ],
          });
        if (revoked) return refuse("access withdrawn");
        const input = call.input as { argv: string[]; cardId: string };
        const pass = newPassId();
        const jobId = J("cp" + grants.size);
        grants.set(pass, {
          jobId,
          spec: { kind: "run", argv: input.argv, cwd: null, env: {}, tty: false, stdin: true },
        });
        return answer({
          kind: "session",
          pass,
          placeId: input.cardId,
          jobId,
          direct: `ws://127.0.0.1:${port}/session?pass=${pass}`,
          relay: "",
        });
      });
      onTestFinished(() => api.close());
      const logs: string[] = [];
      const copy = (from: string, to: string) =>
        runCli(["cp", from, to], {
          env: { KITSHN_SERVER: api.url, KITSHN_TOKEN: "id:secret", KITSHN_SESSION_DIAGNOSTICS: "1" },
          cwd: dir,
          out: () => {},
          err: (line) => logs.push(line),
          write: () => {},
        });
      const remote = join(dir, "remote");
      const target = join(dir, "target");
      for (const [from, to, file] of [
        ["payload.bin", "box:" + remote + "/", join(remote, "payload.bin")],
        ["box:" + join(remote, "payload.bin"), "target:" + join(target, "new.bin"), join(target, "new.bin")],
        ["target:" + join(target, "new.bin"), "out/", join(dir, "out", "new.bin")],
      ] as const) {
        const result = await copy(from, to);
        expect(result, logs.join("\n")).toBe(0);
        expect(readFileSync(file).equals(bytes)).toBe(true);
      }
      expect(redeems).toHaveLength(4);
      await until(() => records.length === 4, "file sink diagnostics");
      expect(JSON.parse(records[0]!)).toMatchObject({
        side: "daemon",
        streams: 1,
        exitCode: 0,
        closeCode: 1000,
      });
      expect(JSON.parse(records[0]!).receivedBytes).toBeGreaterThan(bytes.length);
      expect(JSON.parse(records[0]!).maxQueuedBytes).toBeGreaterThan(0);
      expect(records.join(" ")).not.toContain(dir);
      expect(logs.join(" ")).not.toContain("id:secret");
      revoked = true;
      expect(await copy("payload.bin", "box:" + remote)).not.toBe(0);
      expect(redeems).toHaveLength(4);
      expect(logs.join(" ")).toContain("access withdrawn");
    },
    SHIM.timeout,
  );

  it("defers a single update through the last credited byte and exit, then refuses new upgrades until release", async () => {
    const { server, port, redeems } = endpoint(() => ({
      jobId: J("transfer"),
      spec: { kind: "op", op: "demo.count", cardId: C("box"), caller: owner, input: {} },
    }));
    const c = await client(port);
    await c.ready();
    const logs: string[] = [];
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const hub = new UpdateHub(files, (line) => logs.push(line), server);
    const chunk = new Uint8Array(INITIAL_CREDIT_BYTES);
    c.send({ channel: "stdin", stream: 0, bytes: chunk });
    let installs = 0;
    const command = {
      kind: "update",
      version: "bbbbbbbbbbbb",
      sums: { "kitshn-linux-x64.gz": "a" },
    } as const;
    const jobs = {
      run: async (given: unknown) => {
        // The checksums wait with it.
        expect(given).toEqual(command);
        expect(hub.admission().reserveUpdate()).toBe(true);
        installs++;
        return { ok: true, output: "" };
      },
    };
    for (let i = 0; i < 2; i++) hub.enqueue(jobs, 100, command);
    expect(logs).toEqual([expect.stringContaining("1 active Session")]);
    await until(() => c.frames.some((frame) => frame.channel === "credit"), "window");
    for (let i = 0; i < 10; i++) c.send({ channel: "stdin", stream: 0, bytes: chunk });
    expect(installs).toBe(0);
    c.send({ channel: "close", stream: 0 });
    expect((await c.ended).code).toBe(1000);
    expect(c.text("stdout")).toBe(`${chunk.length * 11}\n`);
    expect(c.frames.at(-1)).toMatchObject({ channel: "exit", code: 0 });
    await until(() => installs === 1, "one update");
    const probe = () => fetch(`http://127.0.0.1:${port}/session?pass=${PASS}`);
    expect((await probe()).status).toBe(503);
    expect(redeems).toHaveLength(1);
    server.releaseUpdate();
    expect((await probe()).status).toBe(426);
  });

  it("says what an update waits for, and since when, also after a newer release took its place", async () => {
    let spec: JobSpec = { kind: "forward", ports: [80] };
    let id = "shell";
    const { server, jobs, port } = endpoint(() => ({ jobId: J(id), spec }));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const hub = new UpdateHub(files, () => {}, server);
    const shell = await client(port);
    await shell.ready();
    // Something is open, and no update waits for it.
    expect(hub.waits()).toBeNull();
    const runner = { run: async () => ({ ok: true, output: "" }) };
    const asked = Date.now();
    hub.enqueue(runner, 1, { kind: "update", version: "aaaaaaaaaaaa" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    hub.enqueue(runner, 2, { kind: "update", version: "bbbbbbbbbbbb" });
    const first = hub.waits(asked + 60_000)!;
    expect(first).toMatchObject({ count: 1, open: [{ jobId: "shell" }] });
    expect(first.waitedMs).toBeGreaterThan(60_000 - 15);

    // A Session that only follows a Job says so. The Job goes on without it.
    id = "train";
    spec = { kind: "attach", jobId: J("train") };
    const handle = { attach: () => {}, detach: () => {}, running: true } as unknown as JobHandle;
    vi.spyOn(jobs, "get").mockReturnValue(handle);
    const viewer = await client(port);
    await viewer.ready();
    expect(hub.waits()).toMatchObject({
      count: 2,
      open: [{ jobId: "shell" }, { jobId: "train", follows: true }],
    });

    const exec = execPort(jobs, server, { home: "/" });
    exec.closeSessions([J("shell")], UPDATE_REASON);
    expect(await shell.ended).toEqual({ code: SESSION_CLOSE.update, reason: UPDATE_REASON });
    exec.closeSessions([J("train")], "revoked");
    expect((await viewer.ended).code).toBe(SESSION_CLOSE.revoked);
    await until(() => hub.waits() === null, "the update ran");
  });

  it("still waits after 25 hours, and runs once what is open closes for the update", async () => {
    const { server, jobs, port } = endpoint(() => ({
      jobId: J("shell"),
      spec: { kind: "forward", ports: [80] },
    }));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const logs: string[] = [];
    const hub = new UpdateHub(files, (line) => logs.push(line), server);
    const shell = await client(port);
    await shell.ready();
    const day = 24 * 60 * 60_000;
    // A timer of a day or more ends at once, so 25 hours pass here.
    const later = globalThis.setTimeout;
    const clock = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        later(run, (ms ?? 0) >= day ? 0 : ms)) as typeof setTimeout);
    let installs = 0;
    const runner = {
      run: async () => {
        installs++;
        return { ok: false, output: "The download failed." };
      },
    };
    hub.enqueue(runner, 1, { kind: "update", version: "aaaaaaaaaaaa" });
    clock.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hub.waits(Date.now() + 25 * 60 * 60_000)).toMatchObject({ count: 1, open: [{ jobId: "shell" }] });
    expect(installs).toBe(0);

    execPort(jobs, server, { home: "/" }).closeSessions([J("shell")], UPDATE_REASON);
    await shell.ended;
    await until(() => installs === 1, "the update ran");
    // It failed for another reason, so nothing waits any more, also while something is open again.
    await until(() => hub.waits() === null, "the end of the attempt");
    const next = await client(port);
    await next.ready();
    expect(hub.waits()).toBeNull();
  });

  /** What the hub sends to kitshn. */
  const listener = () => {
    const sent: object[] = [];
    const sendJobMessage = (message: object) => sent.push(message) > 0;
    return { sent, connection: { sendJobMessage } as unknown as Connection };
  };

  it("goes back to its wait when something opens during the download, and other jobs run meanwhile", async () => {
    const { server, port } = endpoint(() => ({ jobId: J("late"), spec: { kind: "forward", ports: [80] } }));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const hub = new UpdateHub(files, () => {}, server);
    const { sent, connection } = listener();
    hub.attach(connection);
    let late: Awaited<ReturnType<typeof client>> | undefined;
    let downloads = 0;
    const update = {
      run: async () => {
        const gate = hub.admission();
        downloads++;
        if (downloads === 1) {
          late = await client(port);
          await late.ready();
        }
        return { ok: gate.reserveUpdate(), output: "" };
      },
    };
    hub.enqueue(update, 1, { kind: "update", version: "aaaaaaaaaaaa" });
    await until(() => downloads === 1 && server.size === 1, "the first download");
    let backups = 0;
    const backup = { run: async () => ({ ok: ++backups > 0, output: "" }) };
    hub.enqueue(backup, 2, { kind: "backup" } as unknown as JobCommand);
    await until(() => backups === 1, "another job");
    expect(hub.waits()).toMatchObject({ count: 1, open: [{ jobId: "late" }] });
    expect(downloads).toBe(1);
    late!.ws.close();
    await until(() => hub.waits() === null, "the update");
    expect(downloads).toBe(2);
    // kitshn hears no failure of the first try.
    expect(sent).toMatchObject([
      { type: "jobProgress", id: 1 },
      { type: "jobResult", id: 2, result: { ok: true } },
      { type: "jobResult", id: 1, result: { ok: true } },
    ]);
  });

  it("waits until the last update is confirmed, while other jobs run, and takes only the newest release", async () => {
    const { server } = endpoint(() => new Error("unused"));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const confirmed = Promise.withResolvers<void>();
    const hub = new UpdateHub(files, () => {}, server, confirmed.promise);
    const { sent, connection } = listener();
    hub.attach(connection);
    const ran: string[] = [];
    const run = async (command: JobCommand) => {
      ran.push(command.kind === "update" ? command.version : command.kind);
      return { ok: true, output: "" };
    };
    hub.enqueue({ run }, 1, { kind: "update", version: "aaaaaaaaaaaa" });
    hub.enqueue({ run }, 2, { kind: "backup" } as unknown as JobCommand);
    await until(() => ran.length === 1, "another job");
    hub.enqueue({ run }, 3, { kind: "update", version: "bbbbbbbbbbbb" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toEqual(["backup"]);
    expect(hub.waits()).toMatchObject({ count: 0 });
    confirmed.resolve();
    await until(() => hub.waits() === null, "the newest update");
    expect(ran).toEqual(["backup", "bbbbbbbbbbbb"]);
    expect(sent).toMatchObject([
      { type: "jobProgress", id: 1 },
      { type: "jobResult", id: 2, result: { ok: true } },
      { type: "jobProgress", id: 3 },
      { type: "jobResult", id: 1, result: { ok: false } },
      { type: "jobResult", id: 3, result: { ok: true } },
    ]);
  });

  it("says at once that it has an update, and again on each new connection until the update ends", async () => {
    const { server, port } = endpoint(() => ({ jobId: J("open"), spec: { kind: "forward", ports: [80] } }));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const hub = new UpdateHub(files, () => {}, server);
    const open = await client(port);
    await open.ready();
    const [first, second, third] = [listener(), listener(), listener()];
    hub.attach(first.connection);
    expect(first.sent).toEqual([]);
    const update = { run: async () => ({ ok: true, output: "" }) };
    hub.enqueue(update, 7, { kind: "update", version: "aaaaaaaaaaaa" });
    const has = { type: "jobProgress", id: 7, chunk: "", updateVersion: "aaaaaaaaaaaa" };
    expect(first.sent).toEqual([has]);
    hub.attach(second.connection);
    // A connection that repeats its reports attaches again.
    hub.attach(second.connection);
    expect(second.sent).toEqual([has]);
    open.ws.close();
    await until(() => hub.waits() === null, "the update");
    hub.attach(third.connection);
    expect(third.sent).toEqual([]);
  });

  it("an update waits for the run of an event, and names its Job", async () => {
    const { server } = endpoint(() => new Error("unused"));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const hub = new UpdateHub(files, () => {}, server);
    const run = server.openRun()!;
    let asked = 0;
    run.started(J("d1_1"), () => asked++);
    const reserved = Promise.withResolvers<boolean>();
    const update = {
      run: async () => {
        reserved.resolve(hub.admission().reserveUpdate());
        return { ok: true, output: "" };
      },
    };
    hub.enqueue(update, 7, { kind: "update", version: "aaaaaaaaaaaa" });
    expect(hub.waits()).toMatchObject({ count: 1, open: [{ jobId: "d1_1" }] });
    expect(server.reserveUpdate()).toBe(false);
    // "Update now" makes the run ask kitshn, which canceled it. Closing the Sessions of somebody else leaves it alone.
    expect(server.close(["other"], 1000, "x")).toBe(0);
    expect(server.close(["d1_1"], 1000, "x")).toBe(1);
    expect(asked).toBe(1);
    run.ended();
    expect(await reserved.promise).toBe(true);
    // From here on the daemon starts no new run, until the update fails.
    expect(server.openRun()).toBeNull();
    server.releaseUpdate();
    expect(server.openRun()).not.toBeNull();
  });

  it("a superseded download cannot reserve the idle server or erase its replacement", async () => {
    const { server } = endpoint(() => new Error("unused"));
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const hub = new UpdateHub(files, () => {}, server);
    const downloaded = Promise.withResolvers<void>();
    const reserved: boolean[] = [];
    const first = Promise.withResolvers<void>();
    hub.enqueue(
      {
        run: async () => {
          const gate = hub.admission();
          first.resolve();
          await downloaded.promise;
          reserved.push(gate.reserveUpdate());
          return { ok: false, output: "superseded" };
        },
      },
      1,
      { kind: "update", version: "aaaaaaaaaaaa" },
    );
    await first.promise;
    hub.enqueue(
      {
        run: async () => {
          const waiting = () =>
            JSON.parse(readFileSync(join(files.folder, "waiting-update.json"), "utf8")).id;
          expect(waiting()).toBe(2);
          const gate = hub.admission();
          reserved.push(gate.reserveUpdate());
          // Until the way back is there, a restart has to find it, else kitshn never sends it again.
          expect(waiting()).toBe(2);
          gate.installed();
          return { ok: true, output: "installed" };
        },
      },
      2,
      { kind: "update", version: "bbbbbbbbbbbb" },
    );
    downloaded.resolve();
    await until(() => reserved.length === 2, "both attempts");
    expect(reserved).toEqual([false, true]);
    expect(readdirSync(files.folder)).not.toContain("waiting-update.json");
  });

  it("cancels a deferred attempt on stop and reports it after restart without installing it", async () => {
    const { server, port } = endpoint(() => ({ jobId: J("busy"), spec: { kind: "forward", ports: [80] } }));
    const c = await client(port);
    await c.ready();
    const files = recoveryFiles(tempFolder(), { server: "https://example.com", machineId: "test" });
    const logs: string[] = [];
    const hub = new UpdateHub(files, (line) => logs.push(line), server);
    let installs = 0;
    hub.enqueue(
      {
        run: async () => {
          installs++;
          return { ok: true, output: "" };
        },
      },
      100,
      { kind: "update", version: "bbbbbbbbbbbb" },
    );
    expect(server.size).toBe(1);
    const waiting = server.waitForIdle();
    server.stop();
    expect(await waiting).toBe(false);
    await c.ended;
    const recovered = new UpdateHub(files, (line) => logs.push(line), server);
    expect(logs.at(-1)).toContain("restarted while waiting");
    expect(JSON.parse(readFileSync(files.results, "utf8"))).toMatchObject([
      { id: 100, updateVersion: "bbbbbbbbbbbb", result: { ok: false } },
    ]);
    recovered.acknowledge(100);
    expect(readdirSync(files.folder)).not.toContain("waiting-update.json");
    expect(installs).toBe(0);
  });
  it("confirms only this connection while the lease is valid without redeeming a Pass", async () => {
    let fresh = true;
    const { port, redeems, reports } = endpoint(
      () => new Error("never"),
      undefined,
      () => fresh,
    );
    const { probeSession } = await import("@kitshn/core/client");
    const url = new URL("http://127.0.0.1:" + port + "/session");
    const check = (generation = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee") =>
      probeSession(fetch, url, {}, generation);
    expect(await check()).toEqual({ outcome: "reached", http: 204 });
    expect(await check(crypto.randomUUID())).toEqual({ outcome: "unknown", http: 404 });
    fresh = false;
    expect(await check()).toEqual({ outcome: "refused", http: 403 });
    expect(redeems).toEqual([]);
    expect(reports).toEqual([]);
  });
  it("gives a large answer to whoever got past Access, and tells it from every other answer", async () => {
    const { port } = endpoint(() => new Error("never"));
    const token = { clientId: "id", clientSecret: "secret" };
    expect(await largePasses(`http://127.0.0.1:${port}`, token, 5000)).toBe("yes");
    let answer = async () => new Response("log in", { status: 302 });
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer() });
    onTestFinished(() => void other.stop(true));
    const look = () => largePasses(`http://127.0.0.1:${other.port}`, token, 200);
    expect(await look()).toBe("unsure");
    answer = async () => new Response(null, { status: 530 });
    expect(await look()).toBe("no");
    // The head and the first bytes come, and the rest gets lost.
    answer = async () =>
      new Response(new ReadableStream({ start: (stream) => stream.enqueue(new Uint8Array(1000)) }));
    expect(await look()).toBe("no");
  });

  it("answers 401 and redeems nothing for a request with no Pass", async () => {
    const { port, redeems } = endpoint(() => new Error("never"));
    for (const path of ["/session", "/session?pass=short", "/session?pass="]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(response.status, path).toBe(401);
    }
    expect((await fetch(`http://127.0.0.1:${port}/other?pass=${PASS}`)).status).toBe(404);
    expect(redeems).toEqual([]);
  });

  it("persists a failed exit if a redeemed Action has no service context", async () => {
    const { port, jobs, reports } = endpoint(() => ({
      jobId: J("missing"),
      spec: {
        kind: "action",
        service: null,
        supervised: true,
        cardId: C("web"),
        argv: ["true"],
        cwd: null,
        env: {},
        tty: false,
        stdin: false,
      },
    }));
    const c = await client(port);
    await c.ended;
    expect(c.frames).toContainEqual(
      expect.objectContaining({ channel: "exit", error: expect.stringContaining("Deploy the service") }),
    );
    const failure = { jobId: "missing", event: { kind: "exit", code: null, signal: null } };
    expect(reports).toEqual([failure]);
    jobs.flushReports();
    expect(reports).toEqual([failure, failure]);
  });

  const unstarted: readonly JobSpec[] = [
    run("true"),
    { kind: "op", op: "demo.tail", cardId: C("app"), caller: owner, input: {} },
    { kind: "ssh", ports: [22] },
  ];
  it.each(unstarted)(
    "ends a redeemed $kind Job when the client disconnects before the reply",
    async (spec) => {
      const reply = Promise.withResolvers<Redeemed>();
      const { port, redeems, reports } = endpoint(() => reply.promise);
      const c = await client(port);
      await until(() => redeems.length === 1, "redeem started");
      c.ws.close();
      await c.ended;
      reply.resolve({ jobId: J("closed"), spec });
      await until(() => reports.length > 0, "failed exit");
      expect(reports).toEqual([{ jobId: "closed", event: { kind: "exit", code: null, signal: null } }]);
    },
  );

  it("reports one failed exit when the shim cannot launch", async () => {
    const { port, reports, jobs } = endpoint(() => ({ jobId: J("spawn"), spec: run("true") }));
    jobs.start = async () => {
      throw new Error("Cannot start shim");
    };
    const c = await client(port);
    await c.ended;
    expect(reports).toEqual([{ jobId: "spawn", event: { kind: "exit", code: null, signal: null } }]);
  });

  it("leaves a running Job alone when the client that attaches to it disconnects before the reply", async () => {
    const reply = Promise.withResolvers<Redeemed>();
    const { port, server, redeems, reports } = endpoint(() => reply.promise);
    const c = await client(port);
    await until(() => redeems.length === 1, "redeem started");
    c.ws.close();
    await until(() => server.size === 0, "the Session to go");
    reply.resolve({ jobId: J("train"), spec: { kind: "attach", jobId: J("train") } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reports).toEqual([]);
  });

  it.each(unstarted)("opens no $kind Session when the lease ends during Pass redemption", async (spec) => {
    let fresh = true;
    const { port, reports } = endpoint(
      () => {
        fresh = false;
        return { jobId: J("late"), spec };
      },
      undefined,
      () => fresh,
    );
    const c = await client(port);
    expect((await c.ended).code).toBe(SESSION_CLOSE.lease);
    expect(reports).toMatchObject([{ jobId: "late", event: { kind: "exit", code: null } }]);
    expect(c.texts).not.toContain('{"type":"ready"}');
  });

  it("closes with 4401 and starts nothing when kitshn refuses the Pass", async () => {
    const { port, redeems, reports } = endpoint(() => new Error("the Pass was used"));
    const c = await client(port);
    await until(() => c.closed() !== null, "the close");
    expect(c.closed()).toEqual({ code: SESSION_CLOSE.pass, reason: "the Pass was used" });
    expect(redeems).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "redeems with the nonce and the proof, then runs the spec and sends its real exit",
    async () => {
      const { port, redeems, reports } = endpoint(() => ({ jobId: J("j1"), spec: run("printf hi; exit 5") }));
      const c = await client(port);
      expect((await c.ended).code).toBe(SESSION_CLOSE.ended);
      const nonce = parseHandshake(c.texts[0]!, "nonce")!.nonce;
      expect(redeems[0]).toMatchObject({ passId: PASS, nonce, proof: { jwk: { kty: "EC", crv: "P-256" } } });
      expect(c.text("stdout")).toBe("hi");
      expect(c.frames.at(-1)).toEqual({ channel: "exit", stream: 0, code: 5, signal: null });
      await until(() => reports.length === 2, "the reports");
      expect(reports.map((report) => report.event.kind)).toEqual(["start", "exit"]);
    },
    SHIM.timeout,
  );

  it.skipIf(process.platform === "win32")(
    "sends no more output than the credit of the client, and more after each grant",
    async () => {
      const { port } = endpoint(() => ({ jobId: J("big"), spec: run("head -c 200000 /dev/zero") }));
      const c = await client(port, { credit: false });
      const received = () =>
        c.frames
          .filter((frame) => frame.channel === "stdout")
          .reduce((sum, frame) => sum + (frame as { bytes: Uint8Array }).bytes.byteLength, 0);
      await until(() => received() === INITIAL_CREDIT_BYTES, "the first window", SHIM.waitMs);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(received()).toBe(INITIAL_CREDIT_BYTES);
      c.send({ channel: "credit", stream: 0, bytes: 1000 });
      await until(() => received() === INITIAL_CREDIT_BYTES + 1000, "one grant");
      c.send({ channel: "credit", stream: 0, bytes: 200_000 });
      await c.ended;
      expect(received()).toBe(200_000);
    },
    SHIM.timeout,
  );

  it.skipIf(process.platform === "win32")(
    "widens the stdin window of a process to STREAM_WINDOW_BYTES at the first stdin, never before it",
    async () => {
      const { port } = endpoint(() => ({ jobId: J("wide"), spec: run("wc -c", true) }));
      const c = await client(port);
      await c.ready();
      // An older CLI drops a credit of a stream that it does not read yet, so none comes before stdin.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(c.frames.filter((frame) => frame.channel === "credit")).toEqual([]);
      // The first frame takes one byte of the first window and opens the rest, so the whole window fits at once, in
      // a frame longer than the shim socket takes.
      c.send({ channel: "stdin", stream: 0, bytes: new Uint8Array(1) });
      c.send({ channel: "stdin", stream: 0, bytes: new Uint8Array(STREAM_WINDOW_BYTES - 1) });
      c.send({ channel: "close", stream: 0 });
      await c.ended;
      expect(c.frames.find((frame) => frame.channel === "credit")).toEqual({
        channel: "credit",
        stream: 0,
        bytes: STREAM_WINDOW_EXTRA,
      });
      expect(c.text("stdout").trim()).toBe(String(STREAM_WINDOW_BYTES));
      expect(c.frames.find((frame) => frame.channel === "exit")).toMatchObject({ code: 0 });
    },
    SHIM.timeout,
  );

  it.skipIf(process.platform === "win32")(
    "closes with 4400 when the client sends more stdin than its credit",
    async () => {
      const { port } = endpoint(() => ({ jobId: J("cat"), spec: run("cat", true) }));
      const c = await client(port);
      await c.ready();
      c.send({ channel: "stdin", stream: 0, bytes: new Uint8Array(INITIAL_CREDIT_BYTES + 1) });
      await until(() => c.closed() !== null, "the close");
      expect(c.closed()?.code).toBe(SESSION_CLOSE.protocol);
    },
  );

  it.skipIf(process.platform === "win32")(
    "closes the Sessions of a revoked Job with 4403 and stops the process that one started",
    async () => {
      const { port, server, jobs } = endpoint(() => ({ jobId: J("rev"), spec: run("sleep 30") }));
      const c = await client(port);
      await c.ready();
      await until(() => jobs.get(J("rev")) !== null, "the process", SHIM.waitMs);
      const handle = jobs.get(J("rev"))!;
      expect(server.close([J("rev")], SESSION_CLOSE.revoked, "the Wire went")).toBe(1);
      await until(() => c.closed() !== null, "the close");
      expect(c.closed()).toEqual({ code: SESSION_CLOSE.revoked, reason: "the Wire went" });
      expect(await handle.ended).toMatchObject({ signal: "TERM" });
    },
    SHIM.timeout,
  );

  it("dials only the ports of the spec, and carries bytes both ways on each stream", async () => {
    let ended = 0;
    const echo = createServer((socket) => {
      socket.pipe(socket);
      socket.on("close", () => (ended += 1));
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void echo.close());
    const echoPort = (echo.address() as { port: number }).port;
    const { port, reports } = endpoint(() => ({
      jobId: J("fwd"),
      spec: { kind: "forward", ports: [echoPort] },
    }));
    const c = await client(port);
    await c.ready();
    c.send({ channel: "dial", stream: 1, port: echoPort });
    c.send({ channel: "stdin", stream: 1, bytes: new TextEncoder().encode("ping") });
    await until(() => c.text("stdout", 1) === "ping", "the echo");
    // The daemon opened the window of the new stream before it took any of it.
    expect(c.frames.find((frame) => frame.channel === "credit")).toEqual({
      channel: "credit",
      stream: 1,
      bytes: STREAM_WINDOW_EXTRA,
    });
    // The close of the client ends its direction; the echo ends too, and the daemon says so.
    c.send({ channel: "close", stream: 1 });
    await until(() => ended === 1, "the end of the TCP connection");
    await until(() => c.frames.some((frame) => frame.channel === "close" && frame.stream === 1), "the close");
    c.send({ channel: "dial", stream: 2, port: echoPort === 1 ? 2 : 1 });
    await until(
      () => c.frames.some((frame) => frame.channel === "close" && frame.stream === 2),
      "the refusal",
    );
    expect(c.frames.find((frame) => frame.channel === "exit" && frame.stream === 2)).toMatchObject({
      error: expect.stringContaining("is not part of this Session"),
    });
    c.ws.close();
    await until(() => reports.length === 2, "the Job of the Session");
    expect(reports).toEqual([
      { jobId: "fwd", event: { kind: "start" } },
      { jobId: "fwd", event: { kind: "exit", code: 0, signal: null } },
    ]);
  });

  it("half-closes a stream: an upload ends with close and its answer still comes back", async () => {
    // A server that answers only after the whole upload, as `tar` and `ssh` hosts do.
    const sizes = createServer((socket) => {
      let size = 0;
      socket.on("data", (chunk) => (size += chunk.byteLength));
      socket.on("end", () => socket.end(`got ${size}`));
    });
    await new Promise<void>((resolve) => sizes.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void sizes.close());
    const port = (sizes.address() as { port: number }).port;
    const session = endpoint(() => ({ jobId: J("up"), spec: { kind: "forward", ports: [port] } }));
    const c = await client(session.port);
    await c.ready();
    c.send({ channel: "dial", stream: 1, port });
    c.send({ channel: "stdin", stream: 1, bytes: new TextEncoder().encode("abc") });
    c.send({ channel: "stdin", stream: 1, bytes: new TextEncoder().encode("def") });
    c.send({ channel: "close", stream: 1 });
    await until(() => c.frames.some((frame) => frame.channel === "close" && frame.stream === 1), "the close");
    expect(c.text("stdout", 1)).toBe("got 6");
    expect(c.frames.some((frame) => frame.channel === "exit")).toBe(false);
  });

  it("ends a stream whose port fails with exit, its error and close, and keeps the Session", async () => {
    // Nobody gets this port by chance. One that was free a moment ago can go to another test.
    const port = 1;
    const session = endpoint(() => ({ jobId: J("refused"), spec: { kind: "forward", ports: [port] } }));
    const c = await client(session.port);
    await c.ready();
    c.send({ channel: "dial", stream: 1, port });
    await until(() => c.frames.some((frame) => frame.channel === "close" && frame.stream === 1), "the close");
    const frames = c.frames.filter((frame) => frame.stream === 1);
    expect(frames).toEqual([
      { channel: "credit", stream: 1, bytes: STREAM_WINDOW_EXTRA },
      {
        channel: "exit",
        stream: 1,
        code: null,
        signal: null,
        error: expect.stringContaining(`localhost:${port}`),
      },
      { channel: "close", stream: 1 },
    ]);
    expect(c.closed()).toBeNull();
  });

  it("ends only the stream on which the client sends exit, and keeps the other streams", async () => {
    let ended = 0;
    const echo = createServer((socket) => {
      socket.pipe(socket);
      socket.on("close", () => (ended += 1));
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void echo.close());
    const port = (echo.address() as { port: number }).port;
    const session = endpoint(() => ({ jobId: J("two"), spec: { kind: "forward", ports: [port] } }));
    const c = await client(session.port);
    await c.ready();
    const ping = (stream: number, text: string) =>
      c.send({ channel: "stdin", stream, bytes: new TextEncoder().encode(text) });
    c.send({ channel: "dial", stream: 1, port });
    c.send({ channel: "dial", stream: 2, port });
    ping(1, "one");
    await until(() => c.text("stdout", 1) === "one", "the echo on stream 1");
    // The local socket of the client on stream 1 failed.
    c.send({ channel: "exit", stream: 1, code: null, signal: null, error: "local socket reset" });
    c.send({ channel: "close", stream: 1 });
    await until(() => ended === 1, "the end of the TCP connection of stream 1");
    const onOne = c.frames.filter((frame) => frame.stream === 1).length;
    ping(2, "two");
    await until(() => c.text("stdout", 2) === "two", "the echo on stream 2");
    expect(c.frames.filter((frame) => frame.stream === 1)).toHaveLength(onOne);
    expect(c.closed()).toBeNull();
  });

  it("keeps carrying the client's bytes after the port finished writing, and frees the stream number", async () => {
    const got: string[] = [];
    const greeter = createServer({ allowHalfOpen: true }, (socket) => {
      let text = "";
      socket.end("hello");
      socket.on("data", (chunk) => (text += chunk.toString()));
      socket.on("end", () => got.push(text));
    });
    await new Promise<void>((resolve) => greeter.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void greeter.close());
    const port = (greeter.address() as { port: number }).port;
    const session = endpoint(() => ({ jobId: J("down"), spec: { kind: "forward", ports: [port] } }));
    const c = await client(session.port);
    await c.ready();
    const closes = () => c.frames.filter((frame) => frame.channel === "close" && frame.stream === 1).length;
    c.send({ channel: "dial", stream: 1, port });
    await until(() => closes() === 1, "the close of the port");
    expect(c.text("stdout", 1)).toBe("hello");
    c.send({ channel: "stdin", stream: 1, bytes: new TextEncoder().encode("late") });
    c.send({ channel: "close", stream: 1 });
    // Both sides closed, so the number is free at once, before the old TCP connection is gone.
    c.send({ channel: "dial", stream: 1, port });
    await until(() => got.length === 1, "the upload after the close of the port");
    expect(got).toEqual(["late"]);
    await until(() => closes() === 2, "the close of the second stream");
    expect(c.text("stdout", 1)).toBe("hellohello");
    expect(c.closed()).toBeNull();
  });

  it("ends the Job of an external plugin's Session with the exit that the plugin sent", async () => {
    const host = new PluginHost([]);
    host.registerExternal({
      name: "ext",
      version: "1.0.0",
      ops: [{ name: "ext.check", mode: "session", level: "use" }],
      call: async () => null,
      openSession(_op, _context, peer) {
        queueMicrotask(() => {
          peer.send(encodeFrame({ channel: "stdout", stream: 0, bytes: new TextEncoder().encode("bad\n") }));
          peer.send(encodeFrame({ channel: "exit", stream: 0, code: 3, signal: null }));
          peer.end(null);
        });
        return { frame() {}, close() {} };
      },
    });
    const { port, reports } = endpoint(
      () => ({
        jobId: J("ext"),
        spec: { kind: "op", op: "ext.check", cardId: C("app"), caller: owner, input: {} },
      }),
      host,
    );
    const c = await client(port);
    await until(() => c.closed() !== null, "the end");
    expect(c.text("stdout")).toBe("bad\n");
    await until(() => reports.length === 2, "the reports");
    expect(reports[1]).toEqual({ jobId: "ext", event: { kind: "exit", code: 3, signal: null } });
  });

  it("runs a session op of a built-in plugin on stream 0", async () => {
    const { port } = endpoint(() => ({
      jobId: J("tail"),
      spec: { kind: "op", op: "demo.tail", cardId: C("app"), caller: owner, input: {} },
    }));
    const c = await client(port);
    await until(() => c.closed() !== null, "the end");
    expect(c.text("stdout")).toBe("line\n");
    expect(c.frames.at(-1)).toEqual({ channel: "exit", stream: 0, code: 0, signal: null });
  });

  /** Sends `bytes` on stream 0 within the credit of the daemon, then `close`. */
  async function upload(c: Awaited<ReturnType<typeof client>>, bytes: Uint8Array) {
    const granted = () =>
      c.frames.reduce((sum, frame) => sum + (frame.channel === "credit" ? frame.bytes : 0), 0);
    let sent = 0;
    while (sent < bytes.byteLength) {
      await until(() => INITIAL_CREDIT_BYTES + granted() > sent, "credit from the daemon");
      const size = Math.min(16 * 1024, INITIAL_CREDIT_BYTES + granted() - sent, bytes.byteLength - sent);
      c.send({ channel: "stdin", stream: 0, bytes: bytes.subarray(sent, sent + size) });
      sent += size;
    }
    c.send({ channel: "close", stream: 0 });
  }

  it("feeds the stdin of a built-in session op past the first credit window, and ends it at close", async () => {
    const { port } = endpoint(() => ({
      jobId: J("count"),
      spec: { kind: "op", op: "demo.count", cardId: C("app"), caller: owner, input: {} },
    }));
    const c = await client(port);
    await c.ready();
    const size = 3 * INITIAL_CREDIT_BYTES + 17;
    await upload(c, new Uint8Array(size));
    await until(() => c.closed() !== null, "the end");
    expect(c.text("stdout")).toBe(`${size}\n`);
    expect(c.frames.at(-1)).toEqual({ channel: "exit", stream: 0, code: 0, signal: null });
  });

  /** An op that takes its input, then works until the test says how it ends. */
  function slowOp(live?: true) {
    const release = Promise.withResolvers<ExitStatus>();
    const host = new PluginHost([
      {
        name: "slow",
        version: "1.0.0",
        capability: { targets: ["place"] },
        ops: {
          "slow.deploy": {
            mode: "session",
            level: "control",
            ...(live && { live }),
            async open(_context, io) {
              const say = (text: string) => io.write(new TextEncoder().encode(text), "stdout");
              for await (const _ of io.stdin);
              await say("received\n");
              const status = await release.promise;
              await say("built\n");
              return status;
            },
          },
        },
      },
    ]);
    const spec: JobSpec = { kind: "op", op: "slow.deploy", cardId: C("app"), caller: owner, input: {} };
    return { ...endpoint(() => ({ jobId: J("slow"), spec }), host), release };
  }
  const read = (jobs: Jobs) => jobs.output(J("slow"), { out: 0, err: 0 }, 1024);

  it("ends the Job of an op with the op, also when its client left, and an update waits for it", async () => {
    const { port, server, jobs, reports, release } = slowOp();
    const c = await client(port);
    await c.ready();
    c.send({ channel: "close", stream: 0 });
    await until(() => c.text("stdout") === "received\n", "the input");
    c.ws.close();
    await c.ended;
    // Time for the server to see the close.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reports).toEqual([{ jobId: "slow", event: { kind: "start" } }]);
    expect(server.open()).toEqual({ count: 1, open: [{ jobId: "slow" }] });
    expect(server.reserveUpdate()).toBe(false);
    expect(read(jobs)).toMatchObject({ out: "received\n", done: false });
    const deploy = { releaseTag: "r2" } as unknown as NonNullable<ExitStatus["deploy"]>;
    release.resolve({ code: 1, signal: null, deploy });
    await until(() => reports.length === 2, "the end of the op");
    expect(reports[1]!.event).toEqual({ kind: "exit", code: 1, signal: null, deploy });
    expect(read(jobs)).toMatchObject({ out: "received\nbuilt\n", done: true });
    expect(server.reserveUpdate()).toBe(true);
  });

  it("ends the Session of a client that answers no ping, and keeps one that only answers pings", async () => {
    const { jobs } = endpoint(() => new Error("unused"));
    let tick = () => {};
    const timers = vi.spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => {
      tick = run;
      return 0;
    }) as never);
    onTestFinished(() => timers.mockRestore());
    const closes: string[] = [];
    let pings = 0;
    const socket = {
      data: { passId: PASS },
      sendText: () => 1,
      getBufferedAmount: () => 0,
      sendBinary: () => 1,
      ping: () => ++pings,
      close: (code: number, reason: string) => closes.push(`${code} ${reason}`),
    } as unknown as ConstructorParameters<typeof Session>[0];
    const session = new Session(
      socket,
      {
        jobs,
        host: new PluginHost([demo]),
        home: tempFolder(),
        log: () => {},
        redeem: async () => ({
          jobId: J("silent"),
          spec: { kind: "op", op: "demo.count", cardId: C("app"), caller: owner, input: {} },
        }),
      },
      () => {},
    );
    const proof = { passId: PASS, jobId: "j", placeId: "m1", nonce: session.nonce };
    session.message(JSON.stringify(await proveSession(await newSessionKey(), proof)));
    await until(() => timers.mock.calls.length > 0, "ready");
    // A tab whose timers sleep: no frame, but its browser answers each ping.
    for (let i = 0; i < 10; i++) {
      tick();
      session.heard();
    }
    expect(pings).toBe(10);
    for (let i = 0; i < 3; i++) tick();
    expect(closes).toEqual([]);
    tick();
    expect(closes).toEqual(["1000 the client went silent"]);
  });

  it("closes after the last frame only with the answer to a ping after it, also when the first one got lost", async () => {
    const { jobs } = endpoint(() => new Error("unused"));
    let tick = () => {};
    const timers = vi.spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => {
      tick = run;
      return 0;
    }) as never);
    onTestFinished(() => timers.mockRestore());
    const closes: string[] = [];
    const pings: (string | undefined)[] = [];
    const socket = {
      data: { passId: PASS },
      sendText: () => 1,
      getBufferedAmount: () => 0,
      sendBinary: () => 1,
      ping: (mark?: string) => pings.push(mark),
      close: (code: number, reason: string) => closes.push(`${code} ${reason}`),
    } as unknown as ConstructorParameters<typeof Session>[0];
    const spec = { kind: "op", op: "demo.tail", cardId: C("app"), caller: owner, input: {} } as const;
    const redeem = async () => ({ jobId: J("last"), spec });
    const deps = { jobs, host: new PluginHost([demo]), home: tempFolder(), log: () => {}, redeem };
    const session = new Session(socket, deps, () => {});
    const proof = { passId: PASS, jobId: "j", placeId: "m1", nonce: session.nonce };
    session.message(JSON.stringify(await proveSession(await newSessionKey(), proof)));
    await until(() => pings.length === 1, "the end of the op");
    // The client still works on what came before: credit, and the answer to an older ping.
    session.message(encodeFrame({ channel: "credit", stream: 0, bytes: 5 }));
    session.heard("");
    expect(closes).toEqual([]);
    tick();
    expect(pings[1]).toBe(pings[0]);
    session.heard(pings[1]);
    expect(closes).toEqual(["1000 the op ended"]);
  });

  it("ends without the answer to the last ping, also when the client still sends keepalives", async () => {
    const { jobs } = endpoint(() => new Error("unused"));
    let tick = () => {};
    const timers = vi.spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => {
      tick = run;
      return 0;
    }) as never);
    onTestFinished(() => timers.mockRestore());
    const closes: string[] = [];
    let pings = 0;
    const socket = {
      data: { passId: PASS },
      sendText: () => 1,
      getBufferedAmount: () => 0,
      sendBinary: () => 1,
      ping: () => ++pings,
      close: (code: number, reason: string) => closes.push(`${code} ${reason}`),
    } as unknown as ConstructorParameters<typeof Session>[0];
    const spec = { kind: "op", op: "demo.tail", cardId: C("app"), caller: owner, input: {} } as const;
    const redeem = async () => ({ jobId: J("no-pong"), spec });
    const deps = { jobs, host: new PluginHost([demo]), home: tempFolder(), log: () => {}, redeem };
    const session = new Session(socket, deps, () => {});
    const proof = { passId: PASS, jobId: "j", placeId: "m1", nonce: session.nonce };
    session.message(JSON.stringify(await proveSession(await newSessionKey(), proof)));
    await until(() => pings === 1, "the end of the op");
    const keepalive = () => {
      tick();
      session.message(encodeFrame({ channel: "keepalive", stream: 0 }));
    };
    for (let i = 0; i < 2; i++) keepalive();
    // Credit is for bytes that arrived, so the line still carries the rest.
    session.message(encodeFrame({ channel: "credit", stream: 0, bytes: 5 }));
    for (let i = 0; i < 3; i++) keepalive();
    expect(closes).toEqual([]);
    tick();
    expect(closes).toEqual(["1000 the client went silent"]);
  });

  it("fails the Job of an op whose connection breaks as the op starts", async () => {
    const { jobs, reports } = endpoint(() => new Error("unused"));
    let gone = 0;
    const socket = {
      data: { passId: PASS },
      sendText: () => 1,
      getBufferedAmount: () => 0,
      // Bun dropped the first frame of the daemon.
      sendBinary: () => 0,
      close: () => {},
    } as unknown as ConstructorParameters<typeof Session>[0];
    const session = new Session(
      socket,
      {
        jobs,
        host: new PluginHost([demo]),
        home: tempFolder(),
        log: () => {},
        redeem: async () => ({
          jobId: J("cut"),
          spec: { kind: "op", op: "demo.count", cardId: C("app"), caller: owner, input: {} },
        }),
      },
      () => gone++,
    );
    const proof = { passId: PASS, jobId: "j", placeId: "m1", nonce: session.nonce };
    session.message(JSON.stringify(await proveSession(await newSessionKey(), proof)));
    await until(() => reports.length === 2, "the end of the Job");
    // Time for the op to end too.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gone).toBe(1);
    expect(reports.map(({ event }) => event)).toEqual([
      { kind: "start" },
      { kind: "exit", code: null, signal: null },
    ]);
  });

  it("lets the Session go and says the end when the machine cannot write it", async () => {
    const { port, server, jobs, reports, release } = slowOp();
    const c = await client(port);
    await c.ready();
    // A file in place of the folder: nothing can be written there, as on a full disk.
    rmSync(jobs.folder("slow"), { recursive: true });
    writeFileSync(jobs.folder("slow"), "");
    c.send({ channel: "close", stream: 0 });
    release.resolve({ code: 1, signal: null });
    await c.ended;
    await until(() => server.size === 0, "the Session to go");
    expect(reports[1]!.event).toEqual({ kind: "exit", code: 1, signal: null });
  });

  it("ends the Job of an op whose client left in the middle of the input, and keeps the reason", async () => {
    const { port, jobs, reports } = slowOp();
    const c = await client(port);
    await c.ready();
    c.ws.close();
    await until(() => reports.length === 2, "the end of the op");
    expect(reports[1]!.event).toEqual({ kind: "exit", code: null, signal: null });
    expect(read(jobs)).toMatchObject({ err: "the Session closed before the end of the input\n", done: true });
  });

  it("ends the Job of a live op with its viewer, and keeps none of its output", async () => {
    const { port, server, jobs, reports } = slowOp(true);
    const c = await client(port);
    await c.ready();
    c.send({ channel: "close", stream: 0 });
    await until(() => c.text("stdout") === "received\n", "the output");
    c.ws.close();
    await until(() => server.size === 0, "the Session to go");
    expect(reports[1]!.event).toEqual({ kind: "exit", code: 0, signal: null });
    expect(() => read(jobs)).toThrow("no output on this machine");
  });

  it("beams a file through a Session into the inbox (beam.send)", async () => {
    const inbox = join(tempFolder(), "inbox");
    const host = new PluginHost([beamPlugin({ inbox, notify: () => {}, log: () => {} })]);
    const bytes = new Uint8Array(2 * INITIAL_CREDIT_BYTES + 5).map((_, index) => index % 251);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const input = { cardId: C("m1"), filename: "photo.jpg", size: bytes.byteLength, sha256 };
    const { port } = endpoint(
      () => ({
        jobId: J("beam"),
        spec: { kind: "op", op: "beam.send", cardId: C("m1"), caller: owner, input },
      }),
      host,
    );
    const c = await client(port);
    await c.ready();
    await upload(c, bytes);
    await until(() => c.closed() !== null, "the end");
    expect(c.frames.at(-1)).toEqual({ channel: "exit", stream: 0, code: 0, signal: null });
    const path = join(inbox, "photo.jpg");
    expect(JSON.parse(c.text("stdout"))).toEqual({
      ok: true,
      path,
      filename: "photo.jpg",
      bytes: bytes.byteLength,
      sha256,
    });
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(inbox)).toEqual(["photo.jpg"]);
  });

  it("drops the .part file of a beam whose Session closes before the end of the file", async () => {
    const inbox = tempFolder();
    const host = new PluginHost([beamPlugin({ inbox, notify: () => {}, log: () => {} })]);
    const input = { cardId: C("m1"), filename: "big.bin", size: 1000 };
    const { port } = endpoint(
      () => ({
        jobId: J("cut"),
        spec: { kind: "op", op: "beam.send", cardId: C("m1"), caller: owner, input },
      }),
      host,
    );
    const c = await client(port);
    await c.ready();
    c.send({ channel: "stdin", stream: 0, bytes: new Uint8Array(10) });
    await until(() => readdirSync(inbox).length === 1, "the .part file");
    c.ws.close();
    await until(() => readdirSync(inbox).length === 0, "the .part file to go");
  });

  it("drops 0-byte stdin frames on built-in session ops without queueing them", async () => {
    let seenChunks = 0;
    const host = new PluginHost([
      {
        name: "probe",
        version: "1.0.0",
        capability: { targets: ["place"] },
        ops: {
          "probe.stdin": {
            mode: "session",
            level: "use",
            async open(_context, io) {
              for await (const chunk of io.stdin) seenChunks += chunk.byteLength > 0 ? 1 : 1000;
              return { code: 0, signal: null };
            },
          },
        },
      },
    ]);
    const { port } = endpoint(
      () => ({
        jobId: J("empty-stdin"),
        spec: { kind: "op", op: "probe.stdin", cardId: C("m1"), caller: owner, input: {} },
      }),
      host,
    );
    const c = await client(port);
    await c.ready();
    for (let i = 0; i < 200; i++) c.send({ channel: "stdin", stream: 0, bytes: new Uint8Array(0) });
    c.send({ channel: "stdin", stream: 0, bytes: new TextEncoder().encode("ok") });
    c.send({ channel: "close", stream: 0 });
    await until(() => c.closed() !== null, "the end");
    expect(seenChunks).toBe(1);
  });
});

describe("an input that somebody approved by its size and digest", () => {
  const approved = new TextEncoder().encode("one\ntwo\n");
  const input = {
    bytes: approved.byteLength,
    sha256: new Bun.CryptoHasher("sha256").update(approved).digest("hex"),
  };
  const send = async (parts: readonly Uint8Array[], close = true) => {
    const spec = { ...run("echo started; cat", true), input } as JobSpec;
    const { port, reports } = endpoint(() => ({ jobId: J("j"), spec }));
    const session = await client(port);
    await session.ready();
    for (const bytes of parts) session.send({ channel: "stdin", stream: 0, bytes });
    if (close) session.send({ channel: "close", stream: 0 });
    return { session, reports };
  };

  it("starts the command once all of it arrived", async () => {
    const { session, reports } = await send([approved.slice(0, 3), approved.slice(3)]);
    await session.ended;
    expect(session.text("stdout")).toBe("started\none\ntwo\n");
    expect(reports.map(({ event }) => event.kind)).toEqual(["start", "exit"]);
  });

  for (const [what, parts] of [
    ["other bytes", [new TextEncoder().encode("one\nTWO\n")]],
    ["fewer bytes", [approved.slice(0, 4)]],
    ["more bytes", [approved, approved]],
    ["nothing", []],
  ] as const)
    it(`never starts the command with ${what}`, async () => {
      const { session, reports } = await send(parts);
      await session.ended;
      expect(session.text("stdout")).toBe("");
      const exit = session.frames.find((frame) => frame.channel === "exit");
      expect(exit).toMatchObject({ code: null, error: expect.stringContaining("the command did not start") });
      expect(reports.map(({ event }) => event.kind)).not.toContain("start");
    });

  it("never starts the command when the client leaves before the end", async () => {
    const { session, reports } = await send([approved], false);
    session.ws.close();
    await session.ended;
    await Bun.sleep(200);
    expect(reports.map(({ event }) => event.kind)).not.toContain("start");
  });
});

describe("the limits of an exact input", () => {
  for (const [size, script] of [
    [0, "wc -c"],
    [16 * 1024 * 1024, "wc -c"],
    [16 * 1024 * 1024, "exit 0"],
  ] as const)
    it(`delivers ${size} bytes to ${script}`, async () => {
      const bytes = Buffer.alloc(size, 7);
      const input = { bytes: size, sha256: createHash("sha256").update(bytes).digest("hex") };
      const spec = { ...run(script, true), input } as JobSpec;
      const { port, reports } = endpoint(() => ({ jobId: J("j"), spec }));
      const session = await ClientSession.open(
        {
          jobId: J("j"),
          placeId: C("box"),
          pass: PASS,
          direct: `ws://127.0.0.1:${port}/session?pass=${PASS}`,
        },
        await sessionKey(),
        { kind: "direct", headers: {} },
      );
      const { pumpJob } = await import("../../../kitshn/src/v3/session.ts");
      let out = "";
      const result = await pumpJob(session, {
        stdin: (async function* () {
          yield bytes;
        })(),
        stdout: async (chunk) => {
          out += Buffer.from(chunk).toString();
        },
        stderr: async () => {},
      });
      expect(result.code).toBe(0);
      if (script === "wc -c") expect(out.trim()).toBe(String(size));
      expect(reports.map(({ event }) => event.kind)).toEqual(["start", "exit"]);
    }, 15000);

  it("tracks three simultaneous full-sized uploads until their clients close", async () => {
    const bytes = Buffer.alloc(16 * 1024 * 1024, 1);
    const input = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const spec = { ...run("wc -c", true), input } as JobSpec;
    let id = 0;
    const { port, reports } = endpoint(() => ({ jobId: J("job-" + ++id), spec }));
    const clients = await Promise.all(
      [1, 2, 3].map(async () => {
        const session = await ClientSession.open(
          {
            jobId: J("j"),
            placeId: C("box"),
            pass: PASS,
            direct: `ws://127.0.0.1:${port}/session?pass=${PASS}`,
          },
          await sessionKey(),
          { kind: "direct", headers: {} },
        );
        session.on(0, () => {});
        await session.write(0, bytes);
        session.send({ channel: "keepalive", stream: 0 });
        return session;
      }),
    );
    expect(reports).toHaveLength(0);
    for (const c of clients) c.send({ channel: "close", stream: 0 });
    await Promise.all(clients.map((c) => c.ended));
    expect(reports.filter((r) => r.event.kind === "start")).toHaveLength(3);
    expect(reports.filter((r) => r.event.kind === "exit")).toHaveLength(3);
  }, 15000);

  it("starts nothing when the input does not arrive in five minutes", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    onTestFinished(() => timers.mockRestore());
    const spec = { ...run("cat", true), input: { bytes: 100, sha256: "0".repeat(64) } } as JobSpec;
    const { port, reports } = endpoint(() => ({ jobId: J("j"), spec }));
    const session = await client(port);
    await session.ready();
    session.send({ channel: "stdin", stream: 0, bytes: new Uint8Array() });
    session.send({ channel: "stdin", stream: 0, bytes: Buffer.from("part") });
    await until(() => session.frames.some((f) => f.channel === "credit"), "credit");
    const [over] = timers.mock.calls.filter(([, ms]) => ms === 5 * 60_000);
    (over![0] as () => void)();
    await session.ended;
    await until(() => reports.length > 0, "end");
    expect(reports.map(({ event }) => event.kind)).toEqual(["exit"]);
  });

  it("reports a broken partial upload without a start", async () => {
    const spec = { ...run("cat", true), input: { bytes: 100, sha256: "0".repeat(64) } } as JobSpec;
    const { port, reports } = endpoint(() => ({ jobId: J("j"), spec }));
    const session = await client(port);
    await session.ready();
    session.send({ channel: "stdin", stream: 0, bytes: Buffer.from("part") });
    await until(() => session.frames.some((f) => f.channel === "credit"), "credit");
    session.ws.close();
    await session.ended;
    await until(() => reports.length > 0, "end");
    expect(reports.map(({ event }) => event.kind)).toEqual(["exit"]);
  });
});
