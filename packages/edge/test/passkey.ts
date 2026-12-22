import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

/** A software passkey of `home.example.com`: it registers and signs for the challenge that `ceremony` holds. */

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest();
const enc = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const rpId = "home.example.com";
/** A test sets `challenge` to the nonce that the server gave it. */
export const ceremony = { origin: "https://" + rpId, rpId, challenge: enc(randomBytes(32)) };
const id = randomBytes(32);
export const common = { type: "public-key", id: enc(id), rawId: enc(id), clientExtensionResults: {} };
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = key.publicKey.export({ format: "jwk" });
const cose = isoCBOR.encode(
  new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
    [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
  ]),
);
const client = (type: string, crossOrigin = false) =>
  Buffer.from(JSON.stringify({ ...ceremony, type, crossOrigin }));
export function registration(flags = 0x45) {
  const authData = Buffer.concat([
    sha(rpId),
    Buffer.from([flags]),
    Buffer.alloc(20),
    Buffer.from([0, id.length]),
    id,
    cose,
  ]);
  const attestationObject = isoCBOR.encode(
    new Map<string, string | Uint8Array | Map<string, string>>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", new Uint8Array(authData)],
    ]),
  );
  return {
    ...common,
    response: { attestationObject: enc(attestationObject), clientDataJSON: enc(client("webauthn.create")) },
  };
}
export function assertion(flags = 5, crossOrigin = false) {
  const data = client("webauthn.get", crossOrigin);
  const auth = Buffer.concat([sha(rpId), Buffer.from([flags, 0, 0, 0, 1])]);
  const signature = sign("sha256", Buffer.concat([auth, sha(data)]), key.privateKey);
  return {
    ...common,
    response: { signature: enc(signature), clientDataJSON: enc(data), authenticatorData: enc(auth) },
  };
}
