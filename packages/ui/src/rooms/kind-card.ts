// A card of the demo map and the tests from a kind and a body, as the in-place migration of kitshn makes a card of
// capabilities of it (`legacyStoreCard`). Known limit: the demo map is still written in kinds; revisit with the
// capability-driven map, which writes its demo cards as capabilities.
import type { Card, CardId, RoomId } from "@kitshn/core/client";
import { legacyStoreCard } from "@kitshn/edge/legacy-cards";

/** The vaults that a `value-store` became: the demo shows their keys as plain values. */
export const plainVaults = new Set<string>();

export const kindCard = (row: {
  readonly id: string;
  readonly kind: string;
  readonly roomId: string;
  readonly placeId?: string | null;
  readonly body: unknown;
}): Card => {
  const card = legacyStoreCard({ placeId: null, ...row });
  if (row.kind === "value-store") plainVaults.add(row.id);
  return {
    ...card,
    id: card.id as CardId,
    roomId: card.roomId as RoomId,
    placeId: card.placeId as CardId | null,
  };
};
