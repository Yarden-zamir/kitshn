// A fake kitshn for the client and CLI tests: a real HTTP server that records each `/op` call, and a fake session
// endpoint of a machine.
import {
  PASS_PARAM,
  decodeFrame,
  encodeFrame,
  newNonce,
  newPassId,
  parseHandshake,
  passHash,
  sessionUrl,
  verifySessionProof,
  type SessionFrame,
} from "@kitshn/core/client";
import type { CardId, JobId } from "@kitshn/core/client";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenSocket } from "./session.ts";

export interface Recorded {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
  /** The JSON input: from the body, or from the `x-kitshn-input` header of a byte upload. */
  readonly input: unknown;
}

/** What the fake answers: a JSON op result with its status. `drop` closes the connection with no answer instead. */
export type Reply = {
  readonly json: unknown;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly drop?: true;
};

export interface FakeKitshn {
  readonly url: string;
  readonly calls: Recorded[];
  close(): Promise<void>;
}

const send = (response: ServerResponse, reply: Reply) => {
  if (reply.drop) return void response.socket?.destroy();
  response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
  response.end(JSON.stringify(reply.json));
};

/** `answer` may resolve later, to simulate latency. */
export async function fakeKitshn(answer: (call: Recorded) => Reply | Promise<Reply>): Promise<FakeKitshn> {
  const calls: Recorded[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://fake");
      const body = Buffer.concat(chunks);
      const header = request.headers["x-kitshn-input"];
      const json = typeof header === "string" ? header : body.toString("utf8");
      const call: Recorded = {
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        body,
        input: JSON.parse(json || "null") as unknown,
      };
      calls.push(call);
      void Promise.resolve(answer(call)).then((reply) => send(response, reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export const run = (data: unknown): Reply => ({ json: { ok: true, data } });
export const ask = (askId: string): Reply => ({ json: { ok: false, askId }, status: 202 });
export const refuse = (message: string, code = "refused"): Reply => ({
  json: { ok: false, error: { code, message } },
  status: 403,
});

// ── A fake session endpoint ─────────────────────────────────────────────────

/** One Session that the fake machine opened: the op input that minted its Pass, and what it saw. */
export interface FakeSession {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly input: Record<string, unknown>;
  /** The frames that the client sent, but keepalive. */
  readonly frames: SessionFrame[];
  send(frame: SessionFrame): void;
  close(code: number, reason?: string): void;
}

/** What a fake machine does with a Session: `ready` once the proof holds, `frame` for each frame of the client. */
export interface FakeJob {
  readonly ready?: (session: FakeSession) => void;
  readonly frame?: (session: FakeSession, frame: SessionFrame) => void;
}

export interface FakeMachine {
  readonly sessions: FakeSession[];
  /** The answer of an op that mints a Pass: a `SessionGrant` for the input of `call`, which the machine checks. */
  grant(call: Recorded): Reply;
  readonly open: OpenSocket;
}

/**
 * A machine whose session endpoint does the real handshake: it checks that the client signed the transcript with the
 * key whose thumbprint the op input named, then runs `job(input)` on the frames.
 */
export function fakeMachine(job: (input: Record<string, unknown>) => FakeJob): FakeMachine {
  const passes = new Map<string, { readonly jobId: string; readonly input: Record<string, unknown> }>();
  const sessions: FakeSession[] = [];
  const later = (task: () => void) => void setImmediate(task);
  return {
    sessions,
    grant(call) {
      const input = call.input as Record<string, unknown>;
      const pass = newPassId();
      const jobId = `job-${passes.size + 1}`;
      passes.set(pass, { jobId, input });
      const placeId = String(input["cardId"]);
      return run({
        kind: "session",
        jobId,
        placeId,
        pass,
        expiresAt: Date.now() + 60_000,
        direct: sessionUrl(`kitshn-s-${placeId}.example.com`, pass),
        relay: sessionUrl("kitshn.example.com", pass),
      });
    },
    open(url, headers, events) {
      const pass =
        new URL(url.replace(/^ws\+unix:\/\/[^:]*:/, "wss://unix")).searchParams.get(PASS_PARAM) ?? "";
      const minted = passes.get(pass);
      const nonce = newNonce();
      let ready = false;
      let closed = false;
      const session: FakeSession = {
        url,
        headers,
        input: minted?.input ?? {},
        frames: [],
        send: (frame) => later(() => !closed && events.binary(encodeFrame(frame))),
        close: (code, reason = "") =>
          later(() => {
            if (closed) return;
            closed = true;
            events.closed(code, reason);
          }),
      };
      sessions.push(session);
      const handlers = minted === undefined ? {} : job(minted.input);
      later(() =>
        minted === undefined
          ? session.close(4401, "no such pass")
          : events.text(JSON.stringify({ type: "nonce", nonce })),
      );
      return {
        send: (data) => {
          if (typeof data === "string") {
            const proof = parseHandshake(data, "proof");
            const key = minted?.input["key"];
            if (proof === null || minted === undefined || typeof key !== "string")
              return session.close(4401, "bad proof");
            void (async () => {
              const claims = {
                jobId: minted.jobId as JobId,
                placeId: String(minted.input["cardId"]) as CardId,
                keyThumbprint: key,
                passHash: await passHash(pass),
              };
              if (!(await verifySessionProof(claims, nonce, proof))) return session.close(4401, "bad proof");
              ready = true;
              events.text(JSON.stringify({ type: "ready" }));
              handlers.ready?.(session);
            })();
            return;
          }
          if (!ready) return session.close(4400, "a frame before ready");
          const frame = decodeFrame(data);
          if (frame.channel === "keepalive") return;
          session.frames.push(frame);
          handlers.frame?.(session, frame);
        },
        close: (code = 1000, reason = "") => session.close(code, reason),
      };
    },
  };
}

/** A job that echoes stdin to stdout and grants its credit back; at the end of stdin it says `bye` and exits `code`. */
export const echoJob =
  (code: number): ((input: Record<string, unknown>) => FakeJob) =>
  () => ({
    frame(session, frame) {
      if (frame.channel === "stdin") {
        session.send({ channel: "stdout", stream: 0, bytes: frame.bytes.slice() });
        session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
      }
      if (frame.channel === "close" && frame.stream === 0) {
        session.send({ channel: "stderr", stream: 0, bytes: new TextEncoder().encode("bye\n") });
        session.send({ channel: "exit", stream: 0, code, signal: null });
        session.close(1000);
      }
    },
  });
