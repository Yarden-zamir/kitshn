// Builders and a seeded random graph for the tests. Not exported from the package.
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  LEVELS,
  PRIVATE_ROOM_ID,
  VERIFIERS,
  cardTarget,
  AT_PAGE,
  isStandardVerifier,
  joinsNoSet,
  roomTarget,
  type Card,
  type CardId,
  type GraphInput,
  type IdentityMember,
  type LeafMember,
  type Member,
  type MemberId,
  type Room,
  type RoomId,
  type SetMember,
  type Target,
  type Verifier,
  type Wire,
  type WireId,
} from "./model.ts";
import type { CardCapabilities } from "./card.ts";
import { signText, type MachinePrivateKey } from "./machine.ts";

export const R = (id: string) => id as RoomId;
export const C = (id: string) => id as CardId;
export const W = (id: string) => id as WireId;
export const M = (id: string) => id as MemberId;
export const onRoom = (id: string) => roomTarget(R(id));
export const onCard = (id: string) => cardTarget(C(id));

export const room = (id: string, parent: string | null = null): Room => ({
  id: R(id),
  parentRoomId: parent === null ? null : R(parent),
  name: id,
});

/** A card with `capabilities` (default: a single-file `site` workload). `place: true` makes a machine. */
export const card = (
  id: string,
  roomId: string,
  more: { place?: boolean; capabilities?: CardCapabilities; placeId?: string } = {},
): Card => ({
  id: C(id),
  placeId: more.placeId === undefined ? null : C(more.placeId),
  roomId: R(roomId),
  name: id,
  icon: null,
  notes: "",
  capabilities:
    more.capabilities ??
    (more.place === true
      ? { place: { version: 1, config: {}, grantedBy: null } }
      : { workload: { version: 1, config: { driver: "site", file: id }, grantedBy: null } }),
  links: [],
  tags: [],
});

export const leaf = (id: string, verifier: Verifier, externalId = `${verifier}:${id}`): LeafMember => ({
  kind: "leaf",
  id: M(id),
  name: id,
  verifier,
  externalId,
});

/** The built-in `everyone` Member, as the kernel seeds it. */
export const everyone: LeafMember = leaf(EVERYONE_MEMBER_ID, "everyone", "everyone");

export const set = (id: string, ...memberIds: string[]): SetMember => ({
  kind: "set",
  id: M(id),
  name: id,
  memberIds: memberIds.map(M),
});

export const identity = (id: string, ...leafIds: string[]): IdentityMember => ({
  kind: "identity",
  id: M(id),
  name: id,
  leafIds: leafIds.map(M),
});

export type WireOptions = Partial<Pick<Wire, "level" | "ops" | "needsPasskey" | "endsAt" | "self">> & {
  /** A Member, or `AT_PAGE`. */
  asks?: string;
};

export const wire = (id: string, target: Target, who: string, options: WireOptions = {}): Wire => ({
  ...target,
  id: W(id),
  who: M(who),
  level: options.level ?? "view",
  ops: options.ops ?? null,
  needsPasskey: options.needsPasskey ?? false,
  asks: options.asks === undefined ? null : options.asks === AT_PAGE ? AT_PAGE : M(options.asks),
  ...(options.self === false ? { self: false as const } : {}),
  endsAt: options.endsAt ?? null,
});

/**
 * A small world: the top Room `kitshn`, a top-level Room `home`, a Room `work` with the Folder `proj`, an empty
 * `private` Room, the leaves alice and bob (persons), ci (token), gh (repo), box (place) and `everyone`. A `more.rooms`
 * entry with the id of the top Room replaces it.
 */
export function world(wires: readonly Wire[] = [], more: Partial<GraphInput> = {}): GraphInput {
  const ownTop = (more.rooms ?? []).some((each) => each.id === KITSHN_ROOM_ID);
  return {
    rooms: [
      ...(ownTop ? [] : [room(KITSHN_ROOM_ID)]),
      room("home"),
      room("work"),
      room("proj", "work"),
      room("private"),
      ...(more.rooms ?? []),
    ],
    cards: [
      card("box", "home", { place: true }),
      card("app", "proj", { placeId: "box" }),
      card("doc", "work"),
      ...(more.cards ?? []),
    ],
    members: [
      leaf("alice", "person"),
      leaf("bob", "person"),
      leaf("ci", "token"),
      leaf("gh", "repo"),
      // A machine's place leaf names its place card.
      leaf("box", "place", "box"),
      everyone,
      set("team", "alice", "bob"),
      ...(more.members ?? []),
    ],
    wires,
  };
}

/** mulberry32: a tiny seeded PRNG, so a failing seed reproduces. */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const chance = (p: number) => next() < p;
  const pick = <T>(items: readonly T[]): T => {
    const item = items[int(0, items.length - 1)];
    if (item === undefined) throw new Error("pick from an empty list");
    return item;
  };
  return { int, chance, pick };
}

export const RANDOM_OPS = ["a.x", "a.y", "b.z"] as const;
/** What a random Wire lists: the ops, and patterns that cover some or all of them. */
const RANDOM_OP_PATTERNS = [...RANDOM_OPS, "a.*", "*"] as const;
export const RANDOM_NOW = 1_000_000;

/** A valid random graph: Folders, sometimes the top Room, identities, nested acyclic sets, `everyone`, views, timed, scoped, passkey and ask Wires, some of the person at the page. */
export function randomGraph(seed: number): GraphInput {
  const rng = random(seed);
  const rooms: Room[] = [];
  const topCount = rng.int(1, 3);
  for (let i = 0; i < topCount; i++) rooms.push(room(`r${i}`));
  const folderCount = rng.int(0, 3);
  for (let i = 0; i < folderCount; i++) rooms.push(room(`f${i}`, `r${rng.int(0, topCount - 1)}`));
  // The kernel keeps the Private room top-level and without Wires of its own.
  if (rng.chance(0.5)) rooms.push(room(PRIVATE_ROOM_ID));

  const placeCount = rng.int(0, 2);
  const members: Member[] = [everyone];
  const leafCount = rng.int(1, 6);
  for (let i = 0; i < leafCount; i++) {
    const verifier = rng.pick(VERIFIERS.filter((each) => each !== "everyone"));
    // A place leaf is a machine when it names a place card, else an attested sub-identity of one.
    const machine = verifier === "place" && placeCount > 0 && rng.chance(0.5);
    members.push(leaf(`l${i}`, verifier, machine ? `p${rng.int(0, placeCount - 1)}` : undefined));
  }
  // An identity takes some leaves that no other identity holds; never `everyone`, an app, a view or a restricted verifier.
  const joinable = (member: Member) => member.kind !== "leaf" || !joinsNoSet(member.verifier);
  const free = members.filter(
    (member) =>
      member.kind === "leaf" && isStandardVerifier(member.verifier) && member.id !== EVERYONE_MEMBER_ID,
  );
  const identityCount = rng.int(0, 2);
  for (let i = 0; i < identityCount; i++) {
    const taken = free.filter(() => rng.chance(0.5));
    for (const each of taken) free.splice(free.indexOf(each), 1);
    members.push(identity(`i${i}`, ...taken.map((member) => member.id)));
  }
  // A set refers only to Members made before it, so the sets stay acyclic.
  const setCount = rng.int(0, 3);
  for (let i = 0; i < setCount; i++) {
    const refs = members
      .filter(joinable)
      .filter(() => rng.chance(0.4))
      .map((member) => member.id);
    members.push(set(`s${i}`, ...refs));
  }

  // Cards and Folders never sit in the top Room, so it joins after the card Rooms are picked from.
  const roomIds = rooms.map((r) => r.id);
  rooms.push(room(KITSHN_ROOM_ID));
  const cards: Card[] = [];
  for (let i = 0; i < placeCount; i++) cards.push(card(`p${i}`, rng.pick(roomIds), { place: true }));
  const cardCount = rng.int(1, 5);
  for (let i = 0; i < cardCount; i++)
    cards.push(
      card(
        `c${i}`,
        rng.pick(roomIds),
        placeCount > 0 && rng.chance(0.5) ? { placeId: `p${rng.int(0, placeCount - 1)}` } : {},
      ),
    );

  const targets: Target[] = [
    ...rooms.filter((r) => r.id !== PRIVATE_ROOM_ID).map((r) => roomTarget(r.id)),
    ...cards.map((c) => cardTarget(c.id)),
  ];
  const memberIds = members.map((member) => member.id);
  const wires: Wire[] = [];
  const wireCount = rng.int(0, 12);
  for (let i = 0; i < wireCount; i++)
    wires.push(
      wire(`w${i}`, rng.pick(targets), rng.pick(memberIds), {
        level: rng.pick(LEVELS),
        ops: rng.chance(0.6)
          ? null
          : [...new Set([rng.pick(RANDOM_OP_PATTERNS), rng.pick(RANDOM_OP_PATTERNS)])],
        needsPasskey: rng.chance(0.3),
        ...(rng.chance(0.3)
          ? {
              asks: rng.chance(0.3) ? AT_PAGE : rng.pick(memberIds),
              ...(rng.chance(0.3) ? { self: false as const } : {}),
            }
          : {}),
        endsAt: rng.chance(0.6) ? null : RANDOM_NOW + rng.int(-500, 500),
      }),
    );
  return { rooms, cards, members, wires };
}

/** An attestation for one audience, as a daemon from before #909 signs it. */
export async function audienceToken(key: MachinePrivateKey, claim: object, now: number): Promise<string> {
  const payload = JSON.stringify({ v: 1, aud: "accounts:c1", exp: now + 60_000, ...claim });
  const body = Buffer.from(payload).toString("base64url");
  return `${body}.${await signText(key, `kitshn-attest-v1\n${body}`)}`;
}
