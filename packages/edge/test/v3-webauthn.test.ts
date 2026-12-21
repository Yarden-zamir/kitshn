import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { expect, it } from "vitest";
import { browserVerifier } from "../src/v3/identity/webauthn.ts";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest();
const enc = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const rpId = "home.example.com";
const ceremony = { origin: "https://" + rpId, rpId, challenge: enc(randomBytes(32)) };
const id = randomBytes(32);
const common = { type: "public-key", id: enc(id), rawId: enc(id), clientExtensionResults: {} };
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
function registration(flags = 0x45) {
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
function assertion(flags = 5, crossOrigin = false) {
  const data = client("webauthn.get", crossOrigin);
  const auth = Buffer.concat([sha(rpId), Buffer.from([flags, 0, 0, 0, 1])]);
  const signature = sign("sha256", Buffer.concat([auth, sha(data)]), key.privateKey);
  return {
    ...common,
    response: { signature: enc(signature), clientDataJSON: enc(data), authenticatorData: enc(auth) },
  };
}
it("checks the registered key, relying party, origin, challenge and user verification", async () => {
  const { material, credentialId } = await browserVerifier.register(ceremony, registration());
  expect(credentialId).toBe(common.id);
  const response = assertion();
  expect(await browserVerifier.assert(ceremony, material, response)).toBe(1);
  for (const c of [
    { ...ceremony, challenge: "other" },
    { ...ceremony, origin: "https://other.example", rpId: "other.example" },
    { ...ceremony, rpId: "example.com" },
  ]) {
    await expect(browserVerifier.assert(c, material, response)).rejects.toThrow();
  }
  for (const input of [
    assertion(1),
    assertion(4),
    assertion(5, true),
    { ...response, id: "other", rawId: "other" },
    { ...response, response: { ...response.response, signature: "AAAA" } },
  ]) {
    await expect(browserVerifier.assert(ceremony, material, input)).rejects.toThrow();
  }
  await expect(browserVerifier.register(ceremony, registration(0x41))).rejects.toThrow();
  await expect(
    browserVerifier.register(ceremony, { ...registration(), id: "other", rawId: "other" }),
  ).rejects.toThrow();
});
