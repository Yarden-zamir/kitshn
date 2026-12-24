// Sessions (docs/v3/architecture.md section 3): the wire that the Worker, the daemon, the CLI and the UI
// share. A Session is one WebSocket from a client to the session endpoint of a machine (`direct`), or through the
// Worker proxy (`relay`). It opens with a Pass, which a `call` op answers, and a proof that the client holds the key
// that the Pass names (DPoP style). Then binary frames flow, in the layout of Kubernetes `v5.channel.k8s.io` with a
// stream id after the channel byte.
// Pure and free of `effect`: the UI bundle imports it. WebCrypto only, so browsers, workerd and Bun all run it.
import { canonicalJson } from "./ask.ts";
import { base64url, unbase64url } from "./base64.ts";
import type { CardId, JobId, MemberId } from "./model.ts";

// ── Constants ───────────────────────────────────────────────────────────────

/** K-1779: a Pass lives this long. It opens one Session, so the client uses it at once. */
export const PASS_TTL_MS = 60_000;
/**
 * The bytes that a sender may send on one stream before the receiver grants more (`credit`). It stays 64 KiB, as
 * every peer counts from it: a receiver widens its window with a `credit` frame (`STREAM_WINDOW_EXTRA`) instead.
 */
export const INITIAL_CREDIT_BYTES = 64 * 1024;
/**
 * The window that a CLI and a daemon of this version open per stream. A stream carries at most one window for each round
 * trip: 1 MiB over 300 ms gives about 3 MB/s. So a receiver widens it, up to `STREAM_WINDOW_MAX_BYTES`, while that makes
 * the stream faster (`StreamWindows` of the CLI).
 */
export const STREAM_WINDOW_BYTES = 1024 * 1024;
export const STREAM_WINDOW_MAX_BYTES = 4 * STREAM_WINDOW_BYTES;
/** The `credit` that a receiver grants at the start of a stream to widen it from `INITIAL_CREDIT_BYTES` to `STREAM_WINDOW_BYTES`. */
export const STREAM_WINDOW_EXTRA = STREAM_WINDOW_BYTES - INITIAL_CREDIT_BYTES;
/** Each side sends a `keepalive` frame this often, because Cloudflare drops a connection that is idle for 100 s. */
export const KEEPALIVE_MS = 30_000;
/**
 * A client that hears nothing while it sends this many keepalives takes the connection as gone: after 90 to 120 s, no
 * later than the policy of the machine runs out (`LEASE_MS`). It counts its own ticks and not the time. So a computer
 * that slept wakes up with one tick more, and a line that takes a minute for one frame still counts as alive.
 */
export const SILENT_KEEPALIVES = 3;
/** Maximum age of the policy that authorizes protected connections, including interactive Sessions. */
export const LEASE_MS = 2 * 60_000;
export const POLICY_REFRESH_MS = LEASE_MS / 2;

/** The path of the session endpoint, on the session host of a machine and on the kitshn host (the relay). */
export const SESSION_PATH = "/session";
/**
 * The relay of a GitHub Actions run, below the public Access path `/deploy` (K-811): a repo token cannot pass the
 * Access apps of `/session` or of a session host, so the Worker proves its OIDC token and dials for it.
 */
export const DEPLOY_SESSION_PATH = "/deploy/session";
/** The query parameter that carries the Pass id. */
export const PASS_PARAM = "pass";
/** K-637: the first label of every session host. Hostname checks reserve it, so no card can claim one. */
export const SESSION_HOST_PREFIX = "kitshn-s-";

/**
 * Where one caller reaches a machine on the network that both share (#930): local IPv4 addresses, the port that the
 * machine opens for this call, a server name that works once, and the certificate that its daemon made at its start.
 * Local addresses are personal data. They go out only with a Pass, and no log, History, state or page holds them.
 */
export interface LocalRoute {
  readonly addresses: readonly string[];
  readonly port: number;
  readonly name: string;
  readonly certificate: string;
}
/** A caller that can use a `LocalRoute` says so. Nobody else gets an address, and the machine opens no port for them. */
export const LOCAL_ROUTE_HEADER = "x-kitshn-local-route";
/**
 * Whether a caller gets a `LocalRoute`, or why not. `off`: the switch of the machine. `old`: its daemon is too old.
 * `none`: it has no local address, or it turned the route off itself. `elsewhere`: another public address. `families`:
 * one of both came over IPv4 and the other over IPv6, so nobody knows.
 */
export const LOCAL_ROUTE_STATES = ["ready", "off", "old", "none", "elsewhere", "families"] as const;
export type LocalRouteState = (typeof LOCAL_ROUTE_STATES)[number];

/** The longest DNS label. */
const LABEL_MAX = 63;
const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * The session host of a machine: a first-level name, `kitshn-s-<placeId>.<zone>`, which the free Universal SSL
 * certificate covers. Null when the place id does not form a DNS label (too long, or with `_` or uppercase). Known
 * limit: such a machine gets no direct Sessions; revisit with a hashed label if an imported place id has that form.
 */
export function sessionHostname(placeId: string, zone: string): string | null {
  const label = `${SESSION_HOST_PREFIX}${placeId}`;
  return label.length <= LABEL_MAX && LABEL.test(label) ? `${label}.${zone.toLowerCase()}` : null;
}

/** The `wss:` URL of a Session on `host` (a session host, or the kitshn host for the relay). */
export const sessionUrl = (host: string, passId: string) =>
  `wss://${host}${SESSION_PATH}?${PASS_PARAM}=${encodeURIComponent(passId)}`;

/**
 * WebSocket close codes of a Session. `pass`: no valid Pass or proof. `revoked`: a Wire that the Session needs went
 * away, or kitshn locked down. `lease`: the machine heard nothing from kitshn for `LEASE_MS`. `update`: somebody chose
 * "Update now" for the machine.
 */
export const SESSION_CLOSE = {
  ended: 1000,
  protocol: 4400,
  pass: 4401,
  revoked: 4403,
  lease: 4408,
  update: 4409,
} as const;

// ── Frames ──────────────────────────────────────────────────────────────────

/** The first byte of a frame. */
export const CHANNELS = {
  stdin: 0,
  stdout: 1,
  stderr: 2,
  exit: 3,
  resize: 4,
  credit: 5,
  signal: 6,
  dial: 7,
  keepalive: 8,
  close: 255,
} as const;
export type Channel = keyof typeof CHANNELS;

/** The signals that a client may send to a Job (channel `signal`). */
export const SIGNALS = [
  "HUP",
  "INT",
  "QUIT",
  "KILL",
  "TERM",
  "USR1",
  "USR2",
  "CONT",
  "STOP",
  "TSTP",
  "WINCH",
] as const;
export type SignalName = (typeof SIGNALS)[number];

/**
 * One frame: `[channel u8][stream u32 BE][payload]`. Stream 0 is the process of the Job. A `dial` opens the stream
 * that it names (1 or more, the client picks it) to a TCP port of the machine, for `exec.forward`, `exec.ssh` and
 * `ports.connect`; `close` ends one stream. Credit is per stream: a sender sends at most `INITIAL_CREDIT_BYTES` of
 * stdin, stdout or stderr on a stream, plus what `credit` frames grant.
 * - `exit`: the end of the Job, or why it could not start (`error`). `code` is null when a signal ended it.
 */
export type SessionFrame =
  | { readonly channel: "stdin" | "stdout" | "stderr"; readonly stream: number; readonly bytes: Uint8Array }
  | {
      readonly channel: "exit";
      readonly stream: number;
      readonly code: number | null;
      readonly signal: string | null;
      readonly error?: string;
    }
  | { readonly channel: "resize"; readonly stream: number; readonly cols: number; readonly rows: number }
  | { readonly channel: "credit"; readonly stream: number; readonly bytes: number }
  | { readonly channel: "signal"; readonly stream: number; readonly name: SignalName }
  | { readonly channel: "dial"; readonly stream: number; readonly port: number }
  | { readonly channel: "keepalive" | "close"; readonly stream: number };

/** A frame that breaks the layout. The receiver closes the Session with `SESSION_CLOSE.protocol`. */
export class SessionFrameError extends Error {}

export const FRAME_HEADER_BYTES = 5;
const U32_MAX = 0xffff_ffff;

// A function, not a module-level encoder: the module stays free of side effects, so a bundle that imports
// `@kitshn/core/client` for other names drops it (`sideEffects: false`, the /ask budget).
const utf8 = (value: string) => new TextEncoder().encode(value);
const json = (value: unknown) => utf8(JSON.stringify(value));

function payloadOf(frame: SessionFrame): Uint8Array {
  switch (frame.channel) {
    case "stdin":
    case "stdout":
    case "stderr":
      return frame.bytes;
    case "exit":
      return json({
        code: frame.code,
        signal: frame.signal,
        ...(frame.error === undefined ? {} : { error: frame.error }),
      });
    case "resize":
      return json({ cols: frame.cols, rows: frame.rows });
    case "credit": {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, frame.bytes);
      return bytes;
    }
    case "signal":
      return json({ name: frame.name });
    case "dial":
      return json({ port: frame.port });
    case "keepalive":
    case "close":
      return new Uint8Array(0);
  }
}

export function encodeFrame(frame: SessionFrame): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(frame.stream) || frame.stream < 0 || frame.stream > U32_MAX)
    throw new SessionFrameError(`stream ${frame.stream} is no u32`);
  const payload = payloadOf(frame);
  const bytes = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, CHANNELS[frame.channel]);
  view.setUint32(1, frame.stream);
  bytes.set(payload, FRAME_HEADER_BYTES);
  return bytes;
}

const isInt = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

function readJson(payload: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payload));
  } catch {
    throw new SessionFrameError("a JSON channel holds no JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new SessionFrameError("a JSON channel holds no object");
  return value as Record<string, unknown>;
}

const channelOf = (byte: number): Channel | undefined =>
  (Object.keys(CHANNELS) as Channel[]).find((channel) => CHANNELS[channel] === byte);

/** Decodes one frame. Throws `SessionFrameError` on any frame that breaks the layout of its channel. */
export function decodeFrame(frame: Uint8Array): SessionFrame {
  if (frame.byteLength < FRAME_HEADER_BYTES)
    throw new SessionFrameError(`a frame of ${frame.byteLength} bytes has no header`);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const channel = channelOf(view.getUint8(0));
  if (channel === undefined) throw new SessionFrameError(`channel ${view.getUint8(0)} is unknown`);
  const stream = view.getUint32(1);
  const payload = frame.subarray(FRAME_HEADER_BYTES);
  const bad = (what: string) => new SessionFrameError(`a ${channel} frame needs ${what}`);
  switch (channel) {
    case "stdin":
    case "stdout":
    case "stderr":
      return { channel, stream, bytes: payload };
    case "exit": {
      const { code, signal, error } = readJson(payload);
      if (code !== null && !isInt(code, -U32_MAX, U32_MAX)) throw bad("an integer or null code");
      if (signal !== null && typeof signal !== "string") throw bad("a text or null signal");
      if (error !== undefined && typeof error !== "string") throw bad("a text error");
      return { channel, stream, code, signal, ...(error === undefined ? {} : { error }) };
    }
    case "resize": {
      const { cols, rows } = readJson(payload);
      if (!isInt(cols, 1, 65535) || !isInt(rows, 1, 65535)) throw bad("cols and rows of 1 to 65535");
      return { channel, stream, cols, rows };
    }
    case "credit": {
      if (payload.byteLength !== 4) throw bad("a u32 of bytes");
      const bytes = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0);
      if (bytes === 0) throw bad("more than 0 bytes");
      return { channel, stream, bytes };
    }
    case "signal": {
      const { name } = readJson(payload);
      const known = SIGNALS.find((signal) => signal === name);
      if (known === undefined) throw bad(`one of ${SIGNALS.join(", ")}`);
      return { channel, stream, name: known };
    }
    case "dial": {
      const { port } = readJson(payload);
      if (!isInt(port, 1, 65535)) throw bad("a port of 1 to 65535");
      if (stream === 0) throw bad("a stream other than 0, which is the Job");
      return { channel, stream, port };
    }
    case "keepalive":
    case "close":
      if (payload.byteLength !== 0) throw bad("no payload");
      return { channel, stream };
  }
}

// ── Pass ────────────────────────────────────────────────────────────────────

/**
 * What the Durable Object stores for a Pass. It opens one Session of one Job on one machine, for the client that
 * holds the key of `keyThumbprint`, until `expiresAt`. `specHash`: `jobSpecHash` of the job spec as the Worker stored
 * it, with store references and no store values, so nobody can change the argv after an approval. The redeem checks
 * the hash, then puts the store values in the environment of the spec that it answers.
 */
export interface PassClaims {
  readonly passId: string;
  readonly jobId: JobId;
  readonly placeId: CardId;
  readonly caller: MemberId;
  readonly op: string;
  readonly specHash: string;
  readonly keyThumbprint: string;
  readonly expiresAt: number;
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
// The copy gives an ArrayBuffer-backed view, which both the DOM and the workerd types accept.
const sha256 = (data: Uint8Array) => crypto.subtle.digest("SHA-256", new Uint8Array(data));

/** A new Pass id: 32 random bytes in base64url. */
export const newPassId = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
/** The hash of a Pass id, in hex. The Durable Object keys its Passes by it, and the proof signs it. */
export const passHash = async (passId: string) => hex(await sha256(utf8(passId)));
/** The hash of a job spec, in hex: SHA-256 of its canonical JSON. */
export const jobSpecHash = async (spec: unknown) => hex(await sha256(utf8(canonicalJson(spec))));
/** A new nonce of the session endpoint: 32 random bytes in base64url. */
export const newNonce = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

// ── Handshake ───────────────────────────────────────────────────────────────

/** The public half of a Session key: ECDSA P-256, as a JWK. */
export interface SessionJwk {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
}

/**
 * The text messages before the first frame:
 * 1. the endpoint sends `nonce`;
 * 2. the client sends `proof`: its public key and a signature of `sessionTranscript`;
 * 3. the endpoint redeems the Pass over `/connect` and sends `ready`, or closes with `SESSION_CLOSE.pass`.
 */
export type SessionHello = { readonly type: "nonce"; readonly nonce: string };
export type SessionProof = { readonly type: "proof"; readonly signature: string; readonly jwk: SessionJwk };
export type SessionReady = { readonly type: "ready" };

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
/** The domain tag of the transcript, so a signature of a Session proves nothing else. */
export const SESSION_TAG = "kitshn-session-v1";

/** The text that the client signs. */
export const sessionTranscript = (bound: {
  readonly passHash: string;
  readonly jobId: string;
  readonly placeId: string;
  readonly nonce: string;
}) => [SESSION_TAG, bound.passHash, bound.jobId, bound.placeId, bound.nonce].join("\n");

/** A new Session key pair. The private half cannot be exported. */
export const newSessionKey = (): Promise<CryptoKeyPair> =>
  crypto.subtle.generateKey(P256, false, ["sign", "verify"]) as Promise<CryptoKeyPair>;

/** A Session JWK from the wire, or null for anything else. */
export function parseSessionJwk(value: unknown): SessionJwk | null {
  if (typeof value !== "object" || value === null) return null;
  const { kty, crv, x, y } = value as Record<string, unknown>;
  const coordinate = (part: unknown): part is string => {
    if (typeof part !== "string") return false;
    try {
      return unbase64url(part).byteLength === 32;
    } catch {
      return false;
    }
  };
  return kty === "EC" && crv === "P-256" && coordinate(x) && coordinate(y) ? { kty, crv, x, y } : null;
}

export async function exportSessionJwk(publicKey: CryptoKey): Promise<SessionJwk> {
  const jwk = parseSessionJwk(await crypto.subtle.exportKey("jwk", publicKey));
  if (jwk === null) throw new Error("A Session key is an ECDSA P-256 key.");
  return jwk;
}

/** RFC 7638: the SHA-256 thumbprint of the key, in base64url. A Pass names the key by it. */
export const jwkThumbprint = async (jwk: SessionJwk) =>
  base64url(new Uint8Array(await sha256(utf8(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`))));

/** The client's answer to `nonce`: its key and its signature of the transcript of this Pass. */
export async function proveSession(
  key: CryptoKeyPair,
  bound: {
    readonly passId: string;
    readonly jobId: string;
    readonly placeId: string;
    readonly nonce: string;
  },
): Promise<SessionProof> {
  const transcript = sessionTranscript({ ...bound, passHash: await passHash(bound.passId) });
  const signature = await crypto.subtle.sign(SIGN, key.privateKey, utf8(transcript));
  return {
    type: "proof",
    signature: base64url(new Uint8Array(signature)),
    jwk: await exportSessionJwk(key.publicKey),
  };
}

/**
 * Whether `proof` answers `nonce` for the Pass of `claims`: the key is the one that the Pass names, and it signed the
 * transcript of this Pass, Job, machine and nonce. False for anything malformed.
 */
export async function verifySessionProof(
  claims: Pick<PassClaims, "jobId" | "placeId" | "keyThumbprint"> & { readonly passHash: string },
  nonce: string,
  proof: { readonly signature: unknown; readonly jwk: unknown },
): Promise<boolean> {
  const jwk = parseSessionJwk(proof.jwk);
  if (jwk === null || typeof proof.signature !== "string") return false;
  if ((await jwkThumbprint(jwk)) !== claims.keyThumbprint) return false;
  try {
    const key = await crypto.subtle.importKey("jwk", { ...jwk, ext: true }, P256, false, ["verify"]);
    const transcript = sessionTranscript({ ...claims, nonce });
    return await crypto.subtle.verify(SIGN, key, unbase64url(proof.signature), utf8(transcript));
  } catch {
    return false;
  }
}

/** Reads one handshake message, or null when the text is not that message. */
export function parseHandshake(message: string, type: "nonce"): SessionHello | null;
export function parseHandshake(message: string, type: "proof"): SessionProof | null;
export function parseHandshake(message: string, type: "ready"): SessionReady | null;
export function parseHandshake(
  message: string,
  type: "nonce" | "proof" | "ready",
): SessionHello | SessionProof | SessionReady | null {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || (value as { type?: unknown }).type !== type) return null;
  const record = value as Record<string, unknown>;
  switch (type) {
    case "nonce":
      return typeof record["nonce"] === "string" ? { type, nonce: record["nonce"] } : null;
    case "proof": {
      const jwk = parseSessionJwk(record["jwk"]);
      return jwk !== null && typeof record["signature"] === "string"
        ? { type, signature: record["signature"], jwk }
        : null;
    }
    case "ready":
      return { type };
  }
}
