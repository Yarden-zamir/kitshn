// The codes and tokens of connected apps: `<prefix>_<payload>.<mac>`. The Worker checks the MAC and the end of a token
// before the Durable Object wakes, so what a stranger makes up costs nothing there. The Durable Object then checks the
// connection. Pure: no Worker binding.
import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { hmacKey } from "../kernel/proxy-tokens.ts";
import { sha256Hex } from "../shared/sha256.ts";

const PREFIX = { code: "kocode", access: "koat", refresh: "kort" } as const;
export type TokenKind = keyof typeof PREFIX;

export interface Claim {
  /** The request of a code, else the connection. */
  readonly id: string;
  /** Which renewal made it. */
  readonly generation: number;
  /** In whole seconds, so it ends up to a second early. */
  readonly expiresAt: number;
}

const DOMAIN = "kitshn-app-token-v1";
const REGISTRATION = "kitshn-app-registration-v1";
/** The key that seals a registration into its client ID. */
export const registrationKey = (masterKey: string) => hmacKey(masterKey, REGISTRATION);

const mac = async (kind: TokenKind, payload: string, issuer: string, masterKey: string) =>
  Buffer.from(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(masterKey, DOMAIN),
      new TextEncoder().encode(`${DOMAIN}\n${kind}\n${issuer}\n${payload}`),
    ),
  );

/** `issuer`: the address of this kitshn, so no other one takes the token, also with the same key. */
export async function sealToken(kind: TokenKind, claim: Claim, issuer: string, masterKey: string) {
  const bytes = Buffer.alloc(40);
  Buffer.from(claim.id.replaceAll("-", ""), "hex").copy(bytes);
  bytes.writeUInt32BE(claim.generation, 16);
  bytes.writeUInt32BE(Math.floor(claim.expiresAt / 1000), 20);
  // Two tokens never look the same, also after a restore of the database brings a generation back.
  Buffer.from(crypto.getRandomValues(new Uint8Array(16))).copy(bytes, 24);
  const payload = bytes.toString("base64url");
  return `${PREFIX[kind]}_${payload}.${(await mac(kind, payload, issuer, masterKey)).toString("base64url")}`;
}

/** The claim of a token that this kitshn made and that still counts, or null. */
export async function openToken(
  kind: TokenKind,
  token: string,
  issuer: string,
  masterKey: string,
  now: number,
): Promise<Claim | null> {
  const match = /^([a-z]+)_([A-Za-z0-9_-]{54})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (match?.[1] !== PREFIX[kind]) return null;
  const given = Buffer.from(match[3]!, "base64url");
  if (!timingSafeEqual(given, await mac(kind, match[2]!, issuer, masterKey))) return null;
  const bytes = Buffer.from(match[2]!, "base64url");
  const id = bytes.toString("hex", 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const claim = { id, generation: bytes.readUInt32BE(16), expiresAt: bytes.readUInt32BE(20) * 1000 };
  return claim.expiresAt > now ? claim : null;
}

export const tokenDigest = (token: string) => sha256Hex(token);
