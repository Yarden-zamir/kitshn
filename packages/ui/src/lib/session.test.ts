// @vitest-environment node
// The browser side of a Session against the wire of `session.ts` of `@kitshn/core`: the endpoint checks the proof with the
// same `verifySessionProof` that the daemon runs, so a drift in the handshake fails here.
import type { CardId, JobId } from "@kitshn/core/client";
import {
  INITIAL_CREDIT_BYTES,
  SESSION_CLOSE,
  decodeFrame,
  encodeFrame,
  jwkThumbprint,
  newSessionKey,
  exportSessionJwk,
  passHash,
  verifySessionProof,
} from "@kitshn/core/client";
import { describe, expect, it, vi } from "vitest";
import {
  closeReason,
  openSession,
  relayUrl,
  sessionKey,
  type SessionEnd,
  type SessionOptions,
} from "./session.ts";

class FakeSocket {
  readyState: number = WebSocket.OPEN;
  binaryType = "blob";
  readonly sent: (string | Uint8Array)[] = [];
  readonly closes: number[] = [];
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close(code: number) {
    this.closes.push(code);
    this.readyState = WebSocket.CLOSED;
  }
  text(data: unknown) {
    this.onmessage!({ data: JSON.stringify(data) });
  }
  frame(bytes: Uint8Array) {
    this.onmessage!({ data: bytes.slice().buffer });
  }
}

const GRANT = { pass: "a".repeat(43), jobId: "job-1" as JobId, placeId: "studio" as CardId };
const out = (text: string, channel: "stdout" | "stderr" = "stdout") =>
  encodeFrame({ channel, stream: 0, bytes: new TextEncoder().encode(text) });

async function opened(pageKey?: SessionOptions["key"]) {
  const key = await newSessionKey();
  const thumbprint = await jwkThumbprint(await exportSessionJwk(key.publicKey));
  let socket: FakeSocket | null = null;
  const output: [string, string][] = [];
  const ends: SessionEnd[] = [];
  const onReady = vi.fn();
  const close = openSession(
    GRANT,
    { onReady, onOutput: (channel, text) => output.push([channel, text]), onEnd: (end) => ends.push(end) },
    {
      socket: (url) => (socket = new FakeSocket(url)) as unknown as WebSocket,
      key: pageKey ?? (async () => ({ key, thumbprint })),
      location: { protocol: "https:", host: "kitshn.example.com" },
    },
  );
  return { socket: socket!, thumbprint, output, ends, onReady, close };
}

describe("openSession", () => {
  it("opens the Worker proxy of its own origin with the Pass, and proves the key that the Pass names", async () => {
    const { socket, thumbprint, onReady } = await opened();
    expect(socket.url).toBe(`wss://kitshn.example.com/session?pass=${GRANT.pass}`);
    socket.text({ type: "nonce", nonce: "n-1" });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const proof = JSON.parse(String(socket.sent[0]));
    const claims = { ...GRANT, keyThumbprint: thumbprint, passHash: await passHash(GRANT.pass) };
    expect(await verifySessionProof(claims, "n-1", proof)).toBe(true);
    expect(await verifySessionProof(claims, "n-2", proof)).toBe(false);
    socket.text({ type: "ready" });
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("reads stdout and stderr apart across chunk edges, grants credit per frame, and ends at the exit", async () => {
    const { socket, output, ends } = await opened();
    socket.text({ type: "nonce", nonce: "n-1" });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.text({ type: "ready" });
    const euro = new TextEncoder().encode("€");
    socket.frame(out("price "));
    socket.frame(encodeFrame({ channel: "stdout", stream: 0, bytes: euro.slice(0, 2) }));
    socket.frame(encodeFrame({ channel: "stdout", stream: 0, bytes: euro.slice(2) }));
    socket.frame(out("warn\n", "stderr"));
    socket.frame(encodeFrame({ channel: "exit", stream: 0, code: 3, signal: null }));
    expect(output).toEqual([
      ["stdout", "price "],
      ["stdout", "€"],
      ["stderr", "warn\n"],
    ]);
    const credits = socket.sent.slice(1).map((frame) => decodeFrame(frame as Uint8Array));
    expect(credits).toEqual([
      { channel: "credit", stream: 0, bytes: 6 },
      { channel: "credit", stream: 0, bytes: 2 },
      { channel: "credit", stream: 0, bytes: 1 },
      { channel: "credit", stream: 0, bytes: 5 },
    ]);
    expect(
      credits.reduce((sum, frame) => sum + (frame.channel === "credit" ? frame.bytes : 0), 0),
    ).toBeLessThan(INITIAL_CREDIT_BYTES);
    expect(ends).toEqual([{ kind: "exit", code: 3, signal: null, error: null }]);
    expect(socket.closes).toEqual([SESSION_CLOSE.ended]);
  });

  it("closes with the protocol code on a frame before ready or a broken frame", async () => {
    const early = await opened();
    early.socket.frame(out("too soon"));
    expect(early.ends).toEqual([expect.objectContaining({ kind: "closed", why: "protocol" })]);
    expect(early.socket.closes).toEqual([SESSION_CLOSE.protocol]);

    const broken = await opened();
    broken.socket.text({ type: "nonce", nonce: "n-1" });
    await vi.waitFor(() => expect(broken.socket.sent).toHaveLength(1));
    broken.socket.text({ type: "ready" });
    broken.socket.frame(new Uint8Array([42, 0, 0, 0, 0]));
    expect(broken.ends).toEqual([expect.objectContaining({ kind: "closed", why: "protocol" })]);
  });

  it("reports the close of the endpoint once, and a close by the page reports nothing", async () => {
    const dropped = await opened();
    dropped.socket.onclose!({ code: SESSION_CLOSE.pass, reason: "" });
    dropped.socket.onclose!({ code: 1006, reason: "" });
    expect(dropped.ends).toEqual([{ kind: "closed", ...closeReason(SESSION_CLOSE.pass) }]);

    const left = await opened();
    left.close();
    left.socket.onclose!({ code: 1000, reason: "" });
    expect(left.ends).toEqual([]);
    expect(left.socket.closes).toEqual([SESSION_CLOSE.ended]);
  });
});

describe("openSession without a key", () => {
  it("closes with the protocol code when the page cannot sign its proof, so the viewer never hangs", async () => {
    const { socket, ends } = await opened(async () => {
      throw new Error("WebCrypto is off");
    });
    socket.text({ type: "nonce", nonce: "n-1" });
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    expect(ends[0]).toMatchObject({ kind: "closed", why: "protocol" });
    expect(ends[0]!.kind === "closed" && ends[0]!.text).toMatch(/WebCrypto is off/);
    expect(socket.sent).toEqual([]);
    expect(socket.closes).toEqual([SESSION_CLOSE.protocol]);
  });
});

describe("sessionKey", () => {
  it("makes a new key after a failure, instead of keeping the failure for the life of the page", async () => {
    const generate = vi
      .spyOn(crypto.subtle, "generateKey")
      .mockRejectedValueOnce(new Error("WebCrypto is busy"));
    await expect(sessionKey()).rejects.toThrow("WebCrypto is busy");
    const made = await sessionKey();
    expect(made.thumbprint).toMatch(/^[\w-]{43}$/);
    expect(await sessionKey()).toBe(made);
    generate.mockRestore();
  });
});

describe("closeReason", () => {
  it("names each Session close code, and any other code as a dropped connection", () => {
    expect(closeReason(SESSION_CLOSE.revoked).why).toBe("revoked");
    expect(closeReason(SESSION_CLOSE.lease).why).toBe("lease");
    expect(closeReason(1006)).toEqual({ why: "network", text: "The connection dropped. (code 1006)" });
    expect(closeReason(SESSION_CLOSE.pass, "Pass expired.").text).toMatch(
      /refused the Pass.* Pass expired\.$/,
    );
  });
});

describe("relayUrl", () => {
  it("uses ws on a plain http origin, as the dev server serves the page", () => {
    expect(relayUrl({ protocol: "http:", host: "127.0.0.1:5173" }, "p+/=")).toBe(
      "ws://127.0.0.1:5173/session?pass=p%2B%2F%3D",
    );
  });
});
