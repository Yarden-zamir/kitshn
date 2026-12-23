import { randomId, type Sessions, allow, steady } from "./session.ts";

// Internal inputs from the reserved parent row. Scope includes the exact requirement and reviewed effects.
export interface Attempt {
  readonly session: string;
  readonly attempt: string;
  readonly scope: string;
  readonly deadline: number;
  readonly maxAgeMs?: number;
}
export type Purpose =
  "access" | "register-browser" | `register-native:${string}` | `key:${string}` | `bind:${string}`;
export type Challenge = {
  nonce: string;
  session: string;
  attempt: string;
  scope: string;
  issued: number;
  expires: number;
  purpose: Purpose;
};
export function issue(s: Sessions, a: Attempt, purpose: Purpose) {
  const login = s.live(a.session);
  const issued = s.now();
  const age = a.maxAgeMs ?? 0;
  steady(Number.isSafeInteger(age) && age >= 0);
  const duration = purpose.startsWith("key:") && age > 0 ? Math.min(age, 120_000) : 120_000;
  const expires = Math.min(issued + duration, login.expires, a.deadline);
  allow(a.attempt && a.scope && Number.isSafeInteger(a.deadline) && expires > issued, {
    reason: "verification-expired",
  });
  if (purpose.startsWith("key:")) {
    const id = purpose.slice(4);
    const key = s.key(login, id);
    allow(!login.device || key.method === "browser" || login.device === id, { reason: "device-not-linked" });
  }
  if (purpose.startsWith("bind:")) {
    allow(!login.device && s.key(login, purpose.slice(5)).method === "native", {
      reason: "device-not-linked",
    });
  }
  const existing = s.sql
    .exec<Challenge>(
      "SELECT * FROM verification_challenges WHERE session=? AND attempt=? AND scope=?",
      a.session,
      a.attempt,
      a.scope,
    )
    .toArray()[0];
  if (
    existing &&
    existing.expires > issued &&
    existing.purpose === purpose &&
    existing.expires <= expires &&
    existing.expires <= existing.issued + duration
  ) {
    return { nonce: existing.nonce, expires: existing.expires };
  }
  const nonce = randomId();
  s.sql.exec(
    "INSERT INTO verification_challenges VALUES(?,?,?,?,?,?,?) ON CONFLICT(session,attempt,scope) DO UPDATE SET nonce=excluded.nonce,issued=excluded.issued,expires=excluded.expires,purpose=excluded.purpose",
    nonce,
    a.session,
    a.attempt,
    a.scope,
    issued,
    expires,
    purpose,
  );
  return { nonce, expires };
}
export function pending(s: Sessions, a: Attempt, nonce: string, purpose: Purpose) {
  const login = s.live(a.session);
  const row = s.sql
    .exec<Challenge>("SELECT * FROM verification_challenges WHERE nonce=?", nonce)
    .toArray()[0];
  allow(
    row &&
      row.session === a.session &&
      row.attempt === a.attempt &&
      row.scope === a.scope &&
      row.purpose === purpose &&
      row.issued <= s.now() &&
      row.expires > s.now() &&
      row.expires <= a.deadline,
    { reason: "verification-expired" },
  );
  if (purpose.startsWith("key:") || purpose.startsWith("bind:"))
    s.key(login, purpose.slice(purpose.indexOf(":") + 1));
  return { row, login };
}
// Run inside the same transaction as the parent answer or enrollment. A thrown refusal rolls back both.
export function take(s: Sessions, a: Attempt, nonce: string, purpose: Purpose) {
  const current = pending(s, a, nonce, purpose);
  s.sql.exec("DELETE FROM verification_challenges WHERE nonce=?", nonce);
  return current;
}
