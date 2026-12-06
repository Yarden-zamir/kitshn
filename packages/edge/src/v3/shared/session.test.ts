import type { CardId, JobId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  CHANNELS,
  FRAME_HEADER_BYTES,
  SessionFrameError,
  decodeFrame,
  encodeFrame,
  jobSpecHash,
  jwkThumbprint,
  newNonce,
  newPassId,
  newSessionKey,
  parseHandshake,
  passHash,
  proveSession,
  sessionHostname,
  sessionUrl,
  verifySessionProof,
  type SessionFrame,
} from "./session.ts";

const frames: SessionFrame[] = [
  { channel: "stdin", stream: 0, bytes: new Uint8Array([1, 2, 3]) },
  { channel: "stdout", stream: 0, bytes: new TextEncoder().encode("hi\n") },
  { channel: "stderr", stream: 7, bytes: new Uint8Array(0) },
  { channel: "exit", stream: 0, code: 2, signal: null },
  { channel: "exit", stream: 0, code: null, signal: "KILL" },
  { channel: "exit", stream: 0, code: null, signal: null, error: "no such program" },
  { channel: "resize", stream: 0, cols: 120, rows: 40 },
  { channel: "credit", stream: 3, bytes: 65_536 },
  { channel: "signal", stream: 0, name: "INT" },
  { channel: "dial", stream: 0xffff_ffff, port: 22 },
  { channel: "keepalive", stream: 0 },
  { channel: "close", stream: 4 },
];

const raw = (channel: number, stream: number, payload: Uint8Array | string) => {
  const body = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  const frame = new Uint8Array(FRAME_HEADER_BYTES + body.byteLength);
  frame[0] = channel;
  new DataView(frame.buffer).setUint32(1, stream);
  frame.set(body, FRAME_HEADER_BYTES);
  return frame;
};

describe("Session frames", () => {
  it("round-trips every channel", () => {
    for (const frame of frames) expect(decodeFrame(encodeFrame(frame)), frame.channel).toEqual(frame);
  });

  it("lays a frame out as channel, big-endian stream, payload", () => {
    expect([...encodeFrame({ channel: "stdout", stream: 258, bytes: new Uint8Array([9]) })]).toEqual([
      CHANNELS.stdout,
      0,
      0,
      1,
      2,
      9,
    ]);
    expect(
      [...encodeFrame({ channel: "credit", stream: 1, bytes: 65_536 })].slice(FRAME_HEADER_BYTES),
    ).toEqual([0, 1, 0, 0]);
  });

  it("refuses frames that break their channel", () => {
    const bad: [string, Uint8Array][] = [
      ["short", new Uint8Array([1, 0, 0])],
      ["unknown channel", raw(9, 0, "")],
      ["exit with no JSON", raw(CHANNELS.exit, 0, "{")],
      ["exit with a text code", raw(CHANNELS.exit, 0, '{"code":"1","signal":null}')],
      ["resize to 0", raw(CHANNELS.resize, 0, '{"cols":0,"rows":10}')],
      ["credit of 0", raw(CHANNELS.credit, 0, new Uint8Array(4))],
      ["credit of 2 bytes", raw(CHANNELS.credit, 0, new Uint8Array(2))],
      ["unknown signal", raw(CHANNELS.signal, 0, '{"name":"SEGV"}')],
      ["dial port 0", raw(CHANNELS.dial, 1, '{"port":0}')],
      ["dial on the Job stream", raw(CHANNELS.dial, 0, '{"port":22}')],
      ["keepalive with bytes", raw(CHANNELS.keepalive, 0, "x")],
    ];
    for (const [name, frame] of bad) expect(() => decodeFrame(frame), name).toThrow(SessionFrameError);
    expect(() => encodeFrame({ channel: "close", stream: -1 })).toThrow(SessionFrameError);
  });
});

describe("session hosts", () => {
  it("names a first-level host for a place id that forms a DNS label", () => {
    expect(sessionHostname("0b5e8c1a-7f3d-4d2e-9a61-2f0c8b1d4e77", "Example.com")).toBe(
      "kitshn-s-0b5e8c1a-7f3d-4d2e-9a61-2f0c8b1d4e77.example.com",
    );
    expect(sessionHostname("Has_Underscore", "example.com")).toBeNull();
    expect(sessionHostname("x".repeat(60), "example.com")).toBeNull();
    expect(sessionUrl("kitshn.example.com", "a+b")).toBe("wss://kitshn.example.com/session?pass=a%2Bb");
  });
});

describe("Pass handshake", () => {
  const bound = { jobId: "j1" as JobId, placeId: "box" as CardId };

  async function setUp() {
    const key = await newSessionKey();
    const passId = newPassId();
    const nonce = newNonce();
    const proof = await proveSession(key, { ...bound, passId, nonce });
    const claims = {
      ...bound,
      passHash: await passHash(passId),
      keyThumbprint: await jwkThumbprint(proof.jwk),
    };
    return { key, passId, nonce, proof, claims };
  }

  it("verifies a proof of the key that the Pass names", async () => {
    const { nonce, proof, claims } = await setUp();
    expect(await verifySessionProof(claims, nonce, proof)).toBe(true);
    expect(parseHandshake(JSON.stringify(proof), "proof")).toEqual(proof);
  });

  it("refuses another nonce, Pass, Job, machine or key", async () => {
    const { nonce, proof, claims } = await setUp();
    expect(await verifySessionProof(claims, newNonce(), proof)).toBe(false);
    expect(await verifySessionProof({ ...claims, passHash: await passHash(newPassId()) }, nonce, proof)).toBe(
      false,
    );
    expect(await verifySessionProof({ ...claims, jobId: "j2" as JobId }, nonce, proof)).toBe(false);
    expect(await verifySessionProof({ ...claims, placeId: "other" as CardId }, nonce, proof)).toBe(false);
    const other = await setUp();
    expect(await verifySessionProof(claims, nonce, { ...proof, jwk: other.proof.jwk })).toBe(false);
    expect(
      await verifySessionProof({ ...claims, keyThumbprint: other.claims.keyThumbprint }, nonce, proof),
    ).toBe(false);
    expect(await verifySessionProof(claims, nonce, { ...proof, signature: "AAAA" })).toBe(false);
    expect(await verifySessionProof(claims, nonce, { signature: 5, jwk: null })).toBe(false);
  });

  it("takes the RFC 7638 member order for the thumbprint", async () => {
    const jwk = { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43) } as const;
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`),
    );
    const expected = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    expect(await jwkThumbprint(jwk)).toBe(expected);
  });

  it("hashes a job spec the same for any key order", async () => {
    expect(await jobSpecHash({ argv: ["ls"], cwd: null })).toBe(
      await jobSpecHash({ cwd: null, argv: ["ls"] }),
    );
    expect(await jobSpecHash({ argv: ["ls"] })).not.toBe(await jobSpecHash({ argv: ["ls", "-a"] }));
  });

  it("reads only well-formed handshake messages", () => {
    expect(parseHandshake('{"type":"nonce","nonce":"n"}', "nonce")).toEqual({ type: "nonce", nonce: "n" });
    expect(parseHandshake('{"type":"nonce"}', "nonce")).toBeNull();
    expect(parseHandshake('{"type":"ready"}', "nonce")).toBeNull();
    expect(parseHandshake("not json", "ready")).toBeNull();
  });
});
