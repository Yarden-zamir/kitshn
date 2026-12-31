import { childrenOf } from "@kitshn/core/client";
import { useMemo, useState } from "react";
import type { RoomsSnapshot } from "../rooms/source.ts";

/** All that access rests on, each fact by itself. */
export function accessFacts({ viewer, admin, graph }: RoomsSnapshot, now: number): ReadonlySet<string> {
  const { cards, rooms, members, wires } = graph;
  return new Set(
    [
      ["viewer", viewer],
      ...(admin ? [["admin"]] : []),
      ...wires.filter((wire) => wire.endsAt === null || wire.endsAt > now),
      ...members.flatMap((member) => [
        ["member", member.id],
        ...childrenOf(member).map((child) => ["member", member.id, child]),
      ]),
      ...rooms.map((room) => ["room", room.id, room.parentRoomId]),
      ...cards.map((card) => ["card", card.id, card.roomId, card.placeId]),
    ].map((fact) => JSON.stringify(fact)),
  );
}

/**
 * How often one of these facts went. Only a loss can take a reading away from somebody, never something new. So a view
 * with this as its key drops all that it read at once then, and stays as it is while others only add something.
 */
export function useAccessLosses(snapshot: RoomsSnapshot | null, now: number): number {
  const facts = useMemo(() => (snapshot ? accessFacts(snapshot, now) : new Set<string>()), [snapshot, now]);
  const [known, setKnown] = useState({ facts, losses: 0 });
  const keeps = [...known.facts].every((fact) => facts.has(fact));
  // The same facts in another set are no news. Else a clock that ticks with each render would never let it rest.
  if (keeps && facts.size === known.facts.size) return known.losses;
  const losses = known.losses + (keeps ? 0 : 1);
  setKnown({ facts, losses });
  return losses;
}
