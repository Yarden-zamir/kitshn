import { base64url, type RequestResponse, unbase64url } from "@kitshn/core/client";
import { check, type Identity, NotSent, passkeyLogin } from "./identity.ts";

/** A person needs about this long to touch their key. With less time left, a new challenge is worth its trip. */
const SIGN_MS = 20_000;

async function digest(value: string[]) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))),
  );
}
async function keyId(credential: Credential) {
  return base64url(await digest(["browser", credential.id]));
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
      challenge: unbase64url(nonce),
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

export type Proving = { readonly purpose: string; readonly requirement?: string };
export type Challenge = Awaited<ReturnType<Identity["challenge"]>>;
/** The person proves it is them, and the same call gives their answer. `NotSent`: nothing went out. */
export async function answerProved(
  client: Identity,
  response: RequestResponse,
  signal: AbortSignal,
  proving: Proving,
  /** One that was fetched as the request came on screen. */
  early?: Challenge | null,
) {
  const body = { response, viewer: client.account.member, ...proving };
  if (proving.purpose === "access")
    return check((await client.send("answer", body, signal, true)).accepted === true);
  const signed = await sign(client, response, signal, proving, early).catch((error: unknown) => {
    throw new NotSent(error);
  });
  check((await client.send("answer", { ...body, ...signed }, signal)).accepted === true);
}

/** A key of this browser signs the challenge of kitshn, so this has to exist before. */
async function sign(
  client: Identity,
  response: RequestResponse,
  signal: AbortSignal,
  { purpose, ...extra }: Proving,
  early?: Challenge | null,
) {
  check(supportsBrowserKey());
  const { nonce, expires } =
    early && early.expires > Date.now() + SIGN_MS
      ? early
      : await client.challenge(purpose, response, extra, signal);
  const credential = await navigator.credentials.get({
    signal,
    publicKey: {
      challenge: unbase64url(nonce),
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
  return { nonce, credential: credential.toJSON() };
}
