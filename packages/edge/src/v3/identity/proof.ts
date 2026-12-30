import { pending, take, type Attempt } from "./challenge.ts";
import { ceremony, verifyNative, type BrowserVerifier, type NativeKey } from "./enrollment.ts";
import { Refused, accessWindow, randomId, type Sessions, allow, steady } from "./session.ts";

type Method = "native" | "browser" | "access";
export type Verification = Attempt & {
  readonly methods: readonly Method[];
  readonly maxAgeMs: number; // Zero requires one fresh assertion for this attempt.
};
export type Evidence =
  | { method: "access"; token: string }
  | { method: "native"; verifierSession: string; keyId: string; signature: string }
  | {
      method: "browser";
      verifierSession: string;
      keyId: string;
      adapter: BrowserVerifier;
      response: unknown;
    };
type Proof = {
  id: string;
  session: string;
  attempt: string;
  scope: string;
  method: Method;
  key_id: string | null;
  digest: string | null;
  issued: number;
  expires: number;
  reusable: number;
  provider_issued: number | null;
};
function allowed(a: Verification, method: Method) {
  allow(
    a.methods.includes(method) &&
      Number.isSafeInteger(a.maxAgeMs) &&
      a.maxAgeMs >= 0 &&
      (method !== "access" || a.maxAgeMs >= accessWindow),
    { reason: "method-not-allowed" },
  );
}

// The authority selects adapters. An authenticated verifier may confirm another session of
// the same leaf through the parent callback. Only that parent receives the private proof ID.
export async function prove(
  s: Sessions,
  a: Verification,
  nonce: string,
  e: Evidence,
  record: (proofId: string) => boolean,
) {
  allowed(a, e.method);
  const purpose = e.method === "access" ? "access" : (`key:${e.keyId}` as const);
  const { login } = pending(s, a, nonce, purpose);
  let access: Awaited<ReturnType<Sessions["passkey"]>> | undefined;
  let counter: number | undefined;
  if (e.method === "access") {
    access = await s.passkey(e.token, a.session);
  } else {
    const key = s.key(login, e.keyId);
    steady(key.method === e.method);
    if (e.method === "native") {
      allow(!login.device || login.device === e.keyId, { reason: "device-not-linked" });
      await verifyNative(JSON.parse(key.material) as NativeKey, nonce, e.signature);
    } else {
      counter = await e.adapter.assert(ceremony(s, nonce), key.material, e.response);
      steady(Number.isSafeInteger(counter) && counter >= 0);
    }
  }
  s.store.transactionSync(() => {
    const { row, login: current } = take(s, a, nonce, purpose);
    if (access) s.checkPasskey(access, a.session);
    if (e.method !== "access") {
      const verifier = s.live(e.verifierSession);
      allow(
        verifier.member === current.member &&
          verifier.authority === current.authority &&
          (e.method === "browser" || verifier.device === e.keyId),
        { reason: "device-not-linked" },
      );
      const key = s.key(current, e.keyId);
      allow(
        key.method === e.method && (!current.device || e.method === "browser" || current.device === e.keyId),
        { reason: "device-not-linked" },
      );
      if (counter !== undefined && (counter || key.counter)) {
        steady(counter > key.counter);
        s.sql.exec("UPDATE verification_keys SET counter=? WHERE id=?", counter, e.keyId);
      }
    }
    const id = randomId();
    const expires = Math.min(
      current.expires,
      // A reusable proof outlives this request. Each subsequent use checks its own deadline.
      a.maxAgeMs === 0 ? a.deadline : row.issued + a.maxAgeMs,
      access?.expires ?? (a.maxAgeMs === 0 ? row.expires : current.expires),
    );
    allow(expires > s.now(), { reason: "verification-expired" });
    s.sql.exec(
      "INSERT INTO verification_proofs VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      id,
      a.session,
      a.attempt,
      a.scope,
      e.method,
      e.method === "access" ? null : e.keyId,
      access?.digest ?? null,
      row.issued,
      expires,
      Number(a.maxAgeMs > 0),
      access?.issued ?? null,
    );
    allow(record(id) === true, { reason: "request-changed" });
  });
}

/**
 * `away` hears that all but one thing counts: Cloudflare does not answer, so nobody can tell whether it still asks for
 * the passkey itself. Without it, that refuses.
 */
export function checkProof(s: Sessions, a: Verification, id: string, away?: () => void) {
  const login = s.live(a.session);
  const proof = s.sql.exec<Proof>("SELECT * FROM verification_proofs WHERE id=?", id).toArray()[0];
  steady(
    proof &&
      proof.session === login.id &&
      proof.scope === a.scope &&
      proof.issued <= s.now() &&
      proof.expires > s.now() &&
      a.deadline > s.now(),
  );
  allowed(a, proof.method);
  if (proof.method === "access") {
    steady(
      proof.digest &&
        !s.signedOut(proof.digest) &&
        proof.provider_issued &&
        proof.provider_issued >= (s.auth.passkeyTrustedFrom?.() ?? 0) &&
        s.auth.person(login.email, proof.provider_issued)?.member === login.member,
    );
  } else {
    steady(
      proof.key_id &&
        s.key(login, proof.key_id).method === proof.method &&
        (proof.method === "browser" || !login.device || login.device === proof.key_id),
    );
  }
  if (a.maxAgeMs === 0 || !proof.reusable) {
    steady(!proof.reusable && proof.attempt === a.attempt);
  } else steady(proof.issued + a.maxAgeMs > s.now());
  // Last, so whatever else ends it does so during an outage too.
  if (proof.method === "access") {
    let confirmed = false;
    try {
      confirmed = s.auth.passkeyPolicyConfirmed();
    } catch (error) {
      if (!away || !(error instanceof Refused) || error.refusal.reason !== "provider-unreachable")
        throw error;
      away();
      confirmed = true;
    }
    steady(confirmed);
  }
  return {
    method: proof.method,
    expires: Math.min(a.deadline, proof.expires, proof.reusable ? proof.issued + a.maxAgeMs : proof.expires),
    reusable: !!proof.reusable,
  };
}

// The request owner calls this inside its transaction after authenticating the originating
// handle, rechecking the frozen request and reserving the effect. Rollback restores one-use evidence.
export function consumeProof(s: Sessions, a: Verification, id: string) {
  const checked = checkProof(s, a, id);
  if (!checked.reusable) s.sql.exec("DELETE FROM verification_proofs WHERE id=?", id);
}

/** Whether this login has a proof that still runs. Only `checkProof` says whether it counts. */
export const hasProof = (s: Sessions, session: string) =>
  s.sql
    .exec("SELECT 1 FROM verification_proofs WHERE session=? AND expires>? LIMIT 1", session, s.now())
    .toArray().length > 0;

/**
 * When this login last proved itself on a page that said that it opens more than its one command (`window`), and how.
 * Any other proof, such as one of an answer, counts only where it was given.
 */
export function provedLately(
  s: Sessions,
  session: string,
): { at: number; method: Method; device: string | null } | null {
  const rows = s.sql
    .exec<Proof>(
      `SELECT p.* FROM verification_proofs p JOIN request_operation_refs r ON r.parent=substr(p.attempt,1,36)
     WHERE p.session=? AND p.reusable=1 AND p.expires>? AND substr(p.attempt,37,8)=':caller:'
       AND json_extract(r.projection,'$.window')=1 ORDER BY p.issued DESC LIMIT 16`,
      session,
      s.now(),
    )
    .toArray();
  for (const { id, attempt, scope, method, issued: at, key_id: device } of rows)
    try {
      checkProof(
        s,
        { session, attempt, scope, methods: [method], maxAgeMs: accessWindow, deadline: Infinity },
        id,
      );
      return { at, method, device };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
    }
  return null;
}

// Look up prior evidence internally. Never accept a client-provided proof ID.
// Bound the search even when many expired or revoked records await the next sweep.
export function reusableProof(s: Sessions, a: Verification) {
  if (a.maxAgeMs === 0) return null;
  s.live(a.session);
  const candidates = s.sql
    .exec<{ id: string }>(
      `SELECT id FROM verification_proofs WHERE session=? AND scope=? AND reusable=1 AND expires>?
     ORDER BY expires DESC LIMIT 16`,
      a.session,
      a.scope,
      s.now(),
    )
    .toArray();
  for (const { id } of candidates) {
    try {
      return { id, ...checkProof(s, a, id) };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
    }
  }
  return null;
}
