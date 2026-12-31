// "Show all shares here" (`access/shares-after-a-passkey`): a person whose control waits only for their own passkey reads who
// has access to one Room or card, after that passkey. They never read more than the same share without it shows.
import {
  asTarget,
  callerLeaves,
  normalizeWireRequirements,
  type CardId,
  cardTarget,
  type RoomId,
  roomTarget,
  effectiveAudience,
  hasFullControl,
  inheritanceChain,
  isActive,
  leavesOf,
  ordinaryConditions,
  targetKey,
  type Graph,
  type MemberId,
  type Target,
} from "@kitshn/core";
import type { identitySnapshot } from "../db/identity-store.ts";
import { reusableProof } from "../identity/proof.ts";
import { accessWindow, digest, randomId, Refused, type Sessions } from "../identity/session.ts";
import { policyInput, policyMap, type PolicyMap } from "./map.ts";

type Snapshot = ReturnType<typeof identitySnapshot>;
const controls = (graph: Graph, target: Target, member: MemberId, now: number) => {
  const leaves = callerLeaves(graph, member);
  return effectiveAudience(graph, target, now).grants.some(
    (grant) => leaves.has(grant.leafId) && hasFullControl(grant) && grant.asks === null,
  );
};
/** The shares that give this person control of the target, and that wait for nothing but their login with a passkey. */
export function waitsForPasskey(
  { display, authority, sources }: Pick<PolicyMap, "display" | "authority" | "sources">,
  member: MemberId,
  target: Target,
  now: number,
  defaultAgeMs: number,
) {
  const { targetKind, targetId } = target;
  if (!(targetKind === "room" ? display.rooms.has(targetId) : display.cards.has(targetId))) return [];
  const chain = new Set(inheritanceChain(display, target).map(targetKey));
  const leaves = [...callerLeaves(display, member)];
  // Somebody who controls it without a passkey too reads all of it already.
  if (controls(authority, target, member, now)) return [];
  return sources.filter((wire) => {
    if (wire.level !== "control" || wire.ops !== null || !isActive(wire, now) || !chain.has(targetKey(wire)))
      return false;
    const reached = leavesOf(display, wire.who);
    if (!leaves.some((leaf) => reached.has(leaf))) return false;
    const conditions = ordinaryConditions(wire, defaultAgeMs);
    return conditions !== null && conditions.asks === null && conditions.needsPasskey;
  });
}
/** The Room or card that a read of `state.access` is about. null: it is about a change. */
export function provedTarget(input: unknown): Target | null {
  const { roomId, cardId } = (input ?? {}) as { readonly roomId?: unknown; readonly cardId?: unknown };
  if (typeof roomId === "string") return roomTarget(roomId as RoomId);
  return typeof cardId === "string" ? cardTarget(cardId as CardId) : null;
}
export const asksProved = (input: unknown) => (input as { readonly proved?: unknown }).proved === true;
const scopeOf = (target: Target) => digest("shares:" + targetKey(target));

/** Keeps that this login proved itself for the shares of the target. Each read asks again whether that still counts. */
export function proveShares(
  s: Sessions,
  session: string,
  access: Awaited<ReturnType<Sessions["passkey"]>>,
  target: Target,
) {
  const scope = scopeOf(target);
  s.store.transactionSync(() => {
    s.checkPasskey(access, session);
    s.sql.exec("DELETE FROM verification_proofs WHERE session=? AND scope=?", session, scope);
    s.sql.exec(
      "INSERT INTO verification_proofs VALUES(?,?,?,?,'access',NULL,?,?,?,1,?)",
      randomId(),
      session,
      "shares:" + randomId(),
      scope,
      access.digest,
      s.now(),
      Math.min(s.live(session).expires, access.expires),
      access.issued,
    );
  });
}

/** Until when the proof of this login for the target counts. It ends with the login and a Pause too. null: there is none. */
function provedUntil(s: Sessions, session: string, target: Target): number | null {
  try {
    return (
      reusableProof(s, {
        session,
        scope: scopeOf(target),
        attempt: "",
        methods: ["access"],
        // No share that a passkey login can open names a shorter time (`supportsVerification`).
        maxAgeMs: accessWindow,
        deadline: Infinity,
      })?.expires ?? null
    );
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/**
 * What the passkey opened, and nothing of another place. The share behind it can be of a whole Room, and the proof was for one
 * card in it. So beside `before` there are only the shares that count here, and the people whom they name.
 */
function only(before: PolicyMap, after: PolicyMap, target: Target): PolicyMap {
  const chainOf = (on: Target) => inheritanceChain(after.display, on).map(targetKey);
  const above = new Set(chainOf(target));
  const known = new Set(before.visible.wires.map(({ id }) => id));
  // A share of the place or of what it lies in, and for a Room each one of what lies in it.
  const more = after.visible.wires.filter(
    (wire) =>
      !known.has(wire.id) &&
      (above.has(targetKey(wire)) || chainOf(asTarget(wire)).includes(targetKey(target))),
  );
  const ids = new Set([...known, ...more.map(({ id }) => id)]);
  // A share as it is kept: `visible` describes one with several conditions by its first approver.
  const sources = after.sources.filter(({ id }) => ids.has(id));
  const people = new Set<string>([
    ...before.visible.members.map(({ id }) => id),
    ...sources
      .filter(({ id }) => !known.has(id))
      .flatMap((wire) => [
        wire.who,
        ...normalizeWireRequirements(wire).flatMap((row) => (row.kind === "approval" ? [row.memberId] : [])),
      ]),
  ]);
  return {
    ...after,
    visible: {
      ...before.visible,
      wires: after.visible.wires.filter(({ id }) => ids.has(id)),
      members: after.visible.members.filter(({ id }) => people.has(id)),
    },
    sources,
    conditions: (id) => (ids.has(id) ? after.conditions(id) : {}),
  };
}

/**
 * The map of this person for a look at one Room or card, with what their passkey opened there. `waits`: a passkey would show
 * more. A share that ended meanwhile opens nothing, whatever was proved.
 */
export function mapFor(
  s: Sessions,
  /** null: the call has no login that could have proved something. */
  session: string | null,
  member: MemberId,
  target: Target | null,
  snapshot: Snapshot,
  now: number,
  input = policyInput(snapshot),
) {
  const map = policyMap(snapshot, member, now, input);
  const { trust } = snapshot;
  const shares = target ? waitsForPasskey(map, member, target, now, trust.defaultAgeMs) : [];
  if (!target || shares.length === 0) return { map, waits: false, before: map, until: null };
  const until = session === null ? null : provedUntil(s, session, target);
  if (until === null) return { map, waits: s.canPlanPasskey(), before: map, until };
  const proved = new Set(shares.map(({ id }) => id));
  const opened = policyMap(snapshot, member, now, input, proved);
  return { map: only(map, opened, target), waits: false, before: map, until };
}
