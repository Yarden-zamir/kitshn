// The pure model of the Who panel: one summary per Member for the directory, where a Member reaches (from
// `effectiveAudience` and `effectiveWires` of the core), its groups, and the matrix diff of a group edit, a grant or a
// delete before it runs. No React, no I/O.
import {
  askedMember,
  isStandardVerifier,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  LEVELS,
  asTarget,
  buildGraph,
  cardTarget,
  checkK105,
  childrenOf,
  grantsOn,
  isActive,
  higherLevel,
  isGuest,
  leavesOf,
  roomTarget,
  targetKey,
  type Card,
  type Graph,
  type IdentityMember,
  type Level,
  type Member,
  type MemberId,
  type Room,
  type SetMember,
  type Target,
  type Wire,
  KERNEL_SETS,
} from "@kitshn/core/client";
import type { AskView } from "../ask/model.ts";
import { applyCall, localRefusal } from "./apply.ts";
import { cardFace } from "./face.ts";
import { wireTargetDiff, type TierDiff } from "./impact.ts";
import { audienceLeaves, cardsInside, memberRoomCounts } from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";

/**
 * The kinds of the directory. `everyone` is the built-in leaf; `identity` is an account (one person behind several
 * sign-ins); a token covers paired devices too.
 */
export type WhoKind =
  "everyone" | "identity" | "set" | "person" | "token" | "place" | "repo" | "oauth" | "proxy_token" | "view";

export const whoKindOf = (member: Member): WhoKind =>
  member.kind === "leaf" ? member.verifier : member.kind;

/** A Member that holds others: an account (its sign-ins) or a group (its members). */
export type HolderMember = IdentityMember | SetMember;

/** The directory sections, in their order, with the label of their filter chip. */
export const WHO_KINDS: readonly {
  readonly kind: WhoKind;
  readonly label: string;
  readonly section: string;
}[] = [
  { kind: "everyone", label: "Everyone", section: "Public" },
  { kind: "identity", label: "Accounts", section: "Accounts" },
  { kind: "set", label: "Groups", section: "Groups" },
  { kind: "person", label: "People", section: "People" },
  { kind: "token", label: "Devices & Tokens", section: "Devices & Tokens" },
  { kind: "place", label: "Machines", section: "Machines" },
  { kind: "oauth", label: "Apps", section: "Connected apps" },
  { kind: "proxy_token", label: "Proxy tokens", section: "Proxy tokens" },
  { kind: "repo", label: "Repos", section: "Repos" },
];

export type WhoFilter = WhoKind | "all";

/** Whether the account or set `from` holds `target`, directly or through accounts and other sets. */
export function holds(graph: Graph, from: MemberId, target: MemberId, seen = new Set<MemberId>()): boolean {
  const member = graph.members.get(from);
  if (member === undefined || seen.has(from)) return false;
  seen.add(from);
  return childrenOf(member).some((id) => id === target || holds(graph, id, target, seen));
}

/** Whether a Wire of `who` reaches `memberId`: it is the Member, or an account or set that holds it. */
export const wireReaches = (graph: Graph, who: MemberId, memberId: MemberId) =>
  who === memberId || holds(graph, who, memberId);

/** In place of the members of `Anyone who signs in`, which holds nobody. */
export const SIGNED_IN_TEXT = "Everybody who proves an email address, on the Sites you choose";

/** `dana, sam` or `dana, sam +2`: the first members of a set, or the first sign-ins of an account. */
export function setPreview(graph: Graph, set: HolderMember): string {
  if (set.id === KERNEL_SETS.signedIn.id) return SIGNED_IN_TEXT;
  const children = childrenOf(set);
  if (children.length === 0) return set.kind === "identity" ? "No sign-ins yet" : "Empty group";
  const names = children.map((id) => graph.members.get(id)?.name ?? id);
  const shown = names.slice(0, 2).join(", ");
  return names.length > 2 ? `${shown} +${names.length - 2}` : shown;
}

/** The status of the place card of a machine leaf, or null when the card is gone. */
export function placeCardOf(graph: Graph, member: Member): Card | null {
  if (member.kind !== "leaf" || member.verifier !== "place") return null;
  return graph.cards.get(member.externalId as Card["id"]) ?? null;
}

/** The pending Asks that a Member made or answers. */
export const pendingAsksOf = (member: Member, asks: readonly AskView[]): AskView[] =>
  asks.filter(
    (ask) =>
      ask.state.status === "pending" &&
      (ask.caller.id === member.id ||
        (ask.approverId === undefined ? ask.approver === member.name : ask.approverId === member.id)),
  );

/** One row of the directory. */
export interface MemberSummary {
  readonly member: Member;
  readonly kind: WhoKind;
  /** A permanent owner of the Room kitshn by K-105 (`checkK105`). */
  readonly owner: boolean;
  /** How many top-level Rooms it reaches, or `global` with a Wire on the Room kitshn. */
  readonly reach: number | "global";
  /** An active Wire to it, or to a set that holds it, needs a passkey. */
  readonly passkey: boolean;
  readonly pendingAsks: number;
  /** The muted second line. */
  readonly sub: string;
  /** Extra words that the search matches: child names of a set and the names of reached Rooms. */
  readonly words: string;
}

/** The names of the Rooms and Folders that a Member's leaves reach, as `memberReach` reads them. */
function reachedRoomNames(graph: Graph, member: Member, now: number): string[] {
  const leaves = audienceLeaves(graph, member.id);
  const names = new Set<string>();
  const top = (room: Room | undefined) =>
    room === undefined ? undefined : room.parentRoomId === null ? room : graph.rooms.get(room.parentRoomId);
  const reaches = (target: Target) => grantsOn(graph, target, now).some((grant) => leaves.has(grant.leafId));
  // A Folder counts by its own name and by the name of its Room.
  const add = (room: Room | undefined) => {
    if (room === undefined) return;
    names.add(room.name);
    const parent = top(room);
    if (parent) names.add(parent.name);
  };
  for (const room of graph.rooms.values())
    if (room.id !== KITSHN_ROOM_ID && reaches(roomTarget(room.id))) add(room);
  for (const card of graph.cards.values())
    if (reaches(cardTarget(card.id))) add(graph.rooms.get(card.roomId));
  return [...names];
}

function subOf(graph: Graph, member: Member): string {
  if (member.kind !== "leaf") return setPreview(graph, member);
  switch (member.verifier) {
    case "oauth":
      return "Connected app";
    case "view":
      return "A view of kitshn. It gives nobody access";
    case "everyone":
      return "Anyone, signed in or not";
    case "token":
      return "";
    case "place": {
      const card = placeCardOf(graph, member);
      return card === null ? "No machine card" : cardFace(card).status;
    }
    default:
      return member.externalId;
  }
}

/** One summary per Member, sorted by name. */
export function memberSummaries(graph: Graph, asks: readonly AskView[], now: number): MemberSummary[] {
  const k105 = checkK105(graph, now);
  const owners = new Set(k105.ok ? k105.owners : []);
  const counts = memberRoomCounts(graph, now);
  const topGrants = graph.rooms.has(KITSHN_ROOM_ID) ? grantsOn(graph, roomTarget(KITSHN_ROOM_ID), now) : [];
  const passkeyWires = [...graph.wires.values()].filter((wire) => wire.needsPasskey && isActive(wire, now));
  return [...graph.members.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((member) => {
      const leaves = leavesOf(graph, member.id);
      const global = topGrants.some((grant) => leaves.has(grant.leafId));
      const childNames = childrenOf(member).map((id) => graph.members.get(id)?.name ?? id);
      return {
        member,
        kind: whoKindOf(member),
        owner: owners.has(member.id),
        reach: global ? "global" : (counts.get(member.id) ?? 0),
        passkey: passkeyWires.some((wire) => wireReaches(graph, wire.who, member.id)),
        pendingAsks: pendingAsksOf(member, asks).length,
        sub: subOf(graph, member),
        words: [...childNames, ...reachedRoomNames(graph, member, now)].join(" "),
      };
    });
}

/** The rows that a search and a kind filter keep. The search matches name, identity, kind, child and Room names. */
export function filterMembers(
  summaries: readonly MemberSummary[],
  query: string,
  filter: WhoFilter,
): MemberSummary[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return summaries.filter((summary) => {
    if (filter !== "all" && summary.kind !== filter) return false;
    const { member } = summary;
    const text = [
      member.name,
      member.id,
      member.kind === "leaf"
        ? member.externalId
        : member.kind === "identity"
          ? "account identity"
          : "group set",
      member.kind === "leaf" ? member.verifier : "",
      member.id === EVERYONE_MEMBER_ID ? "public" : "",
      isGuest(member) ? "guest" : "",
      summary.words,
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** One active Wire that gives a Member access, as the Inspector shows it. */
export interface ReachWire {
  readonly wire: Wire;
  /** The account or set that the Wire names, when the Member gets it through it. null: a Wire of the Member itself. */
  readonly via: Member | null;
  /** For `everyone`: a full-level `view` compiles to an Access Bypass; anything narrower is scoped. */
  readonly bypass: boolean;
}

export interface ReachCard {
  readonly card: Card;
  readonly wires: readonly ReachWire[];
}

export interface ReachRoom {
  /** The top-level Room. */
  readonly room: Room;
  readonly level: Level;
  /** The Wires on the Room and on its Folders. */
  readonly wires: readonly ReachWire[];
  /** The cards with Wires of their own. */
  readonly cards: readonly ReachCard[];
  /** The cards that only inherit the Room. */
  readonly inherited: readonly Card[];
}

export interface AccessView {
  /** The Wires on the Room kitshn: they reach every Room and card. */
  readonly global: readonly ReachWire[];
  readonly rooms: readonly ReachRoom[];
}

/**
 * Where a Member reaches through its own Wires and those of the sets that hold it, grouped by top-level Room. The
 * Wires of `everyone` show only on `everyone` itself, so they do not repeat on every Member.
 */
export function memberAccessView(graph: Graph, memberId: MemberId, now: number): AccessView {
  const reach = (wire: Wire): ReachWire => ({
    wire,
    via: wire.who === memberId ? null : (graph.members.get(wire.who) ?? null),
    // As `everyoneViews`: no ops and no Ask. A passkey Wire reaches no `everyone` grant at all.
    bypass: wire.who === EVERYONE_MEMBER_ID && wire.ops === null && wire.asks === null && !wire.needsPasskey,
  });
  const wires = [...graph.wires.values()].filter(
    (wire) => isActive(wire, now) && graph.members.has(wire.who) && wireReaches(graph, wire.who, memberId),
  );
  const global: ReachWire[] = [];
  const byRoom = new Map<Room["id"], { wires: ReachWire[]; cards: Map<Card["id"], ReachWire[]> }>();
  const topOf = (roomId: Room["id"]) => graph.rooms.get(roomId)?.parentRoomId ?? roomId;
  const entry = (roomId: Room["id"]) => {
    let found = byRoom.get(roomId);
    if (!found) byRoom.set(roomId, (found = { wires: [], cards: new Map() }));
    return found;
  };
  for (const wire of wires) {
    if (wire.targetKind === "room") {
      if (wire.targetId === KITSHN_ROOM_ID) global.push(reach(wire));
      else entry(topOf(wire.targetId)).wires.push(reach(wire));
      continue;
    }
    const card = graph.cards.get(wire.targetId);
    if (!card) continue;
    const cards = entry(topOf(card.roomId)).cards;
    cards.set(card.id, [...(cards.get(card.id) ?? []), reach(wire)]);
  }
  const rooms = [...byRoom.entries()].flatMap(([roomId, found]): ReachRoom[] => {
    const room = graph.rooms.get(roomId);
    if (!room) return [];
    const all = [...found.wires, ...[...found.cards.values()].flat()];
    const level = all.reduce<Level>((best, each) => higherLevel(best, each.wire.level), "view");
    const cards = [...found.cards.entries()].flatMap(([cardId, held]) => {
      const card = graph.cards.get(cardId);
      return card ? [{ card, wires: held }] : [];
    });
    const inherited =
      found.wires.length === 0 ? [] : cardsInside(graph, roomId).filter((card) => !found.cards.has(card.id));
    return [{ room, level, wires: found.wires, cards, inherited }];
  });
  rooms.sort((a, b) => a.room.name.localeCompare(b.room.name));
  return { global, rooms };
}

/**
 * The account of a Member and the sets that hold it: directly, and through its account or other sets (`via` names the
 * account or set in between).
 */
export function memberGroupsOf(
  graph: Graph,
  memberId: MemberId,
): {
  readonly account: IdentityMember | null;
  readonly direct: SetMember[];
  readonly indirect: { readonly set: SetMember; readonly via: HolderMember }[];
} {
  const accountId = graph.identityOf.get(memberId);
  const found = accountId === undefined ? undefined : graph.members.get(accountId);
  const account = found?.kind === "identity" ? found : null;
  const sets = [...graph.members.values()].filter((member): member is SetMember => member.kind === "set");
  const direct = sets.filter((set) => set.memberIds.includes(memberId));
  const holders: HolderMember[] = [...(account === null ? [] : [account]), ...direct];
  const indirect = sets.flatMap((set) => {
    if (direct.includes(set)) return [];
    const via = holders.find((each) => set.memberIds.includes(each.id) || holds(graph, set.id, each.id));
    return via === undefined ? [] : [{ set, via }];
  });
  return {
    account,
    direct: direct.sort((a, b) => a.name.localeCompare(b.name)),
    indirect: indirect.sort((a, b) => a.set.name.localeCompare(b.set.name)),
  };
}

/** A leaf that an account may take, and the other account that holds it now (a leaf sits in one account at most). */
export interface SignInCandidate {
  readonly leaf: Member;
  readonly takenBy: IdentityMember | null;
}

/** Every sign-in leaf that the account `identityId` may hold, by name. */
export function signInCandidates(graph: Graph, identityId: MemberId | null): SignInCandidate[] {
  return [...graph.members.values()]
    .filter(
      (member) =>
        member.kind === "leaf" &&
        isStandardVerifier(member.verifier) &&
        member.id !== EVERYONE_MEMBER_ID &&
        !isGuest(member),
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((leaf) => {
      const holder = graph.identityOf.get(leaf.id);
      const other = holder === undefined || holder === identityId ? undefined : graph.members.get(holder);
      return { leaf, takenBy: other?.kind === "identity" ? other : null };
    });
}

/**
 * What a `member.set` adds and removes, for these `children` in place of the ones that this page shows. It sends no list,
 * because the page can miss some of them.
 */
export function holderChange(holder: HolderMember, children: readonly MemberId[]) {
  const before = childrenOf(holder);
  const add = children.filter((id) => !before.includes(id));
  const remove = before.filter((id) => !children.includes(id));
  return {
    memberId: holder.id,
    kind: holder.kind,
    ...(add.length > 0 ? { add } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  };
}
/** The `member.set` of an account or set with these children. */
export const holderSetCall = (holder: HolderMember, children: readonly MemberId[]): Call => ({
  name: "member.set",
  input: holderChange(holder, children),
});

/** The matrix diff of one target, for a preview block. */
export interface TargetDiff {
  readonly target: Target;
  readonly diff: TierDiff;
  /** A Room with no card: its future cards inherit the change. */
  readonly empty: boolean;
}

/** What a change does before it runs: the local refusal (a broken graph or K-105) and the diff of each target. */
export interface CallImpact {
  readonly calls: readonly Call[];
  readonly refusal: string | null;
  readonly after: Graph | null;
  readonly diffs: readonly TargetDiff[];
}

/**
 * The targets of the active Wires that reach `memberId` (its own and those of the sets that hold it). The Room kitshn
 * is one of them: a change of who holds it changes who holds every Room.
 */
export const reachedTargets = (graph: Graph, memberId: MemberId, now: number): Target[] => {
  const targets = new Map<string, Target>();
  for (const wire of graph.wires.values())
    if (isActive(wire, now) && graph.members.has(wire.who) && wireReaches(graph, wire.who, memberId))
      targets.set(targetKey(wire), asTarget(wire));
  return [...targets.values()];
};

/**
 * The impact of `calls`, in order, on `targets`: each call passes the local checks on the snapshot that the calls
 * before it left. Diffs with no chip drop out.
 */
export function callImpact(
  graph: Graph,
  snapshot: RoomsSnapshot,
  calls: readonly Call[],
  targets: readonly Target[],
  now: number,
  byLeaf = false,
): CallImpact {
  let next = snapshot;
  for (const [index, call] of calls.entries()) {
    const refusal = localRefusal(next, call, now);
    if (refusal !== null) return { calls, refusal, after: null, diffs: [] };
    next = applyCall(next, call, `impact-${index}`);
  }
  const after = buildGraph(next.graph);
  const diffs = targets
    .filter((target) =>
      target.targetKind === "room" ? after.rooms.has(target.targetId) : after.cards.has(target.targetId),
    )
    .map((target) => ({ target, ...wireTargetDiff(graph, after, target, now, byLeaf) }))
    // A block whose every chip stays the same tells nothing about the change.
    .filter(({ diff }) => LEVELS.some((level) => diff.tiers[level].some((chip) => chip.tone !== "same")));
  return { calls, refusal: null, after, diffs };
}

/**
 * The `member.set` of an account or set with new children, and its impact on every target that a Wire of it reaches.
 */
export function groupEditImpact(
  graph: Graph,
  snapshot: RoomsSnapshot,
  group: HolderMember,
  nextMemberIds: readonly MemberId[],
  now: number,
): CallImpact {
  const call = holderSetCall(group, nextMemberIds);
  return callImpact(graph, snapshot, [call], reachedTargets(graph, group.id, now), now, true);
}

/** Why `member.delete` cannot run, as the kernel refuses it, or null. */
export type DeleteBlock =
  | { readonly kind: "everyone" }
  | { readonly kind: "place"; readonly card: Card }
  | { readonly kind: "approves"; readonly wires: readonly Wire[] }
  /** The Member is the last leaf of a set that approves these Wires, which would then ask nobody. */
  | { readonly kind: "orphans"; readonly wires: readonly Wire[] };

/** The checks of `member.delete` (packages/edge op.ts `memberDelete`), which `device.revoke` shares but `place`. */
export function deleteBlock(graph: Graph, member: Member): DeleteBlock | null {
  if (member.id === EVERYONE_MEMBER_ID) return { kind: "everyone" };
  const card = placeCardOf(graph, member);
  if (card !== null) return { kind: "place", card };
  const wires = [...graph.wires.values()].filter((wire) => wire.asks === member.id);
  return wires.length > 0 ? { kind: "approves", wires } : null;
}

/**
 * The impact of deleting a Member: its Wires go, and every account and set drops it. `device.revoke` of a token does the same to
 * the graph, so its preview is this one too.
 */
export function memberDeleteImpact(
  graph: Graph,
  snapshot: RoomsSnapshot,
  member: Member,
  now: number,
): CallImpact & { readonly block: DeleteBlock | null } {
  const block = deleteBlock(graph, member);
  const call: Call = { name: "member.delete", input: { memberId: member.id } };
  const impact = callImpact(graph, snapshot, [call], reachedTargets(graph, member.id, now), now, true);
  // `member.delete` refuses this too; `device.revoke` of a token does not, so a token keeps its kernel's rule.
  const token = member.kind === "leaf" && member.verifier === "token";
  const after = impact.after;
  const orphans =
    block !== null || token || after === null
      ? []
      : [...after.wires.values()].filter((wire) => {
          const asks = askedMember(wire.asks);
          return (
            asks !== null &&
            after.members.has(asks) &&
            (graph.leavesOf.get(asks)?.size ?? 0) > 0 &&
            leavesOf(after, asks).size === 0
          );
        });
  return { ...impact, block: orphans.length > 0 ? { kind: "orphans", wires: orphans } : block };
}
