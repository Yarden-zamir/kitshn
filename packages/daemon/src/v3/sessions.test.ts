import type { JobId } from "@kitshn/core/client";
import {
  INITIAL_CREDIT_BYTES,
  SESSION_CLOSE,
  type SessionFrame,
  decodeFrame,
  encodeFrame,
  newSessionKey,
  parseHandshake,
  proveSession,
} from "@kitshn/edge/session";
import { createServer } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { selfCommand } from "./main.ts";
import { type JobEvent, Jobs } from "./jobs.ts";
import { type MachinePlugin, PluginHost } from "./plugin.ts";
import type { JobSpec, Redeemed } from "./protocol.ts";
import { type RedeemRequest, SessionServer, processOf } from "./sessions.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";

const PASS = "p".repeat(43);
const J = (id: string) => id as JobId;

const demo: MachinePlugin = {
  name: "demo",
  version: "1.0.0",
  ops: {
    "demo.tail": {
      mode: "session",
      level: "use",
      async open(_context, io) {
        await io.write(new TextEncoder().encode("line\n"), "stdout");
        return { code: 0, signal: null };
      },
    },
  },
};

/** A session endpoint on a loopback port whose redeem answers `answer`. */
function endpoint(answer: (request: RedeemRequest) => Redeemed | Error) {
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
    jobs,
    host: new PluginHost([demo]),
    redeem: async (request) => {
      redeems.push(request);
      const result = answer(request);
      if (result instanceof Error) throw result;
      return result;
    },
    log: () => {},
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
  ws.addEventListener("close", (event) => (closed = { code: event.code, reason: event.reason }));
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

describe("processOf", () => {
  it("runs an Action of a Compose service inside it, with its variables by name only", () => {
    const action: JobSpec = {
      kind: "action",
      cardId: C("shop"),
      service: "web",
      argv: ["rake", "db:migrate"],
      cwd: "/app",
      env: { TOKEN: "s3cret" },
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
      "web",
      "rake",
      "db:migrate",
    ]);
    expect(process.argv.join(" ")).not.toContain("s3cret");
    expect(process.env).toEqual({ PATH: "/bin", TOKEN: "s3cret" });
    const host = processOf(
      { ...action, service: null } as Extract<JobSpec, { kind: "action" }>,
      "/home/me",
      {},
    );
    expect(host).toMatchObject({ argv: ["rake", "db:migrate"], cwd: "/app" });
  });
});

describe("the session endpoint", () => {
  it("answers 401 and redeems nothing for a request with no Pass", async () => {
    const { port, redeems } = endpoint(() => new Error("never"));
    for (const path of ["/session", "/session?pass=short", "/session?pass="]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(response.status, path).toBe(401);
    }
    expect((await fetch(`http://127.0.0.1:${port}/other?pass=${PASS}`)).status).toBe(404);
    expect(redeems).toEqual([]);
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
      await until(() => c.closed() !== null, "the end");
      const nonce = parseHandshake(c.texts[0]!, "nonce")!.nonce;
      expect(redeems[0]).toMatchObject({ passId: PASS, nonce, proof: { jwk: { kty: "EC", crv: "P-256" } } });
      expect(c.text("stdout")).toBe("hi");
      expect(c.frames.at(-1)).toEqual({ channel: "exit", stream: 0, code: 5, signal: null });
      expect(c.closed()?.code).toBe(SESSION_CLOSE.ended);
      await until(() => reports.length === 2, "the reports");
      expect(reports.map((report) => report.event.kind)).toEqual(["start", "exit"]);
    },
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
      await until(() => received() === INITIAL_CREDIT_BYTES, "the first window");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(received()).toBe(INITIAL_CREDIT_BYTES);
      c.send({ channel: "credit", stream: 0, bytes: 1000 });
      await until(() => received() === INITIAL_CREDIT_BYTES + 1000, "one grant");
      c.send({ channel: "credit", stream: 0, bytes: 200_000 });
      await until(() => c.closed() !== null, "the end");
      expect(received()).toBe(200_000);
    },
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
      await until(() => jobs.get(J("rev")) !== null, "the process");
      const handle = jobs.get(J("rev"))!;
      expect(server.close([J("rev")], SESSION_CLOSE.revoked, "the Wire went")).toBe(1);
      await until(() => c.closed() !== null, "the close");
      expect(c.closed()).toEqual({ code: SESSION_CLOSE.revoked, reason: "the Wire went" });
      expect(await handle.ended).toMatchObject({ signal: "TERM" });
    },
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
    // A close of the client ends the stream both ways, as the CLI reads it.
    c.send({ channel: "close", stream: 1 });
    await until(() => ended === 1, "the end of the TCP connection");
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
});
