import { base64url } from "jose";
import { pending, take, type Attempt } from "./challenge.ts";
import { allow, decoded, digest, type Sessions, wellFormed } from "./session.ts";

export interface BrowserCeremony {
  readonly origin: string;
  readonly rpId: string;
  readonly challenge: string;
}
// An audited WebAuthn server adapter must verify exact origin, RP ID, challenge, ceremony type,
// UP and UV, credential ownership and signature. Persist the credential ID and COSE public key
// together in material. Never report hardware assurance for a synced credential.
export interface BrowserVerifier {
  register(
    expected: BrowserCeremony,
    response: unknown,
  ): Promise<{ credentialId: string; material: string; counter: number }>;
  assert(expected: BrowserCeremony, material: string, response: unknown): Promise<number>;
}
export const ceremony = (s: Sessions, nonce: string): BrowserCeremony => ({
  origin: s.auth.origin,
  rpId: new URL(s.auth.origin).hostname,
  challenge: nonce,
});

export type NativeKey = { algorithm: "ES256" | "RS256"; spki: string };
export const fingerprint = (key: NativeKey) => digest(JSON.stringify([key.algorithm, key.spki]));

// SPKI DER and signatures use unpadded base64url. Sign the decoded 32-byte nonce.
// Secure Enclave uses P1363 r||s, Windows Hello uses RSA PKCS#1 v1.5 with SHA-256.
export async function verifyNative(key: NativeKey, nonce: string, signature: string) {
  wellFormed(key.algorithm === "ES256" || key.algorithm === "RS256");
  const ec = key.algorithm === "ES256";
  const algorithm = ec
    ? { name: "ECDSA", namedCurve: "P-256" }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const [spki, proof, signed] = decoded(() =>
    [key.spki, signature, nonce].map((text) => base64url.decode(text)),
  ) as [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>];
  const publicKey = await crypto.subtle
    .importKey("spki", spki, algorithm, true, ["verify"])
    .catch(() => null);
  wellFormed(publicKey);
  wellFormed(
    base64url.encode(new Uint8Array((await crypto.subtle.exportKey("spki", publicKey)) as ArrayBuffer)) ===
      key.spki,
  );
  if (!ec) wellFormed((publicKey.algorithm as { modulusLength: number }).modulusLength >= 2048);
  allow(await crypto.subtle.verify({ name: algorithm.name, hash: "SHA-256" }, publicKey, proof, signed), {
    reason: "wrong-key",
  });
}

type Enrollment = {
  attempt: Attempt;
  nonce: string;
  passkeyToken: string;
  // Confirm the actual fingerprint against the independent review. Recheck the live enrollment request.
  accept: (id: string) => boolean;
};
// Called only after independent proof and approval in the enrollment transaction.
// Never free another person's key or remove a revocation under the current authority.
function retireSupersededKeys(s: Sessions, login: { member: string; authority: string }, id: string) {
  s.sql.exec(
    "DELETE FROM verification_keys WHERE member=? AND authority<>? AND id=?",
    login.member,
    login.authority,
    id,
  );
  s.sql.exec(
    "DELETE FROM verification_keys WHERE id IN (SELECT id FROM verification_keys WHERE member=? AND authority<>? LIMIT 32)",
    login.member,
    login.authority,
  );
}
export async function enrollNative(s: Sessions, e: Enrollment, key: NativeKey, signature: string) {
  const id = fingerprint(key);
  const purpose = `register-native:${id}` as const;
  pending(s, e.attempt, e.nonce, purpose);
  const evidence = await s.passkey(e.passkeyToken, e.attempt.session);
  await verifyNative(key, e.nonce, signature);
  return s.store.transactionSync(() => {
    const { login } = take(s, e.attempt, e.nonce, purpose);
    s.checkPasskey(evidence, login.id);
    allow(!login.device && fingerprint(key) === id && e.accept(id) === true, { reason: "trust-refused" });
    retireSupersededKeys(s, login, id);
    s.sql.exec(
      "INSERT INTO verification_keys VALUES(?,?,?,?,?,0,0)",
      id,
      login.member,
      login.authority,
      "native",
      JSON.stringify({ algorithm: key.algorithm, spki: key.spki }),
    );
    s.sql.exec("UPDATE auth_sessions SET device=? WHERE id=?", id, login.id);
    return id;
  });
}
export async function enrollBrowser(s: Sessions, e: Enrollment, adapter: BrowserVerifier, response: unknown) {
  pending(s, e.attempt, e.nonce, "register-browser");
  const evidence = await s.passkey(e.passkeyToken, e.attempt.session);
  const key = await adapter.register(ceremony(s, e.nonce), response);
  const id = digest(JSON.stringify(["browser", key.credentialId]));
  return s.store.transactionSync(() => {
    const { login } = take(s, e.attempt, e.nonce, "register-browser");
    s.checkPasskey(evidence, login.id);
    allow(
      key.credentialId &&
        key.material &&
        Number.isSafeInteger(key.counter) &&
        key.counter >= 0 &&
        e.accept(id) === true,
      { reason: "trust-refused" },
    );
    retireSupersededKeys(s, login, id);
    s.sql.exec(
      "INSERT INTO verification_keys VALUES(?,?,?,?,?,?,0)",
      id,
      login.member,
      login.authority,
      "browser",
      key.material,
      key.counter,
    );
    return id;
  });
}

// Reconnect a previously enrolled Desktop after a fresh Access login. This challenge
// establishes the binding only. It cannot satisfy a verification requirement.
export async function bindNative(s: Sessions, a: Attempt, id: string, nonce: string, signature: string) {
  const purpose = `bind:${id}` as const;
  const { login } = pending(s, a, nonce, purpose);
  const key = s.key(login, id);
  allow(!login.device && key.method === "native", { reason: "device-not-linked" });
  await verifyNative(JSON.parse(key.material) as NativeKey, nonce, signature);
  return s.store.transactionSync(() => {
    const current = take(s, a, nonce, purpose).login;
    allow(!current.device && s.key(current, id).material === key.material, { reason: "device-removed" });
    s.sql.exec("UPDATE auth_sessions SET device=? WHERE id=?", id, current.id);
    return s.current(current.id);
  });
}
