// Builds and checks the graph. A module of its own, apart from model.ts: a browser page that only reads the nouns
// (the `/ask` page) then loads no graph builder in its entry chunk (packages/ui/bundle-guard.ts).
import { isPlaceCard } from "./card.ts";
import { isGuest } from "./guest.ts";
import {
  EVERYONE_MEMBER_ID,
  GraphError,
  KITSHN_ROOM_ID,
  childrenOf,
  AT_PAGE,
  joinsNoSet,
  isStandardVerifier,
  targetKey,
  unseenPlace,
  type Graph,
  type GraphInput,
  type GraphIssue,
  type Member,
  type MemberId,
  type Noun,
  type Wire,
} from "./model.ts";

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

/** The map with some of its parts replaced, checked as a new one. */
export const rebuild = (graph: Graph, parts: Partial<GraphInput>): Graph =>
  buildGraph({
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    members: [...graph.members.values()],
    wires: [...graph.wires.values()],
    ...parts,
  });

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
    if (!place && unseenPlace(card.placeId) !== null) continue;
    if (!place) missing("card", card.id, "placeId", card.placeId);
    else if (!isPlaceCard(place))
      issues.push({ issue: "place-not-a-place", cardId: card.id, placeId: place.id });
  }

  for (const member of members.values()) {
    const everyoneLeaf = member.kind === "leaf" && member.verifier === "everyone";
    if (everyoneLeaf !== (member.id === EVERYONE_MEMBER_ID))
      issues.push({ issue: "bad-everyone", memberId: member.id });
  }
  for (const member of members.values()) {
    if (member.kind === "leaf") continue;
    for (const ref of childrenOf(member)) {
      const child = members.get(ref);
      if (member.kind === "set" && !child) missing("member", member.id, "memberIds", ref);
      const alone =
        child?.kind === "leaf" &&
        (member.kind === "identity" ? !isStandardVerifier(child.verifier) : joinsNoSet(child.verifier));
      if (alone) issues.push({ issue: "oauth-membership", memberId: member.id, leafId: ref });
      if (isGuest(child)) issues.push({ issue: "guest-membership", memberId: member.id, leafId: ref });
    }
  }

  const identityOf = new Map<MemberId, MemberId>();
  for (const member of members.values()) {
    if (member.kind !== "identity") continue;
    for (const ref of member.leafIds) {
      const held = members.get(ref);
      if (!held) missing("member", member.id, "leafIds", ref);
      else if (held.kind !== "leaf" || held.id === EVERYONE_MEMBER_ID)
        issues.push({ issue: "identity-holds-non-leaf", identityId: member.id, memberId: ref });
      const other = identityOf.get(ref);
      if (other !== undefined)
        issues.push({ issue: "leaf-in-two-identities", leafId: ref, identityIds: [other, member.id] });
      else identityOf.set(ref, member.id);
    }
  }

  const wiresOn = new Map<string, Wire[]>();
  for (const wire of wires.values()) {
    if ("requirements" in wire) issues.push({ issue: "unsupported-requirements", wireId: wire.id });
    const targetExists = wire.targetKind === "room" ? rooms.has(wire.targetId) : cards.has(wire.targetId);
    if (!targetExists) missing("wire", wire.id, "targetId", wire.targetId);
    if (!members.has(wire.who)) missing("wire", wire.id, "who", wire.who);
    if (wire.asks !== null && wire.asks !== AT_PAGE && !members.has(wire.asks))
      missing("wire", wire.id, "asks", wire.asks);
    if (wire.ops !== null && wire.ops.length === 0) issues.push({ issue: "empty-ops", wireId: wire.id });
    if (wire.endsAt !== null && !Number.isFinite(wire.endsAt))
      issues.push({ issue: "bad-ends-at", wireId: wire.id });
    const key = targetKey(wire);
    wiresOn.set(key, [...(wiresOn.get(key) ?? []), wire]);
  }

  const { leavesOf, cycles } = expandMembers(members);
  for (const path of cycles) issues.push({ issue: "member-cycle", path });

  return { graph: { rooms, cards, wires, members, wiresOn, leavesOf, identityOf }, issues };
}

/** Expands every identity and set to its leaves with one depth-first walk, and reports each cycle once. */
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
    for (const ref of childrenOf(member)) for (const leaf of visit(ref)) leaves.add(leaf);
    onPath.pop();
    leavesOf.set(id, leaves);
    return leaves;
  };

  for (const id of members.keys()) visit(id);
  return { leavesOf, cycles };
}
