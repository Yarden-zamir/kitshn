// The contract of `kitshn ssh-agent`: the local SSH agent of the CLI (v3/ssh-agent.ts) speaks the OpenSSH agent
// protocol (draft-miller-ssh-agent) to ssh and git, and calls the ops of the built-in `ssh-agent` plugin of the daemon
// (packages/daemon/src/v3/plugins/ssh-agent.ts) on the machine that holds the keys. Both import this file, so the
// purpose and summary that an approver reads come from the same parse of the bytes on both sides, and the daemon
// refuses a call whose words disagree with its bytes. Pure: no Node imports, so it runs in Node and Bun.

/** `{ cardId }` → `{ identities }`: the keys that the machine offers. */
export const SSH_IDENTITIES_OP = "ssh-agent.identities";
/** `SshSignInput` → `{ signature }`: one signature, after an Ask when the grant asks for one. */
export const SSH_SIGN_OP = "ssh-agent.sign";

/** The largest agent message that either side reads, as OpenSSH caps it. */
export const MAX_SSH_AGENT_FRAME = 256 * 1024;
/** The most bytes that one signature covers. A login signs about 400 bytes, an SSHSIG about 100. */
export const MAX_SSH_SIGN_DATA = 64 * 1024;

/** The message numbers of the agent protocol that kitshn uses. */
export const SSH_AGENT = {
  FAILURE: 5,
  REQUEST_IDENTITIES: 11,
  IDENTITIES_ANSWER: 12,
  SIGN_REQUEST: 13,
  SIGN_RESPONSE: 14,
} as const;

/** The flags of a sign request: an RSA key signs with SHA-256 or SHA-512 instead of SHA-1. */
export const SSH_AGENT_RSA_SHA2_256 = 2;
export const SSH_AGENT_RSA_SHA2_512 = 4;

/** Where `kitshn ssh-agent init` keeps the managed key, below the data folder of the daemon. */
export const MANAGED_KEY_FOLDER = "ssh-agent";
export const MANAGED_KEY_FILE = "id_ed25519";
/**
 * The folder prefix of every socket that `kitshn ssh-agent` makes. The daemon never takes a socket in such a folder as
 * its upstream agent, which would sign in a loop.
 */
export const SSH_AGENT_SOCKET_PREFIX = "kitshn-ssh-agent";

export type SignPurpose = "ssh-auth" | "sshsig" | "raw";

export interface SignPayload {
  readonly purpose: SignPurpose;
  /** One line for the approver, with no control or invisible character. */
  readonly summary: string;
}

/** One key that `ssh-agent.identities` answers. Bytes go as base64. */
export interface SshIdentity {
  readonly keyBlob: string;
  readonly comment: string;
  readonly fingerprint: string;
}

/** The input of `ssh-agent.sign`, besides its `cardId`. The daemon parses `data` again and compares every field. */
export interface SshSignInput {
  readonly fingerprint: string;
  readonly keyBlob: string;
  readonly data: string;
  readonly flags: number;
  readonly purpose: SignPurpose;
  readonly summary: string;
}

// ── Bytes ───────────────────────────────────────────────────────────────────

export const utf8 = (text: string) => new TextEncoder().encode(text);

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

const equalBytes = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);

export function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The bytes of canonical, padded base64. Anything else throws, so one value has one spelling. */
export function bytesOfBase64(text: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new Error("the value is no base64");
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (base64Of(bytes) !== text) throw new Error("the value is no canonical base64");
  return bytes;
}

/** A big-endian uint32. */
export function uint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** An SSH `string`: a uint32 length, then the bytes. */
export const sshString = (value: Uint8Array | string) => {
  const bytes = typeof value === "string" ? utf8(value) : value;
  return concatBytes(uint32(bytes.byteLength), bytes);
};

/** Reads SSH wire values in order. Every read past the end throws. */
export class SshReader {
  #at = 0;
  readonly #bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done() {
    return this.#at === this.#bytes.byteLength;
  }

  #take(length: number): Uint8Array {
    if (this.#at + length > this.#bytes.byteLength) throw new Error("the SSH message ends early");
    const out = this.#bytes.subarray(this.#at, this.#at + length);
    this.#at += length;
    return out;
  }

  byte(): number {
    return this.#take(1)[0]!;
  }

  boolean(): boolean {
    return this.byte() !== 0;
  }

  uint32(): number {
    const bytes = this.#take(4);
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  }

  string(): Uint8Array {
    return this.#take(this.uint32());
  }

  text(): string {
    return new TextDecoder().decode(this.string());
  }

  /** Throws when bytes are left, so a message has one meaning. */
  end() {
    if (!this.done) throw new Error("the SSH message has bytes after its end");
  }
}

// ── Frames and messages ─────────────────────────────────────────────────────

/** One message on the wire: its length, then the message (type byte and payload). */
export const frame = (message: Uint8Array) => concatBytes(uint32(message.byteLength), message);

/**
 * The whole messages at the start of `buffer`, and the bytes after them. Throws on an empty message or one over
 * `MAX_SSH_AGENT_FRAME`, so a peer never makes the other side buffer more.
 */
export function takeFrames(buffer: Uint8Array): { messages: Uint8Array[]; rest: Uint8Array } {
  const messages: Uint8Array[] = [];
  let at = 0;
  while (buffer.byteLength - at >= 4) {
    const length = new DataView(buffer.buffer, buffer.byteOffset + at, 4).getUint32(0);
    if (length === 0 || length > MAX_SSH_AGENT_FRAME)
      throw new Error(`an agent message of ${length} bytes is out of bounds`);
    if (buffer.byteLength - at - 4 < length) break;
    messages.push(buffer.slice(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return { messages, rest: buffer.slice(at) };
}

/** A request of a client. Every type but these two is `refused`: kitshn never adds, removes, locks or extends. */
export type AgentRequest =
  | { readonly type: "identities" }
  | {
      readonly type: "sign";
      readonly keyBlob: Uint8Array;
      readonly data: Uint8Array;
      readonly flags: number;
    }
  | { readonly type: "refused"; readonly code: number };

/** Parses one client message. A malformed identities or sign request throws. */
export function parseRequest(message: Uint8Array): AgentRequest {
  const reader = new SshReader(message);
  const code = reader.byte();
  if (code === SSH_AGENT.REQUEST_IDENTITIES) {
    reader.end();
    return { type: "identities" };
  }
  if (code === SSH_AGENT.SIGN_REQUEST) {
    const keyBlob = reader.string();
    const data = reader.string();
    const flags = reader.uint32();
    reader.end();
    return { type: "sign", keyBlob, data, flags };
  }
  return { type: "refused", code };
}

export const failureMessage = () => Uint8Array.of(SSH_AGENT.FAILURE);
export const identitiesRequest = () => Uint8Array.of(SSH_AGENT.REQUEST_IDENTITIES);
export const signRequest = (keyBlob: Uint8Array, data: Uint8Array, flags: number) =>
  concatBytes(Uint8Array.of(SSH_AGENT.SIGN_REQUEST), sshString(keyBlob), sshString(data), uint32(flags));

export function identitiesAnswer(
  identities: readonly { readonly keyBlob: Uint8Array; readonly comment: string }[],
): Uint8Array {
  return concatBytes(
    Uint8Array.of(SSH_AGENT.IDENTITIES_ANSWER),
    uint32(identities.length),
    ...identities.flatMap((identity) => [sshString(identity.keyBlob), sshString(identity.comment)]),
  );
}

export const signResponse = (signature: Uint8Array) =>
  concatBytes(Uint8Array.of(SSH_AGENT.SIGN_RESPONSE), sshString(signature));

/** The keys of an `IDENTITIES_ANSWER`. A failure or another message throws. */
export function parseIdentitiesAnswer(message: Uint8Array): { keyBlob: Uint8Array; comment: string }[] {
  const reader = new SshReader(message);
  const code = reader.byte();
  if (code !== SSH_AGENT.IDENTITIES_ANSWER)
    throw new Error(`the agent answered message ${code}, no key list`);
  const count = reader.uint32();
  // Each key takes at least 8 bytes, so a count over that cannot fit in the message.
  if (count > message.byteLength / 8) throw new Error("the agent answered more keys than its message holds");
  const identities = Array.from({ length: count }, () => ({
    keyBlob: reader.string(),
    comment: reader.text(),
  }));
  reader.end();
  return identities;
}

/** The signature of a `SIGN_RESPONSE`. A failure or another message throws. */
export function parseSignResponse(message: Uint8Array): Uint8Array {
  const reader = new SshReader(message);
  const code = reader.byte();
  if (code !== SSH_AGENT.SIGN_RESPONSE) throw new Error(`the agent answered message ${code}, no signature`);
  const signature = reader.string();
  reader.end();
  return signature;
}

// ── Keys ────────────────────────────────────────────────────────────────────

/** The key type of a public key blob, such as `ssh-ed25519` or `ssh-rsa`. */
export const keyTypeOf = (keyBlob: Uint8Array) => new SshReader(keyBlob).text();

/** The blob of an Ed25519 public key from its 32 raw bytes. */
export function ed25519KeyBlob(raw: Uint8Array): Uint8Array {
  if (raw.byteLength !== 32) throw new Error("an Ed25519 public key has 32 bytes");
  return concatBytes(sshString("ssh-ed25519"), sshString(raw));
}

/** The 32 raw bytes of an Ed25519 key blob. Any other blob throws. */
export function ed25519RawKey(keyBlob: Uint8Array): Uint8Array {
  const reader = new SshReader(keyBlob);
  if (reader.text() !== "ssh-ed25519") throw new Error("the key is no ssh-ed25519 key");
  const raw = reader.string();
  reader.end();
  if (raw.byteLength !== 32) throw new Error("an Ed25519 public key has 32 bytes");
  return raw;
}

/** The OpenSSH signature blob of 64 raw Ed25519 signature bytes. */
export function ed25519Signature(raw: Uint8Array): Uint8Array {
  if (raw.byteLength !== 64) throw new Error("an Ed25519 signature has 64 bytes");
  return concatBytes(sshString("ssh-ed25519"), sshString(raw));
}

/** The line of an `authorized_keys` or `.pub` file: `<type> <base64> <comment>`. */
export const publicKeyLine = (keyBlob: Uint8Array, comment: string) =>
  `${keyTypeOf(keyBlob)} ${base64Of(keyBlob)}${comment === "" ? "" : ` ${comment}`}`;

/** The blob and comment of a `.pub` line. The type word must match the blob. */
export function parsePublicKeyLine(line: string): { keyBlob: Uint8Array; comment: string } {
  const [type, encoded, ...comment] = line.trim().split(" ");
  if (type === undefined || encoded === undefined) throw new Error("the line is no OpenSSH public key");
  const keyBlob = bytesOfBase64(encoded);
  if (keyTypeOf(keyBlob) !== type) throw new Error("the key type of the line does not match its key");
  return { keyBlob, comment: comment.join(" ") };
}

export type Sha256 = (bytes: Uint8Array) => Promise<Uint8Array>;

const webSha256: Sha256 = async (bytes) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));

/** The OpenSSH fingerprint of a key blob: `SHA256:` and the unpadded base64 of its SHA-256. */
export async function fingerprintOf(keyBlob: Uint8Array, sha256: Sha256 = webSha256): Promise<string> {
  return `SHA256:${base64Of(await sha256(keyBlob)).replaceAll("=", "")}`;
}

// ── What a signature signs ──────────────────────────────────────────────────

/** Control, format/zero-width, separator and bidi characters, as `beam.ts` refuses them in a file name. */
const CONTROL_OR_BIDI = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;
/** The longest name that a summary shows; a longer one ends with `…`. */
const MAX_SHOWN_CHARS = 64;

/** A name from the bytes, fit for one line of an Ask: invisible characters become `?`, and a long name is cut. */
export function shownName(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes).replace(CONTROL_OR_BIDI, "?");
  const chars = [...text];
  return chars.length > MAX_SHOWN_CHARS ? `${chars.slice(0, MAX_SHOWN_CHARS).join("")}…` : text;
}

/** Strips control/bidi characters from arbitrary text before printing it to a terminal. */
export function sanitizeTerminalText(text: string): string {
  return text.replace(CONTROL_OR_BIDI, "?");
}

/** Short 8-hex-char SHA-256 digest tag so an approver can match the terminal prompt to the Ask screen. */
async function digestTag(data: Uint8Array, sha256: Sha256): Promise<string> {
  const hash = await sha256(data);
  return Array.from(hash.subarray(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** RFC 4252 section 7: the message number of a user authentication request. */
const SSH_MSG_USERAUTH_REQUEST = 50;
/** The method of a public key login, and the host-bound one of OpenSSH 8.9 that adds the host key of the server. */
const PUBLICKEY_METHODS = new Set(["publickey", "publickey-hostbound-v00@openssh.com"]);
const SSHSIG_MAGIC = utf8("SSHSIG");
const SSHSIG_HASHES: Readonly<Record<string, number>> = { sha256: 32, sha512: 64 };

/** The login of `data`, or null when it is no well-formed public key login request. */
function userauthOf(
  data: Uint8Array,
): { user: Uint8Array; keyBlob: Uint8Array; hostKey: Uint8Array | null } | null {
  try {
    const reader = new SshReader(data);
    const sessionId = reader.string();
    if (sessionId.byteLength === 0 || reader.byte() !== SSH_MSG_USERAUTH_REQUEST) return null;
    const user = reader.string();
    if (reader.text() !== "ssh-connection") return null;
    const method = reader.text();
    if (!PUBLICKEY_METHODS.has(method) || !reader.boolean()) return null;
    reader.string();
    const keyBlob = reader.string();
    const hostKey = method === "publickey" ? null : reader.string();
    reader.end();
    return { user, keyBlob, hostKey };
  } catch {
    return null;
  }
}

/** The namespace of an SSHSIG signed message, or null when `data` is no well-formed one. */
function sshsigOf(data: Uint8Array): Uint8Array | null {
  if (!equalBytes(data.subarray(0, SSHSIG_MAGIC.byteLength), SSHSIG_MAGIC)) return null;
  try {
    const reader = new SshReader(data.subarray(SSHSIG_MAGIC.byteLength));
    const namespace = reader.string();
    reader.string();
    const hashAlg = reader.text();
    const hashLength = Object.hasOwn(SSHSIG_HASHES, hashAlg) ? SSHSIG_HASHES[hashAlg] : undefined;
    const hash = reader.string();
    reader.end();
    if (namespace.byteLength === 0 || hashLength !== hash.byteLength) return null;
    return namespace;
  } catch {
    return null;
  }
}

/**
 * What the bytes of a sign request sign, in words that an approver reads: a login (`ssh-auth`), a signed message such
 * as a git commit (`sshsig`), or anything else (`raw`). Each summary carries a short digest tag of `data` (and the
 * server host key fingerprint for host-bound logins) so two requests can always be told apart. Throws for empty or
 * oversized data, and for a login whose key is not `keyBlob`.
 */
export async function describeSignPayload(
  data: Uint8Array,
  keyBlob: Uint8Array,
  sha256: Sha256 = webSha256,
): Promise<SignPayload> {
  if (data.byteLength === 0) throw new Error("the data to sign is empty");
  if (data.byteLength > MAX_SSH_SIGN_DATA)
    throw new Error(`the data to sign has ${data.byteLength} bytes, over ${MAX_SSH_SIGN_DATA}`);
  const tag = await digestTag(data, sha256);
  const login = userauthOf(data);
  if (login !== null) {
    if (!equalBytes(login.keyBlob, keyBlob))
      throw new Error("the login names another key than the one asked");
    const hostPart =
      login.hostKey !== null && login.hostKey.byteLength > 0
        ? ` on host ${await fingerprintOf(login.hostKey, sha256)}`
        : "";
    return { purpose: "ssh-auth", summary: `SSH login as ${shownName(login.user)}${hostPart} (#${tag})` };
  }
  const namespace = sshsigOf(data);
  if (namespace !== null) return { purpose: "sshsig", summary: `SSHSIG ${shownName(namespace)} (#${tag})` };
  return { purpose: "raw", summary: `raw payload (${data.byteLength} bytes, #${tag})` };
}

/** Why `flags` is no flag set for a key of `keyType`, or null. Only RSA keys/certs take the SHA-2 flags. */
export function signFlagsProblem(keyType: string, flags: number): string | null {
  if (!Number.isInteger(flags) || flags < 0) return "the flags are no non-negative integer";
  if (keyType === "ssh-rsa" || keyType === "ssh-rsa-cert-v01@openssh.com")
    return [0, SSH_AGENT_RSA_SHA2_256, SSH_AGENT_RSA_SHA2_512].includes(flags)
      ? null
      : `an ${keyType} key takes the flags 0, ${SSH_AGENT_RSA_SHA2_256} or ${SSH_AGENT_RSA_SHA2_512}, not ${flags}`;
  return flags === 0 ? null : `an ${keyType} key takes no flags, not ${flags}`;
}
