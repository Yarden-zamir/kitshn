import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  verifySignedCheck,
  type CheckChallenge,
  type CheckTrust,
  reserveSignedCheck,
  validSignedCheck,
  sweepSignedChecks,
  signedCheckSchema,
} from "./signed-check.ts";

const { publicKey, privateKey } = await generateKeyPair("ES256");
const trust: CheckTrust = {
  id: "build",
  revision: "v1",
  issuer: "https://ci.example",
  algorithm: "ES256",
  publicKey: await exportJWK(publicKey),
  predicate: "checks-passed",
  subject: "app",
  maxLifetimeMs: 60000,
};
const challenge: CheckChallenge = {
  audience: "https://home.example/check",
  nonce: "attempt-a",
  effectDigest: "effect-a",
  row: {
    kind: "signed-check",
    predicate: trust.predicate,
    subject: trust.subject,
    issuers: ["build"],
    parameters: { commit: "abc", ref: "main" },
  },
  issuedAt: 10100,
  expiresAt: 30000,
};
const sign = (overrides: Record<string, unknown> = {}) =>
  new SignJWT({
    iss: trust.issuer,
    sub: trust.subject,
    aud: challenge.audience,
    predicate: trust.predicate,
    nonce: challenge.nonce,
    effect_digest: challenge.effectDigest,
    parameters: { ref: "main", commit: "abc" },
    iat: 10,
    exp: 50,
    jti: "one",
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256" })
    .sign(privateKey);

it("caps use at the request deadline while retaining replay protection through JWT expiry", async () => {
  expect(await verifySignedCheck(await sign(), trust, challenge, 11000)).toMatchObject({
    provider: "build",
    revision: "v1",
    issuer: trust.issuer,
    jti: "one",
    nonce: "attempt-a",
    effectDigest: "effect-a",
    validUntil: 30000,
    replayUntil: 50000,
  });
});
it.each([
  { iss: "other" },
  { aud: [challenge.audience, "other"] },
  { sub: "other" },
  { nonce: "other" },
  { effect_digest: "changed" },
  { predicate: "other" },
  { parameters: { ref: "main" } },
  { iat: 9 },
  { iat: 12 },
  { exp: 11 },
  { exp: 71 },
  { jti: "" },
  { jti: undefined },
])("rejects a signed response with mismatched claims %o", async (claims) => {
  expect(await verifySignedCheck(await sign(claims), trust, challenge, 11000)).toBeNull();
});
it("rejects key rotation, removed trust, malformed input and expired challenges", async () => {
  const jwt = await sign();
  const other = await generateKeyPair("ES256");
  expect(
    await verifySignedCheck(jwt, { ...trust, publicKey: await exportJWK(other.publicKey) }, challenge, 11000),
  ).toBeNull();
  expect(await verifySignedCheck(jwt, { ...trust, id: "other" }, challenge, 11000)).toBeNull();
  expect(await verifySignedCheck("bad", trust, challenge, 11000)).toBeNull();
  expect(await verifySignedCheck(jwt, trust, challenge, 30000)).toBeNull();
});

it("reserves one issuer ID atomically, including after the parent deadline", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    signedCheckSchema.forEach((stmt) => db.exec(stmt));
    const sql = {
      exec(text: string, ...args: (string | number)[]) {
        const rows = db.prepare(text).all(...args);
        return { toArray: () => rows };
      },
    } as unknown as SqlStorage;
    const check = (await verifySignedCheck(await sign(), trust, challenge, 11000))!;
    const changed = { ...trust, revision: "v2" };
    expect(reserveSignedCheck(sql, check, changed, challenge, 11000)).toBeNull();
    expect(reserveSignedCheck(sql, check, trust, { ...challenge, nonce: "later" }, 11000)).toBeNull();
    db.exec("BEGIN");
    expect(reserveSignedCheck(sql, check, trust, challenge, 11000)).toBeTruthy();
    db.exec("ROLLBACK");
    const id = reserveSignedCheck(sql, check, trust, challenge, 11000)!;
    expect(validSignedCheck(sql, id, trust, challenge, 11001)).toBe(true);
    expect(validSignedCheck(sql, id, trust, { ...challenge, audience: "other" }, 11001)).toBe(false);
    expect(validSignedCheck(sql, id, changed, challenge, 11001)).toBe(false);
    expect(validSignedCheck(sql, id, trust, challenge, 30000)).toBe(false);
    sweepSignedChecks(sql, 30000);
    const next = { ...challenge, nonce: "attempt-b", expiresAt: 60000 };
    const second = (await verifySignedCheck(await sign({ nonce: next.nonce }), trust, next, 31000))!;
    expect(reserveSignedCheck(sql, second, trust, next, 31000)).toBeNull();
    sweepSignedChecks(sql, 50000);
    expect(db.prepare("SELECT id FROM signed_check_receipts").all()).toEqual([]);
  } finally {
    db.close();
  }
});
