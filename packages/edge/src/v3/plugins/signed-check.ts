import { canonicalJson, type SignedCheckRow } from "@kitshn/core";
import { importJWK, jwtVerify, type JWK } from "jose";

/** Selected by the authority from the owner's current trust settings, never from JWT headers. */
export interface CheckTrust {
  readonly id: string;
  readonly revision: string;
  readonly issuer: string;
  readonly algorithm: "ES256" | "RS256" | "EdDSA";
  readonly publicKey: JWK;
  readonly predicate: string;
  readonly subject: string;
  readonly maxLifetimeMs: number;
}

export interface CheckChallenge {
  readonly audience: string;
  readonly nonce: string;
  readonly effectDigest: string;
  readonly row: SignedCheckRow;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

const timestamp = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * Verify outside the storage transaction. Before accepting, compare the challenge and trust
 * revision again and reserve (issuer, jti) through replayUntil in the same transaction as
 * the answer. This result cannot prove a login, user verification or approval.
 */
export async function verifySignedCheck(
  jwt: string,
  trust: CheckTrust,
  challenge: CheckChallenge,
  now: number,
) {
  const { issuer, algorithm, publicKey, predicate, subject, maxLifetimeMs } = trust;
  const { audience, nonce, effectDigest, row, issuedAt, expiresAt } = challenge;
  if (
    !timestamp(now) ||
    !timestamp(issuedAt) ||
    !timestamp(expiresAt) ||
    issuedAt > now ||
    now >= expiresAt ||
    !timestamp(maxLifetimeMs) ||
    !maxLifetimeMs ||
    !issuer ||
    !trust.id ||
    !trust.revision ||
    !audience ||
    !nonce ||
    !effectDigest ||
    !row.issuers.includes(trust.id) ||
    row.predicate !== predicate ||
    row.subject !== subject ||
    !["ES256", "RS256", "EdDSA"].includes(algorithm) ||
    publicKey.d !== undefined ||
    publicKey.kty === "oct" ||
    (publicKey.alg !== undefined && publicKey.alg !== algorithm) ||
    (publicKey.use !== undefined && publicKey.use !== "sig")
  )
    return null;
  try {
    const key = await importJWK(publicKey, algorithm);
    const { payload } = await jwtVerify(jwt, key, {
      issuer,
      audience,
      subject,
      algorithms: [algorithm],
      currentDate: new Date(now),
      requiredClaims: ["iat", "exp", "jti"],
    });
    const { iat, exp, jti } = payload;
    if (
      !timestamp(iat) ||
      !timestamp(exp) ||
      !timestamp(exp * 1000) ||
      iat < Math.floor(issuedAt / 1000) ||
      iat * 1000 > now ||
      exp * 1000 <= now ||
      (exp - iat) * 1000 > maxLifetimeMs ||
      typeof jti !== "string" ||
      !jti.trim() ||
      payload.aud !== audience ||
      payload.nonce !== nonce ||
      payload.effect_digest !== effectDigest ||
      payload.predicate !== predicate ||
      canonicalJson(payload.parameters) !== canonicalJson(row.parameters)
    )
      return null;
    return {
      provider: trust.id,
      binding: canonicalJson(challenge),
      revision: trust.revision,
      issuer,
      jti,
      nonce,
      effectDigest,
      validUntil: Math.min(exp * 1000, expiresAt),
      replayUntil: exp * 1000,
    };
  } catch {
    // Never log signed input or reflect provider errors into an approval surface.
    return null;
  }
}

export const signedCheckSchema = [
  `CREATE TABLE IF NOT EXISTS signed_check_receipts (
     issuer TEXT NOT NULL, jti TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
     provider TEXT NOT NULL, revision TEXT NOT NULL, binding TEXT NOT NULL, valid_until INTEGER NOT NULL, replay_until INTEGER NOT NULL,
     PRIMARY KEY (issuer, jti), CHECK (valid_until <= replay_until)
   ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS signed_check_expiry ON signed_check_receipts(replay_until)",
] as const;

type Checked = NonNullable<Awaited<ReturnType<typeof verifySignedCheck>>>;

/** Call inside the request's answer transaction with the current server-side row and trust. */
export function reserveSignedCheck(
  sql: SqlStorage,
  result: Checked,
  current: CheckTrust,
  challenge: CheckChallenge,
  now: number,
) {
  if (
    !timestamp(now) ||
    now < challenge.issuedAt ||
    now >= challenge.expiresAt ||
    now >= result.validUntil ||
    current.id !== result.provider ||
    current.issuer !== result.issuer ||
    current.revision !== result.revision ||
    result.nonce !== challenge.nonce ||
    result.effectDigest !== challenge.effectDigest ||
    result.binding !== canonicalJson(challenge)
  )
    return null;
  const id = crypto.randomUUID();
  const inserted = sql
    .exec(
      `INSERT INTO signed_check_receipts
    (issuer,jti,id,provider,revision,binding,valid_until,replay_until)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(issuer,jti) DO NOTHING RETURNING id`,
      result.issuer,
      result.jti,
      id,
      result.provider,
      result.revision,
      result.binding,
      result.validUntil,
      result.replayUntil,
    )
    .toArray();
  return inserted.length === 1 ? id : null;
}

export function validSignedCheck(
  sql: SqlStorage,
  id: string,
  current: CheckTrust,
  challenge: CheckChallenge,
  now: number,
) {
  return (
    timestamp(now) &&
    challenge.issuedAt <= now &&
    now < challenge.expiresAt &&
    sql
      .exec(
        `SELECT 1 FROM signed_check_receipts WHERE id=? AND provider=? AND revision=? AND issuer=?
    AND binding=? AND valid_until>?`,
        id,
        current.id,
        current.revision,
        current.issuer,
        canonicalJson(challenge),
        now,
      )
      .toArray().length === 1
  );
}

export function sweepSignedChecks(sql: SqlStorage, now: number) {
  sql.exec(
    `DELETE FROM signed_check_receipts WHERE id IN (
    SELECT id FROM signed_check_receipts WHERE replay_until<=? ORDER BY replay_until LIMIT 32
  )`,
    now,
  );
}
