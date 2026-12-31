// A map as large as a real one, for tests of what people read before they say yes: 226 Members, 21 Rooms and 140 cards.
import type { Level, Target } from "@kitshn/core";
import { addMemberEdge, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";

export const ROOMS = 21;
export const CARDS = 140;
export const PEOPLE = 226;
export const roomId = (n: number) => `room-${n}`;
export const cardId = (n: number) => `card-${n}`;
export const personId = (n: number) => `person-${n}`;
const inRoom = (n: number) => roomId(n % ROOMS);

type Terms = { level?: Level; ops?: string[] | null; needsPasskey?: boolean; asks?: string | null };
/** `owner`, `sam` and `jo` are there already. The groups are Everybody here with 200 people, and Friends with 30. */
export function fillLargeMap(sql: SqlStorage): void {
  for (let n = 0; n < ROOMS; n++)
    // Each third Room is a Folder of the one before.
    putRoom(sql, { id: roomId(n), name: `Place ${n}`, parentRoomId: n % 3 === 2 ? roomId(n - 1) : null });
  for (let n = 0; n < CARDS; n++) {
    const hostname = `app-${n}.example.com`;
    const capabilities = n % 2 ? { workload: { driver: "site", hostname } } : {};
    putCard(sql, { ...card(cardId(n), { roomId: inRoom(n), capabilities }), name: `Thing ${n}` });
  }
  for (let n = 0; n < PEOPLE; n++)
    putMember(sql, {
      id: personId(n),
      kind: "leaf",
      verifier: "person",
      externalId: `guest${n}@example.com`,
      body: { name: `Guest ${n}` },
    });
  for (const [id, name, size] of [
    ["all", "Everybody here", 200],
    ["friends", "Friends", 30],
  ] as const) {
    putMember(sql, { id, kind: "set", body: { name } });
    for (let n = 0; n < size; n++) addMemberEdge(sql, id, personId(n));
  }
  const wire = (id: string, who: string, on: Target, terms: Terms = {}) =>
    putWire(sql, {
      ...on,
      id,
      who,
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
      ...terms,
    } as never);
  const room = (n: number) => ({ targetKind: "room", targetId: roomId(n) }) as Target;
  const on = (n: number) => ({ targetKind: "card", targetId: cardId(n) }) as Target;
  wire("all-0", "all", room(0));
  wire("friends-1", "friends", room(1), { level: "use" });
  for (let n = 0; n < 40; n++) wire(`own-${n}`, personId(n), on(n), { level: "control" });
}
