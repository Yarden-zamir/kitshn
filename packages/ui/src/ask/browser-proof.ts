import type { RequestResponse } from "@kitshn/core/client";
import { check, type Identity, passkeyLogin } from "./identity.ts";

function bytes(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}
async function digest(value: string[]) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))),
  );
}
async function keyId(credential: Credential) {
  const hash = await digest(["browser", credential.id]);
  return btoa(String.fromCharCode(...hash))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function supportsBrowserKey() {
  return (
    window.isSecureContext &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.prototype.toJSON === "function" &&
    !!navigator.credentials
  );
}

export async function enroll(client: Identity, signal: AbortSignal) {
  check(supportsBrowserKey());
  await passkeyLogin(signal);
  await client.refresh(signal);
  const { nonce, expires } = await client.challenge("register-browser", null, {}, signal);
  const { installation, member, email } = client.account;
  const credential = await navigator.credentials.create({
    signal,
    publicKey: {
      challenge: bytes(nonce),
      rp: { id: location.hostname, name: "Kitshn" },
      user: { id: await digest([installation, member]), name: email, displayName: email },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: expires - Date.now(),
    },
  });
  check(credential instanceof PublicKeyCredential && Date.now() < expires);
  const response = await client.send("enroll", { nonce, credential: credential.toJSON() }, signal, true);
  check(response.keyId === (await keyId(credential)));
}

export async function prove(
  client: Identity,
  response: RequestResponse,
  signal: AbortSignal,
  { purpose, code, requirement }: { purpose: string; code?: string; requirement?: string },
) {
  const extra = { ...(code && { code }), ...(requirement && { requirement }) };
  const { nonce, expires } = await client.challenge(purpose, response, extra, signal);
  const body = { nonce, purpose, response, ...extra };
  if (purpose === "access") {
    check((await client.send("respond", body, signal, true)).accepted === true);
    return;
  }
  check(supportsBrowserKey());
  const credential = await navigator.credentials.get({
    signal,
    publicKey: {
      challenge: bytes(nonce),
      rpId: location.hostname,
      userVerification: "required",
      timeout: expires - Date.now(),
    },
  });
  check(
    credential instanceof PublicKeyCredential &&
      purpose === "key:" + (await keyId(credential)) &&
      Date.now() < expires,
  );
  check(
    (await client.send("respond", { ...body, credential: credential.toJSON() }, signal)).accepted === true,
  );
}
