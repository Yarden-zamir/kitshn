import {
  REQUEST_ID,
  cardTarget,
  evaluateOAuthRule,
  evaluateRule,
  holdsGrant,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core";

export type ReadConnection = {
  readonly memberId: MemberId;
  readonly grantorId: MemberId;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly cardIds: readonly CardId[];
};

// Bound per-call graph checks even when every selected Card has since lost authority.
export const MAX_SHARED_CARDS = 100;
export function currentSelection(connection: ReadConnection, now: number) {
  const { cardIds, revokedAt, expiresAt } = connection;
  return (
    revokedAt === null &&
    Number.isFinite(now) &&
    now >= 0 &&
    Number.isFinite(expiresAt) &&
    now < expiresAt &&
    Array.isArray(cardIds) &&
    cardIds.length > 0 &&
    cardIds.length <= MAX_SHARED_CARDS &&
    cardIds.every((id) => typeof id === "string" && REQUEST_ID.test(id))
  );
}

/** The caller authenticates the token and loads its connection and the current validated graph on every call. */
export function canReadCard(graph: Graph, connection: ReadConnection, cardId: CardId, now: number): boolean {
  const { memberId, grantorId, expiresAt, cardIds } = connection;
  if (!currentSelection(connection, now) || !cardIds.includes(cardId) || !graph.cards.has(cardId))
    return false;

  const grantor = graph.members.get(grantorId);
  if (grantor?.kind !== "leaf" || grantor.verifier !== "person") return false;

  // Selection and a live direct Wire are independent limits. Everyone can never supply the app's read.
  const target = cardTarget(cardId);
  const read = { ...target, level: "view", op: "card.read" } as const;
  const app = { caller: memberId, passkey: false, requirements: [read] };
  if (evaluateOAuthRule(graph, app, now).verdict !== "run") return false;

  // As in client.grant, require control now and a delegable read through the connection's expiry.
  // An Ask or a passkey proved at consent cannot authorize an unattended call.
  const control = { ...target, level: "control", op: "client.grant" } as const;
  const person = { caller: grantorId, passkey: false, requirements: [control] };
  return (
    evaluateRule(graph, person, now).verdict === "run" &&
    holdsGrant(
      graph,
      grantorId,
      false,
      { ...target, level: read.level, ops: [read.op], asks: null, needsPasskey: false, endsAt: expiresAt },
      now,
    )
  );
}
