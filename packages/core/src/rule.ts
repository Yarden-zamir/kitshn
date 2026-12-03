// The one rule (docs/v3/architecture.md section 2.2): Run, Ask or Refuse. It reads only `effectiveAudience`.
// There is no branch for agents or humans: every caller is a leaf Member.
import { effectiveAudience, isActive, type Audience, type Grant } from "./audience.ts";
import {
  adminCard,
  asTarget,
  atLeast,
  cardTarget,
  effectiveWires,
  getCard,
  getLeaf,
  getWire,
  leavesOf,
  roomTarget,
  targetKey,
  type Graph,
  PRIVATE_ROOM_ID,
  type Level,
  type MemberId,
  type RoomId,
  type Target,
  type WireId,
} from "./model.ts";
import type { OpInput, OpName } from "./ops.ts";

/** One `(target, level, op)` that a call needs. `op: null` asks for the full level, so only `ops: null` Wires cover it. */
export type Requirement = Target & { readonly level: Level; readonly op: string | null };

export interface CallRequest {
  /** The leaf that a verifier proved. */
  readonly caller: MemberId;
  /** The session proved a passkey (K-1723). */
  readonly passkey: boolean;
  readonly requirements: readonly Requirement[];
}

export interface Missing {
  readonly requirement: Requirement;
  /** The active Wires that confer this level and op to someone: whom to ask for access. */
  readonly conferredBy: readonly WireId[];
}

export type Run = { readonly verdict: "run" };
export type Ask = {
  readonly verdict: "ask";
  readonly pending: readonly { readonly requirement: Requirement; readonly approvers: readonly MemberId[] }[];
};
export type Refuse =
  | {
      readonly verdict: "refuse";
      readonly reason: "missing";
      readonly missing: readonly Missing[];
      /** The same call with a passkey session would not refuse: the client retries on `/op/passkey/*`. */
      readonly passkeyHelps: boolean;
    }
  | { readonly verdict: "refuse"; readonly reason: "not-approver" | "self-approval" }
  | { readonly verdict: "refuse"; readonly reason: "approver-lacks-level" | "grant-above-approver" };

/** `op: null` is the full level, which only an `ops: null` Wire covers. */
const opsCover = (ops: readonly string[] | null, op: string | null) =>
  op === null ? ops === null : ops === null || ops.includes(op);

export const covers = (grant: Grant, requirement: Requirement, passkey: boolean) =>
  atLeast(grant.level, requirement.level) &&
  opsCover(grant.ops, requirement.op) &&
  (!grant.needsPasskey || passkey);

/** An audience cache for one evaluation, so a call with many requirements on one target reads it once. */
function audiences(graph: Graph, now: number) {
  const cache = new Map<string, Audience>();
  return (target: Target) => {
    const key = targetKey(target);
    const cached = cache.get(key);
    if (cached) return cached;
    const audience = effectiveAudience(graph, asTarget(target), now);
    cache.set(key, audience);
    return audience;
  };
}

/** The Private room and every card in it. */
const inPrivate = (graph: Graph, target: Target) =>
  target.targetKind === "room"
    ? target.targetId === PRIVATE_ROOM_ID
    : getCard(graph, target.targetId).roomId === PRIVATE_ROOM_ID;

/**
 * Private holds no Wires, so full `control` on admin (no op list, no Ask) covers every requirement on Private and its
 * cards: an owner can always move, edit, wire or undo what is there. Like `ops` and `asks` Wires, this path lives in
 * the rule only; Access, grant tables and doors still read the audience, so a Private card stays closed to visitors.
 */
function ownsPrivate(
  graph: Graph,
  audienceOf: (target: Target) => Audience,
  request: CallRequest,
  target: Target,
): boolean {
  const admin = adminCard(graph);
  if (admin === null || !inPrivate(graph, target)) return false;
  const full: Requirement = { ...cardTarget(admin.id), level: "control", op: null };
  return audienceOf(full).grants.some(
    (grant) => grant.leafId === request.caller && grant.asks === null && covers(grant, full, request.passkey),
  );
}

/** Run, Ask or Refuse for one call. */
export function evaluateRule(graph: Graph, request: CallRequest, now: number): Run | Ask | Refuse {
  getLeaf(graph, request.caller);
  // A call with no requirement would run unchecked.
  if (request.requirements.length === 0) throw new Error("A call needs at least one requirement");
  const audienceOf = audiences(graph, now);
  const pending: { requirement: Requirement; approvers: MemberId[] }[] = [];
  const missing: Missing[] = [];

  for (const requirement of request.requirements) {
    const mine = audienceOf(requirement).grants.filter(
      (grant) => grant.leafId === request.caller && covers(grant, requirement, request.passkey),
    );
    if (mine.some((grant) => grant.asks === null)) continue;
    if (ownsPrivate(graph, audienceOf, request, requirement)) continue;
    // Guardrail 3: an approver set that holds only the caller can never answer, so it does not count.
    const approvers = [...new Set(mine.flatMap((grant) => (grant.asks === null ? [] : [grant.asks])))].filter(
      (approver) => [...leavesOf(graph, approver)].some((leaf) => leaf !== request.caller),
    );
    if (approvers.length > 0) pending.push({ requirement, approvers });
    else missing.push({ requirement, conferredBy: conferringWires(graph, requirement, now) });
  }

  if (missing.length > 0) {
    const passkeyHelps =
      !request.passkey && evaluateRule(graph, { ...request, passkey: true }, now).verdict !== "refuse";
    return { verdict: "refuse", reason: "missing", missing, passkeyHelps };
  }
  if (pending.length > 0) return { verdict: "ask", pending };
  return { verdict: "run" };
}

function conferringWires(graph: Graph, requirement: Requirement, now: number): WireId[] {
  return effectiveWires(graph, requirement)
    .filter(
      (wire) =>
        isActive(wire, now) && atLeast(wire.level, requirement.level) && opsCover(wire.ops, requirement.op),
    )
    .map((wire) => wire.id);
}

/** What an approval would create: a Wire on a target, at a level, for some ops or the full level. */
export type GrantShape = Target & { readonly level: Level; readonly ops: readonly string[] | null };

export interface AnswerRequest {
  /** The leaf that answers. */
  readonly approver: MemberId;
  readonly passkey: boolean;
  readonly ask: {
    readonly caller: MemberId;
    /** The `asks` Member of the Wire that made the Ask. */
    readonly approverId: MemberId;
    readonly requirements: readonly Requirement[];
  };
  /** The Wire that a timed or permanent approval creates; null for a one-shot approval. */
  readonly grant: GrantShape | null;
}

/**
 * Run or Refuse for an answer to an Ask. Guardrail 2: an answer never asks again, so the approver needs a direct
 * Wire. Guardrail 3: no literal self-approval. An approver cannot grant above their own level.
 */
export function evaluateAnswer(graph: Graph, request: AnswerRequest, now: number): Run | Refuse {
  getLeaf(graph, request.approver);
  if (!leavesOf(graph, request.ask.approverId).has(request.approver))
    return { verdict: "refuse", reason: "not-approver" };
  if (request.approver === request.ask.caller) return { verdict: "refuse", reason: "self-approval" };
  const asApprover = (requirements: readonly Requirement[]) =>
    evaluateRule(graph, { caller: request.approver, passkey: request.passkey, requirements }, now).verdict ===
    "run";
  if (!asApprover(request.ask.requirements)) return { verdict: "refuse", reason: "approver-lacks-level" };
  if (request.grant !== null) {
    const { level, ops } = request.grant;
    const target = asTarget(request.grant);
    const needs: Requirement[] =
      ops === null ? [{ ...target, level, op: null }] : ops.map((op) => ({ ...target, level, op }));
    if (!asApprover(needs)) return { verdict: "refuse", reason: "grant-above-approver" };
  }
  return { verdict: "run" };
}

/** Kernel ops that the graph alone gates. The kernel gates the others with records outside the graph. */
export type GraphGatedOp = Exclude<OpName, "ask.answer" | "ask.cancel" | "change.undo">;
export type KernelCall = {
  [K in GraphGatedOp]: { readonly op: K; readonly input: OpInput<K> };
}[GraphGatedOp];

/** The kernel mutation gates: the requirements of a kernel op, all at `control`. */
export function kernelRequirements(graph: Graph, call: KernelCall): Requirement[] {
  const control = (target: Target): Requirement => ({ ...target, level: "control", op: call.op });
  const admin = () => {
    const card = adminCard(graph);
    if (!card) throw new Error("The graph has no admin card");
    return control(cardTarget(card.id));
  };
  const isPrivate = (roomId: RoomId) => roomId === PRIVATE_ROOM_ID;
  /** The Private room holds no Wires, so `admin` stands in for `control` on it. */
  const room = (roomId: RoomId) => (isPrivate(roomId) ? admin() : control(roomTarget(roomId)));
  switch (call.op) {
    case "card.create":
      return call.input.placeId === null
        ? [room(call.input.roomId)]
        : [room(call.input.roomId), control(cardTarget(call.input.placeId))];
    case "card.set_data":
    case "card.delete":
      return [control(cardTarget(call.input.cardId))];
    case "room.rename":
    case "room.set_public":
    case "room.delete":
      return [room(call.input.roomId)];
    case "card.move":
      return isPrivate(call.input.toRoomId)
        ? [control(cardTarget(call.input.cardId))]
        : [control(cardTarget(call.input.cardId)), control(roomTarget(call.input.toRoomId))];
    case "card.set_public":
      return [control(cardTarget(call.input.cardId))];
    case "room.create":
      return [call.input.parentRoomId === null ? admin() : room(call.input.parentRoomId)];
    case "room.move":
      return [control(roomTarget(call.input.roomId)), room(call.input.toParentRoomId)];
    case "room.turn_into_room":
      return [control(roomTarget(call.input.roomId)), admin()];
    case "wire.set": {
      const next = control(asTarget(call.input));
      if (call.input.wireId === null) return [next];
      const old = control(asTarget(getWire(graph, call.input.wireId)));
      return targetKey(old) === targetKey(next) ? [next] : [next, old];
    }
    case "wire.delete":
      return [control(asTarget(getWire(graph, call.input.wireId)))];
    case "member.set":
    case "pause.set":
      return [admin()];
  }
}
