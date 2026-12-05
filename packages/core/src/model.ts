// The four nouns of kitshn v3 (docs/v3/architecture.md section 2.1) and the graph that holds them.
// Pure: no I/O. The `effect` import is type-only, so the UI bundle stays free of `effect`.
import type { Brand } from "effect";

export type RoomId = string & Brand.Brand<"RoomId">;
export type CardId = string & Brand.Brand<"CardId">;
export type WireId = string & Brand.Brand<"WireId">;
export type MemberId = string & Brand.Brand<"MemberId">;
export type AskId = string & Brand.Brand<"AskId">;
export type ChangeId = string & Brand.Brand<"ChangeId">;

export const LEVELS = ["view", "use", "control"] as const;
export type Level = (typeof LEVELS)[number];

/** The states of an Ask. A cancelled Ask reads as `denied` with no answer. */
export const ASK_STATES = ["pending", "approved", "denied", "expired"] as const;
export type AskState = (typeof ASK_STATES)[number];

export const atLeast = (have: Level, need: Level) => LEVELS.indexOf(have) >= LEVELS.indexOf(need);
export const higherLevel = (a: Level, b: Level): Level => (atLeast(a, b) ? a : b);

/** The card kind of the one owner card. K-105 keeps it reachable. */
export const ADMIN_KIND = "admin";
/** The card kind of a machine. A place is also a leaf Member. */
export const PLACE_KIND = "place";
/** The Room that holds cards nobody else reaches. It holds no Wires and stays a private top-level Room. */
export const PRIVATE_ROOM_ID = "private" as RoomId;
/**
 * The top Room. Every other Room, Private included, inherits its Wires. It is top-level, never public, and holds no
 * card and no Folder: it only holds Wires. A graph without it (made before the top Room) has no such inheritance.
 */
export const KITSHN_ROOM_ID = "kitshn" as RoomId;

/** The `ops` entry that covers every op. `<namespace>.*` covers every op of one namespace, such as `card.*`. */
export const EVERY_OP = "*";
const NAMESPACE_SUFFIX = ".*";

/** Whether one entry of a Wire `ops` list covers `op`: the same name, `*`, or the `<namespace>.*` of the op. */
export const opPatternCovers = (pattern: string, op: string) =>
  pattern === op ||
  pattern === EVERY_OP ||
  // `card.*` covers the ops that start with `card.`.
  (pattern.endsWith(NAMESPACE_SUFFIX) && op.startsWith(pattern.slice(0, -"*".length)));

/** A permission boundary. A Folder is a Room with a parent; the parent is always a top-level Room. */
export interface Room {
  readonly id: RoomId;
  readonly parentRoomId: RoomId | null;
  readonly name: string;
  readonly public: boolean;
}

export interface Card {
  readonly id: CardId;
  readonly kind: string;
  /** The place card of the machine that runs this card, or null for the edge and for cards with no place. */
  readonly placeId: CardId | null;
  readonly roomId: RoomId;
  readonly public: boolean;
  /** Plugin data and exposures. The core never reads it. */
  readonly body: unknown;
}

export type Target =
  | { readonly targetKind: "room"; readonly targetId: RoomId }
  | { readonly targetKind: "card"; readonly targetId: CardId };

export type Wire = Target & {
  readonly id: WireId;
  readonly who: MemberId;
  readonly level: Level;
  /** null: the full level. A list: only these namespaced ops. */
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  /** null: run at once. A Member: ask this Member first. */
  readonly asks: MemberId | null;
  /** Epoch ms. null: permanent. */
  readonly endsAt: number | null;
};

/** Future SSO verifiers extend this union. */
export const VERIFIERS = ["person", "token", "repo", "place"] as const;
export type Verifier = (typeof VERIFIERS)[number];

/** Guardrail 1: only a person can prove a passkey. Tokens, repos and places get nothing from a passkey Wire. */
export const canUsePasskey = (verifier: Verifier) => verifier === "person";

export type LeafMember = {
  readonly kind: "leaf";
  readonly id: MemberId;
  readonly name: string;
  readonly verifier: Verifier;
  /** The identity that the verifier proves: an email, a service token client id, a repo, a machine id. */
  readonly externalId: string;
};
export type SetMember = {
  readonly kind: "set";
  readonly id: MemberId;
  readonly name: string;
  readonly memberIds: readonly MemberId[];
};
export type Member = LeafMember | SetMember;

export interface GraphInput {
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly wires: readonly Wire[];
  readonly members: readonly Member[];
}

/** A validated graph with its indexes. Make one with `buildGraph`. */
export interface Graph {
  readonly rooms: ReadonlyMap<RoomId, Room>;
  readonly cards: ReadonlyMap<CardId, Card>;
  readonly wires: ReadonlyMap<WireId, Wire>;
  readonly members: ReadonlyMap<MemberId, Member>;
  readonly wiresOn: ReadonlyMap<string, readonly Wire[]>;
  /** The leaves of each Member, sets expanded transitively. A leaf holds only itself. */
  readonly leavesOf: ReadonlyMap<MemberId, ReadonlySet<MemberId>>;
}

type Noun = "room" | "card" | "wire" | "member";

export type GraphIssue =
  | { readonly issue: "duplicate-id"; readonly noun: Noun; readonly id: string }
  | {
      readonly issue: "missing-reference";
      readonly noun: Noun;
      readonly id: string;
      readonly field: string;
      readonly ref: string;
    }
  | { readonly issue: "room-too-deep"; readonly roomId: RoomId; readonly parentRoomId: RoomId }
  | { readonly issue: "member-cycle"; readonly path: readonly MemberId[] }
  | { readonly issue: "empty-ops"; readonly wireId: WireId }
  | { readonly issue: "bad-ends-at"; readonly wireId: WireId }
  | { readonly issue: "place-not-a-place"; readonly cardId: CardId; readonly placeId: CardId }
  | { readonly issue: "many-admin-cards"; readonly cardIds: readonly CardId[] }
  | {
      readonly issue: "bad-top-room";
      readonly reason: "has-parent" | "public" | "holds-folder" | "holds-card";
    };

export class GraphError extends Error {
  readonly issues: readonly GraphIssue[];
  constructor(issues: readonly GraphIssue[]) {
    super(`Invalid graph: ${issues.map((issue) => issue.issue).join(", ")}`);
    this.issues = issues;
  }
}

/** A lookup of an id that the caller must know exists. A miss is a kernel bug, so it throws. */
export class MissingError extends Error {
  readonly noun: Noun;
  readonly id: string;
  constructor(noun: Noun, id: string) {
    super(`No ${noun} ${id}`);
    this.noun = noun;
    this.id = id;
  }
}

export const targetKey = (target: Target) => `${target.targetKind}:${target.targetId}`;
export const roomTarget = (targetId: RoomId): Target => ({ targetKind: "room", targetId });
export const cardTarget = (targetId: CardId): Target => ({ targetKind: "card", targetId });
/** The bare target of anything that carries one, such as a Wire. */
export const asTarget = (target: Target): Target =>
  target.targetKind === "room" ? roomTarget(target.targetId) : cardTarget(target.targetId);

function indexById<T extends { readonly id: string }>(noun: Noun, items: readonly T[], issues: GraphIssue[]) {
  const map = new Map<T["id"], T>();
  for (const item of items) {
    if (map.has(item.id)) issues.push({ issue: "duplicate-id", noun, id: item.id });
    map.set(item.id, item);
  }
  return map;
}

/** Every rule that the graph breaks. An empty list means that `buildGraph` accepts the input. */
export function validateGraph(input: GraphInput): GraphIssue[] {
  return build(input).issues;
}

/** The graph of `input`, or a `GraphError` with every issue. */
export function buildGraph(input: GraphInput): Graph {
  const { graph, issues } = build(input);
  if (issues.length > 0) throw new GraphError(issues);
  return graph;
}

function build(input: GraphInput): { graph: Graph; issues: GraphIssue[] } {
  const issues: GraphIssue[] = [];
  const rooms = indexById("room", input.rooms, issues);
  const cards = indexById("card", input.cards, issues);
  const wires = indexById("wire", input.wires, issues);
  const members = indexById("member", input.members, issues);
  const missing = (noun: Noun, id: string, field: string, ref: string) =>
    issues.push({ issue: "missing-reference", noun, id, field, ref });

  for (const room of rooms.values()) {
    if (room.parentRoomId === null) continue;
    const parent = rooms.get(room.parentRoomId);
    if (!parent) missing("room", room.id, "parentRoomId", room.parentRoomId);
    else if (parent.parentRoomId !== null || parent.id === room.id)
      issues.push({ issue: "room-too-deep", roomId: room.id, parentRoomId: parent.id });
  }

  const top = rooms.get(KITSHN_ROOM_ID);
  if (top) {
    const reason =
      top.parentRoomId !== null
        ? "has-parent"
        : top.public
          ? "public"
          : [...rooms.values()].some((room) => room.parentRoomId === top.id)
            ? "holds-folder"
            : [...cards.values()].some((card) => card.roomId === top.id)
              ? "holds-card"
              : null;
    if (reason !== null) issues.push({ issue: "bad-top-room", reason });
  }

  for (const card of cards.values()) {
    if (!rooms.has(card.roomId)) missing("card", card.id, "roomId", card.roomId);
    if (card.placeId === null) continue;
    const place = cards.get(card.placeId);
    if (!place) missing("card", card.id, "placeId", card.placeId);
    else if (place.kind !== PLACE_KIND)
      issues.push({ issue: "place-not-a-place", cardId: card.id, placeId: place.id });
  }
  const admins = [...cards.values()].filter((card) => card.kind === ADMIN_KIND).map((card) => card.id);
  if (admins.length > 1) issues.push({ issue: "many-admin-cards", cardIds: admins });

  for (const member of members.values())
    if (member.kind === "set")
      for (const ref of member.memberIds)
        if (!members.has(ref)) missing("member", member.id, "memberIds", ref);

  const wiresOn = new Map<string, Wire[]>();
  for (const wire of wires.values()) {
    const targetExists = wire.targetKind === "room" ? rooms.has(wire.targetId) : cards.has(wire.targetId);
    if (!targetExists) missing("wire", wire.id, "targetId", wire.targetId);
    if (!members.has(wire.who)) missing("wire", wire.id, "who", wire.who);
    if (wire.asks !== null && !members.has(wire.asks)) missing("wire", wire.id, "asks", wire.asks);
    if (wire.ops !== null && wire.ops.length === 0) issues.push({ issue: "empty-ops", wireId: wire.id });
    if (wire.endsAt !== null && !Number.isFinite(wire.endsAt))
      issues.push({ issue: "bad-ends-at", wireId: wire.id });
    const key = targetKey(wire);
    wiresOn.set(key, [...(wiresOn.get(key) ?? []), wire]);
  }

  const { leavesOf, cycles } = expandMembers(members);
  for (const path of cycles) issues.push({ issue: "member-cycle", path });

  return { graph: { rooms, cards, wires, members, wiresOn, leavesOf }, issues };
}

/** Expands every set to its leaves with one depth-first walk, and reports each cycle once. */
function expandMembers(members: ReadonlyMap<MemberId, Member>) {
  const leavesOf = new Map<MemberId, ReadonlySet<MemberId>>();
  const cycles: MemberId[][] = [];
  const onPath: MemberId[] = [];

  const visit = (id: MemberId): ReadonlySet<MemberId> => {
    const done = leavesOf.get(id);
    if (done) return done;
    const member = members.get(id);
    if (!member) return new Set();
    if (member.kind === "leaf") {
      const self = new Set([id]);
      leavesOf.set(id, self);
      return self;
    }
    const start = onPath.indexOf(id);
    if (start !== -1) {
      cycles.push([...onPath.slice(start), id]);
      return new Set();
    }
    onPath.push(id);
    const leaves = new Set<MemberId>();
    for (const ref of member.memberIds) for (const leaf of visit(ref)) leaves.add(leaf);
    onPath.pop();
    leavesOf.set(id, leaves);
    return leaves;
  };

  for (const id of members.keys()) visit(id);
  return { leavesOf, cycles };
}

export function getRoom(graph: Graph, id: RoomId): Room {
  const room = graph.rooms.get(id);
  if (!room) throw new MissingError("room", id);
  return room;
}

export function getCard(graph: Graph, id: CardId): Card {
  const card = graph.cards.get(id);
  if (!card) throw new MissingError("card", id);
  return card;
}

export function getWire(graph: Graph, id: WireId): Wire {
  const wire = graph.wires.get(id);
  if (!wire) throw new MissingError("wire", id);
  return wire;
}

export function getMember(graph: Graph, id: MemberId): Member {
  const member = graph.members.get(id);
  if (!member) throw new MissingError("member", id);
  return member;
}

export function getLeaf(graph: Graph, id: MemberId): LeafMember {
  const member = getMember(graph, id);
  if (member.kind !== "leaf") throw new Error(`Member ${id} is a set, not a leaf`);
  return member;
}

export function leavesOf(graph: Graph, id: MemberId): ReadonlySet<MemberId> {
  const leaves = graph.leavesOf.get(id);
  if (!leaves) throw new MissingError("member", id);
  return leaves;
}

/** The one admin card. K-105 keeps it reachable by a person. */
export function adminCard(graph: Graph): Card | null {
  for (const card of graph.cards.values()) if (card.kind === ADMIN_KIND) return card;
  return null;
}

/** The target and every Room that it inherits from: card → Room → parent Room → the top Room, when the graph has one. */
export function inheritanceChain(graph: Graph, target: Target): readonly Target[] {
  const roomChain = (id: RoomId): Target[] => {
    const room = getRoom(graph, id);
    if (id === KITSHN_ROOM_ID) return [roomTarget(id)];
    return [
      roomTarget(id),
      ...(room.parentRoomId === null ? [] : [roomTarget(room.parentRoomId)]),
      ...(graph.rooms.has(KITSHN_ROOM_ID) ? [roomTarget(KITSHN_ROOM_ID)] : []),
    ];
  };
  if (target.targetKind === "room") return roomChain(target.targetId);
  return [target, ...roomChain(getCard(graph, target.targetId).roomId)];
}

/** Additive-only inheritance: the Wires on the target and on every Room above it. */
export function effectiveWires(graph: Graph, target: Target): readonly Wire[] {
  return inheritanceChain(graph, target).flatMap((link) => graph.wiresOn.get(targetKey(link)) ?? []);
}

/** `public` is additive too: a public Room makes its Folders and cards public. */
export function isPublic(graph: Graph, target: Target): boolean {
  return inheritanceChain(graph, target).some((link) =>
    link.targetKind === "room" ? getRoom(graph, link.targetId).public : getCard(graph, link.targetId).public,
  );
}
