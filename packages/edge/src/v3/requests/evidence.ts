import {
  BROWSER_VERIFICATION_METHOD,
  canonicalJson,
  supportsVerification,
  type MemberId,
  type PolicyCall,
  type VerificationRow,
} from "@kitshn/core";
import { checkProof, consumeProof, reusableProof, type Verification } from "../identity/proof.ts";
import { digest, Refused, type Sessions, steady } from "../identity/session.ts";
import { rowId, type Plan } from "./planning.ts";
import type { Answer, Review, Row } from "./authority.ts";

export const methods = {
  access: "access-passkey",
  native: "trusted-device",
  browser: BROWSER_VERIFICATION_METHOD,
} as const;
export function live(s: Sessions, ref: string, leaf: string) {
  try {
    return s.current(ref).member === leaf;
  } catch (e) {
    if (e instanceof Refused) return false;
    throw e;
  }
}

export function verification(
  plan: Plan,
  review: Review,
  row: Row,
  rule: VerificationRow,
  leaf: string,
  session: string,
): Verification {
  const caller = row.kind === "verification";
  if (caller) steady(review.attempt?.sessionRef === session && leaf === review.origin.caller);
  const { settings } = plan;
  const enabled = settings
    .methods(leaf as MemberId)
    .filter((m) => supportsVerification(rule, m, settings.defaultAgeMs));
  const available = (Object.keys(methods) as (keyof typeof methods)[]).filter((method) =>
    enabled.some((m) => m.id === methods[method]),
  );
  const maxAgeMs = rule.maxAgeMs ?? settings.defaultAgeMs;
  const scope = digest(
    canonicalJson([review.scopeDigest, row.id, leaf, rule, maxAgeMs, caller ? "caller" : "answer"]),
  );
  // The reusable scope deliberately omits the random request/attempt IDs. Fresh proof never does.
  return {
    session,
    scope,
    deadline: review.expiresAt,
    methods: available,
    maxAgeMs,
    attempt:
      review.id +
      (caller ? ":caller:" : ":answer:") +
      digest(canonicalJson([row.nonce, caller ? review.attempt!.attemptId : session, scope])),
  };
}

export function callerProof(
  s: Sessions,
  plan: Plan,
  review: Review,
  row: Row,
  answer: Answer,
  away?: () => void,
) {
  const rule = plan.rows.get(row.id);
  if (
    !answer.evidenceRef ||
    !review.attempt ||
    rule?.kind !== "verification" ||
    answer.leaf !== review.origin.caller
  )
    return null;
  const a = verification(plan, review, row, rule, answer.leaf, review.attempt.sessionRef);
  try {
    const proof = checkProof(s, a, answer.evidenceRef, away);
    return proof.expires >= answer.validUntil ? { proof, a, id: answer.evidenceRef } : null;
  } catch (e) {
    if (e instanceof Refused) return null;
    throw e;
  }
}

// Obtain answer proofs from the approver's own session, even when they also initiated the action.
// A recorded answer must use exactly the proof IDs accepted with it, never later evidence.
type Bundle = { session: string; ids: Record<string, string> };
/** Before the key of a proof that counts at the moment of the yes (`PolicyCall.approversProve`). */
const YES = "yes:";
export function answerProofs(
  s: Sessions,
  plan: Plan,
  review: Review,
  candidate?: { row: Row; leaf: string; session: string | null },
  /** Hears that a recorded yes waits for Cloudflare (`checkProof`). It counts here, and must not release anything. */
  away?: () => void,
  /** The candidate may wait for Cloudflare too. Only for what is missing, and never for an answer. */
  planned = false,
) {
  const missing = new Map<string, VerificationRow>();
  const proofs = new Map<string, Verification>();
  let validUntil = review.expiresAt;
  const ids: Record<string, string> = {};
  const verified: PolicyCall["verified"] = (leaf, rule, method) => {
    const fresh = candidate?.leaf === leaf;
    const row = fresh
      ? candidate.row
      : review.rows.find((r) => r.kind === "approval" && r.answer?.leaf === leaf);
    if (!row) return false;
    const ref = row.answer?.evidenceRef;
    const bundle: Bundle | null = ref ? JSON.parse(ref) : null;
    const session = fresh ? candidate.session : bundle?.session;
    const key = rowId(rule);
    // It proves that they were there as they said yes. So the yes stands for as long as the request.
    const once = rule === plan.approversProve;
    // To sign out everywhere takes it back, as it ends each login.
    if (once && !fresh)
      return bundle?.ids[YES + key] !== undefined && s.standsSince(leaf, row.answer?.at ?? 0);
    if (fresh) missing.set(key, rule);
    if (!session || !live(s, session, leaf)) return false;
    const own = verification(plan, review, row, rule, leaf, session);
    const prove = plan.approversProve;
    // One verification for this request alone counts for the share of the approver too, where it lasts as long there. A
    // share with a longer time gets its own, or the yes would end too early.
    const both =
      !once && prove && supportsVerification(rule, method, own.maxAgeMs)
        ? [verification(plan, review, row, prove, leaf, session)].filter((a) => a.maxAgeMs === own.maxAgeMs)
        : [];
    // Try the newest submission first, even when a revoked assertion lasts longer.
    // A recorded answer can only use the original, row-bound evidence.
    function accept(id: string | undefined, a = own) {
      if (!id) return false;
      try {
        const proof = checkProof(s, a, id, fresh && !planned ? undefined : away);
        if (methods[proof.method] !== method.id) return false;
        proofs.set(id, a);
        if (once) {
          missing.delete(key);
          ids[YES + key] = id;
        } else if (fresh) {
          missing.delete(key);
          ids[key] = id;
          validUntil = Math.min(validUntil, proof.expires);
        }
        return true;
      } catch (e) {
        if (e instanceof Refused) return false;
        throw e;
      }
    }
    if (!fresh) return [own, ...both].some((a) => accept(bundle?.ids[key], a));
    const candidates = [own, ...both].flatMap((a) =>
      s.sql
        .exec<{ id: string }>(
          `SELECT id FROM verification_proofs WHERE session=? AND attempt=? AND scope=? AND expires>?
           ORDER BY issued DESC, rowid DESC LIMIT 16`,
          session,
          a.attempt,
          a.scope,
          review.now,
        )
        .toArray()
        .map(({ id }) => ({ id, a })),
    );
    // One of another request says nothing about this one.
    return candidates.some(({ id, a }) => accept(id, a)) || (!once && accept(reusableProof(s, own)?.id));
  };
  return {
    verified,
    missing,
    proofs,
    evidence: () => ({
      validUntil,
      evidenceRef: Object.keys(ids).length ? JSON.stringify({ session: candidate!.session, ids }) : null,
    }),
  };
}

export function consume(s: Sessions, plan: Plan, review: Review) {
  const held = answerProofs(s, plan, review);
  const answers = new Map<MemberId, MemberId>();
  const verified = new Map<string, string>();
  const checks = new Set<string>();
  for (const row of review.rows) {
    const rule = plan.rows.get(row.id);
    steady(row.answer && rule);
    if (rule.kind === "approval") answers.set(rule.memberId, row.answer.leaf as MemberId);
    else if (rule.kind === "signed-check") checks.add(row.id);
    else {
      const current = callerProof(s, plan, review, row, row.answer);
      steady(current);
      verified.set(row.id, methods[current.proof.method]);
      held.proofs.set(current.id, current.a);
    }
  }
  const result = plan.evaluate(
    answers,
    held.verified,
    (leaf, rule, m) => leaf === review.origin.caller && verified.get(rowId(rule)) === m.id,
    (rule) => (checks.has(rowId(rule)) ? "ready" : "unavailable"),
  );
  steady(result.verdict === "run");
  for (const [id, a] of held.proofs) consumeProof(s, a, id);
}
