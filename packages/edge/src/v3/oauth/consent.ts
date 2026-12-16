import {
  CardIdSchema,
  DAY_MS,
  MAX_SHARED_CARDS,
  SHARE_DURATIONS,
  type CardId,
  type ConsentCard,
  type Graph,
  type MemberId,
  type ShareDuration,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { canShareCard } from "./read-policy.ts";
import type { ConsentRequest } from "./authorization.ts";

const durationMs: Record<ShareDuration, number> = { "1h": DAY_MS / 24, "1d": DAY_MS, "7d": 7 * DAY_MS };
const selection = Schema.decodeUnknownOption(
  Schema.Struct({
    cardIds: Schema.Array(CardIdSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_SHARED_CARDS),
      Schema.isUnique(),
    ),
    duration: Schema.Literals(SHARE_DURATIONS),
  }),
  { onExcessProperty: "error" },
);

export type StagedRead = {
  readonly grantorId: MemberId;
  readonly cardIds: readonly CardId[];
  readonly expiresAt: number;
};

// Only return names for Cards this person can share. The app never receives this list.
export function consentCards(graph: Graph, personId: MemberId, now: number) {
  const cards: ConsentCard[] = [];
  if (!Number.isSafeInteger(now) || now < 0) return cards;
  for (const card of graph.cards.values()) {
    const durations = SHARE_DURATIONS.filter(
      (duration) =>
        Number.isSafeInteger(now + durationMs[duration]) &&
        canShareCard(graph, personId, card.id, now + durationMs[duration], now),
    );
    if (!durations.length) continue;
    cards.push({
      cardId: card.id,
      name: card.name.trim() || card.id,
      roomName: graph.rooms.get(card.roomId)?.name ?? "",
      durations,
    });
  }
  return cards;
}

// The caller checks the pending request, browser binding and current availability.
// Recompute rights on the latest graph and reject the entire selection on any loss.
export function stageRead(
  graph: Graph,
  request: Pick<ConsentRequest, "initiatorId">,
  personId: MemberId,
  input: unknown,
  now: number,
): StagedRead | null {
  if (personId !== request.initiatorId || !Number.isSafeInteger(now) || now < 0) return null;
  const selected = Option.getOrNull(selection(input));
  if (!selected) return null;
  const expiresAt = now + durationMs[selected.duration];
  if (
    !Number.isSafeInteger(expiresAt) ||
    !selected.cardIds.every((id) => canShareCard(graph, personId, id, expiresAt, now))
  )
    return null;
  return { grantorId: personId, cardIds: [...selected.cardIds].sort(), expiresAt };
}
