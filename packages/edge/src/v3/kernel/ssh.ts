// The SSH user CA of `exec.ssh` (K-638): an Ed25519 key that the kernel makes once and keeps sealed in
// its `secrets` table, and the OpenSSH user certificates that it signs (PROTOCOL.certkeys of OpenSSH). The daemon writes
// the public line to the file that sshd reads as `TrustedUserCAKeys`. WebCrypto only, so workerd and Node both run it.

const encoder = new TextEncoder();
const ED25519 = "ssh-ed25519";
/** The user certificate type of PROTOCOL.certkeys. */
const SSH_CERT_TYPE_USER = 1;
/** The critical options of every certificate, in the lexical order of their names. The daemon dials sshd on loopback. */
const CRITICAL_OPTIONS = [["source-address", "127.0.0.1/32,::1/128"]] as const;
/** The extensions of every certificate, in the lexical order that OpenSSH requires. */
const EXTENSIONS = ["permit-port-forwarding", "permit-pty"] as const;
/** The OpenSSH key types whose user keys get a certificate: the type of the public key, then `-cert-v01@openssh.com`. */
const KEY_TYPES = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
] as const;

const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const unbase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** The SSH wire `string`: a u32 length, then the bytes. */
function sshString(bytes: Uint8Array | string): Uint8Array {
  const body = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  const out = new Uint8Array(4 + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength);
  out.set(body, 4);
  return out;
}

function uint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function uint64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value);
  return out;
}

const concat = (parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

/** The key blob of an Ed25519 public key. */
const ed25519Blob = (raw: Uint8Array) => concat([sshString(ED25519), sshString(raw)]);

/** The CA as the `secrets` table keeps it: the PKCS #8 private key and the raw public key, in base64. */
export interface StoredCa {
  readonly pkcs8: string;
  readonly publicKey: string;
}

/** A new CA key pair, to store sealed. */
export async function newSshCa(): Promise<StoredCa> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { pkcs8: base64(pkcs8), publicKey: base64(raw) };
}

/** What comes before the 32 bytes of an Ed25519 private key in PKCS #8. */
const PKCS8_ED25519 = unbase64("MC4CAQAwBQYDK2VwBCIEIA==");

/**
 * The CA of one machine (K-638). Its key comes from the stored one and the card of the machine, so there is nothing more
 * to keep, and a certificate for one machine says nothing on another. The stored key itself signs no certificate.
 */
export async function machineCa(stored: StoredCa, placeId: string): Promise<StoredCa> {
  const seed = await crypto.subtle.importKey("raw", unbase64(stored.pkcs8), "HKDF", false, ["deriveBits"]);
  const info = encoder.encode(`kitshn ssh user ca\n${placeId}`);
  const own = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
    seed,
    256,
  );
  const pkcs8 = concat([PKCS8_ED25519, new Uint8Array(own)]);
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  const { x } = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  const publicKey = x!.replaceAll("-", "+").replaceAll("_", "/").padEnd(44, "=");
  return { pkcs8: base64(pkcs8), publicKey };
}

/** The OpenSSH public key line of the CA, for `TrustedUserCAKeys`. */
export const caPublicLine = (ca: StoredCa) =>
  `${ED25519} ${base64(ed25519Blob(unbase64(ca.publicKey)))} kitshn`;

/** The fields of a key blob after its type: one for Ed25519 (the key), two for ECDSA (curve, point) and RSA (e, n). */
const KEY_FIELDS: Readonly<Record<(typeof KEY_TYPES)[number], number>> = {
  "ssh-ed25519": 1,
  "ecdsa-sha2-nistp256": 2,
  "ecdsa-sha2-nistp384": 2,
  "ecdsa-sha2-nistp521": 2,
  "ssh-rsa": 2,
};

/** The SSH wire `string`s that fill `blob` from end to end. Throws when a length runs past the end. */
function sshStrings(blob: Uint8Array): Uint8Array[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const fields: Uint8Array[] = [];
  let offset = 0;
  while (offset < blob.byteLength) {
    if (offset + 4 > blob.byteLength) throw new Error("The SSH public key ends inside a length.");
    const length = view.getUint32(offset);
    if (offset + 4 + length > blob.byteLength) throw new Error("The SSH public key ends inside a field.");
    fields.push(blob.subarray(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  return fields;
}

/**
 * A public key line that `exec.ssh` takes, split into its type and its key blob. Throws on anything else: a type that
 * kitshn does not sign, text that is no base64, a blob whose lengths do not fit, or a blob with the wrong fields.
 */
export function parsePublicKey(line: string): {
  readonly type: (typeof KEY_TYPES)[number];
  readonly blob: Uint8Array;
} {
  const [type, data] = line.trim().split(" ");
  const known = KEY_TYPES.find((each) => each === type);
  if (known === undefined || data === undefined)
    throw new Error("The SSH public key is of no type that kitshn signs.");
  let blob: Uint8Array;
  try {
    blob = unbase64(data);
  } catch {
    throw new Error("The SSH public key is no base64.");
  }
  const [inner, ...fields] = sshStrings(blob);
  if (inner === undefined || new TextDecoder().decode(inner) !== known)
    throw new Error("The SSH public key names another type inside.");
  if (fields.length !== KEY_FIELDS[known] || fields.some((field) => field.byteLength === 0))
    throw new Error("The SSH public key does not hold the fields of its type.");
  if (known === ED25519 && fields[0]!.byteLength !== 32)
    throw new Error("An Ed25519 public key holds 32 bytes.");
  return { type: known, blob };
}

/**
 * An OpenSSH user certificate of `publicKey` for one principal, valid from `validAfter` to `validBefore` (epoch ms),
 * good for the addresses of `CRITICAL_OPTIONS`, with `permit-pty` and `permit-port-forwarding`. Answers the certificate
 * line.
 */
export async function signUserCertificate(
  ca: StoredCa,
  request: {
    readonly publicKey: string;
    readonly principal: string;
    readonly keyId: string;
    readonly validAfter: number;
    readonly validBefore: number;
  },
): Promise<string> {
  const { type, blob } = parsePublicKey(request.publicKey);
  const certType = `${type}-cert-v01@openssh.com`;
  // The fields of the public key follow its type string; the certificate carries them as they are.
  const typeLength = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(0);
  const keyFields = blob.subarray(4 + typeLength);
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const serial = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigUint64(0);
  const seconds = (ms: number) => BigInt(Math.floor(ms / 1000));
  const signed = concat([
    sshString(certType),
    sshString(nonce),
    keyFields,
    uint64(serial),
    uint32(SSH_CERT_TYPE_USER),
    sshString(request.keyId),
    sshString(sshString(request.principal)),
    uint64(seconds(request.validAfter)),
    uint64(seconds(request.validBefore)),
    // The value is a string of its own inside the string of the option.
    sshString(
      concat(CRITICAL_OPTIONS.flatMap(([name, value]) => [sshString(name), sshString(sshString(value))])),
    ),
    sshString(concat(EXTENSIONS.flatMap((name) => [sshString(name), sshString(new Uint8Array(0))]))),
    sshString(new Uint8Array(0)),
    sshString(ed25519Blob(unbase64(ca.publicKey))),
  ]);
  const key = await crypto.subtle.importKey("pkcs8", unbase64(ca.pkcs8), { name: "Ed25519" }, false, [
    "sign",
  ]);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, signed));
  const cert = concat([signed, sshString(concat([sshString(ED25519), sshString(signature)]))]);
  return `${certType} ${base64(cert)} ${request.keyId.split(" ").join("-")}`;
}
