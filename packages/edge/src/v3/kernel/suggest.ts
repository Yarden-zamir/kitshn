// The `suggest` of a recipe on a first deploy (docs/internals/deploys.md K-819): where the new card goes and which
// Wires it starts with. kitshn resolves each part against this graph, the Ask shows every part, and its approver keeps,
// changes or drops each one. Only a first deploy reads it; after that the map owns placement and access.
import { readsAddresses, shownGraph } from "./shown-members.ts";
import { createHmac } from "node:crypto";
import {
  canonicalJson,
  cardTarget,
  EVERYONE_MEMBER_ID,
  approverProblem,
  isGuest,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  type ApprovedRoom,
  type ApprovedWire,
  type CardId,
  type Graph,
  type MemberId,
  type Recipient,
  type RoomId,
  type Target,
  type PlainGrant,
  isAddress,
  isPlaceCard,
  isSelfReportedSet,
  SELF_REPORTED_SET_MESSAGE,
  signedInGrantProblem,
  signedInWireProblem,
  SIGNED_IN_TARGET_MESSAGE,
  KERNEL_SETS,
} from "@kitshn/core";
import { Schema } from "effect";
import { expiresInMs, type Suggest } from "../../../../kitshn/src/v3/recipe.ts";
import * as store from "../db/store.ts";
import { Writer } from "./changes.ts";

import { cardTitle, findLeaf, loadGraph, nameOf, reviewGraph } from "./graph.ts";

/** One suggested Wire after resolution: for an existing Member, for a leaf that an approval may create, or skipped. */
export const SuggestedWireView = Schema.Struct({
  /** The position in `suggest.wires`; a `{ machine: { labels } }` Wire gives one entry per matching machine. */
  index: Schema.Number,
  label: Schema.String,
  whoKind: Schema.Literals(["everyone", "member", "email", "machine", "repo"]),
  memberId: Schema.NullOr(Schema.String),
  create: Schema.NullOr(
    Schema.Struct({ verifier: Schema.Literals(["person", "repo"]), externalId: Schema.String }),
  ),
  level: Schema.Literals(["view", "use", "control"]),
  ops: Schema.NullOr(Schema.Array(Schema.String)),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(Schema.String),
  expiresIn: Schema.NullOr(Schema.String),
  /** Why kitshn cannot make this Wire, such as an unknown Member; null when it can. */
  skipped: Schema.NullOr(Schema.String),
});
export type SuggestedWireView = typeof SuggestedWireView.Type;

export interface ResolvedSuggest {
  /** The Room that the suggestion names and that exists; null when it names none or one that does not exist. */
  readonly roomId: RoomId | null;
  /** A suggested Room name that this kitshn does not have: the approver's default is to create it. */
  readonly missingRoom: string | null;
  readonly wires: readonly SuggestedWireView[];
}

/** The Rooms that hold cards: every Room but the top one, which holds only Wires. */
export const cardRooms = (graph: Graph) =>
  [...graph.rooms.values()].filter((room) => room.id !== KITSHN_ROOM_ID);

/** A Room by id, else by name in any case. */
export function findRoom(graph: Graph, nameOrId: string): RoomId | null {
  const rooms = cardRooms(graph);
  const wanted = nameOrId.toLowerCase();
  return (
    (rooms.find((room) => room.id === nameOrId) ?? rooms.find((room) => room.name.toLowerCase() === wanted))
      ?.id ?? null
  );
}

const memberByName = (graph: Graph, name: string): MemberId | null => {
  const wanted = name.toLowerCase();
  if (wanted === "everyone") return EVERYONE_MEMBER_ID;
  for (const member of graph.members.values())
    if (nameOf(graph, member.id).toLowerCase() === wanted) return member.id;
  return null;
};

export function resolveSuggest(
  graph: Graph,
  suggest: Suggest | null | undefined,
  /**
   * Whose suggestion it is. Whoever may not read addresses learns from no answer whether somebody has one, so a typed
   * address reads as a new person to them, as in `wire.share`. The Wire still goes to whoever has it.
   */
  { memberId, now }: { readonly memberId: MemberId; readonly now: number },
  /** The new card is a Site on Cloudflare (`access/signed-in`). */
  edgeSite = false,
): ResolvedSuggest {
  const reads = readsAddresses(graph, memberId, now);
  const names = shownGraph(graph, memberId, now);
  const roomName = suggest?.room;
  const roomId = roomName === undefined ? null : findRoom(graph, roomName);
  const wires: SuggestedWireView[] = [];
  for (const [index, wire] of (suggest?.wires ?? []).entries()) {
    const asks = wire.asks === undefined ? null : memberByName(names, wire.asks);
    const base = {
      index,
      level: wire.level,
      ops: wire.ops === undefined ? null : [...wire.ops],
      needsPasskey: wire.needsPasskey ?? false,
      asks,
      expiresIn: wire.expiresIn ?? null,
    };
    const push = (entry: Omit<SuggestedWireView, keyof typeof base>) =>
      wires.push({
        ...base,
        ...entry,
        skipped:
          entry.skipped ??
          (asks === null ? null : appApproverProblem(graph, asks)) ??
          (wire.asks !== undefined && asks === null
            ? `no Member ${wire.asks} to ask`
            : asks !== null && isSelfReportedSet(graph.members.get(asks))
              ? `${wire.asks} ${SELF_REPORTED_SET_MESSAGE}`
              : null) ??
          signedInGrantProblem({ ...base, who: entry.memberId as MemberId | null }) ??
          (entry.memberId === KERNEL_SETS.signedIn.id && !edgeSite ? SIGNED_IN_TARGET_MESSAGE : null),
      });
    const who = wire.who;
    switch (who.kind) {
      case "everyone":
        push({
          label: "everyone",
          whoKind: "everyone",
          memberId: EVERYONE_MEMBER_ID,
          create: null,
          skipped: null,
        });
        break;
      case "member": {
        const memberId = memberByName(names, who.name);
        push({
          label: who.name,
          whoKind: "member",
          memberId,
          create: null,
          skipped:
            memberId === null
              ? `no Member named ${who.name}`
              : isSelfReportedSet(graph.members.get(memberId))
                ? `${who.name} ${SELF_REPORTED_SET_MESSAGE}`
                : null,
        });
        break;
      }
      case "email": {
        const externalId = who.email.toLowerCase();
        const memberId = reads ? findLeaf(graph, "person", externalId) : null;
        push({
          label: externalId,
          whoKind: "email",
          memberId,
          create: memberId === null ? { verifier: "person", externalId } : null,
          skipped: null,
        });
        break;
      }
      case "repo": {
        const externalId = who.repo.toLowerCase();
        const memberId = findLeaf(graph, "repo", externalId);
        push({
          label: externalId,
          whoKind: "repo",
          memberId,
          create: memberId === null ? { verifier: "repo", externalId } : null,
          skipped: null,
        });
        break;
      }
      case "machine": {
        const places = [...graph.cards.values()].filter(
          (card) => isPlaceCard(card) && cardTitle(card).toLowerCase() === who.name.toLowerCase(),
        );
        const what = who.name;
        if (places.length === 0)
          push({
            label: what,
            whoKind: "machine",
            memberId: null,
            create: null,
            skipped: `no machine with ${what}`,
          });
        for (const place of places) {
          const memberId = findLeaf(graph, "place", place.id);
          push({
            label: cardTitle(place),
            whoKind: "machine",
            memberId,
            create: null,
            skipped: memberId === null ? `the machine ${cardTitle(place)} is no Member yet` : null,
          });
        }
        break;
      }
    }
  }
  return { roomId, missingRoom: roomName !== undefined && roomId === null ? roomName : null, wires };
}

/** Each suggested Wire that kitshn can make, one for a new Member included. */
export const suggestedWires = (wires: readonly SuggestedWireView[]): ApprovedWire[] =>
  wires.flatMap((wire) => {
    const who =
      wire.memberId !== null
        ? { memberId: wire.memberId as MemberId }
        : wire.create === null
          ? null
          : { create: wire.create };
    if (wire.skipped !== null || who === null) return [];
    const { level, ops, needsPasskey, expiresIn } = wire;
    return [{ who, level, ops, needsPasskey, asks: wire.asks as MemberId | null, expiresIn }];
  });

/** The approved Wires when an approval names none: each suggested Wire that needs no new Member and is not skipped. */
export const defaultWires = (wires: readonly SuggestedWireView[]): ApprovedWire[] =>
  suggestedWires(wires).filter((wire) => "memberId" in wire.who);

export const noMember = (id: string) =>
  `No Member ${id}.${id.startsWith("repo:") ? " The first deploy of a repository registers it." : ""}`;

/** Why a Wire that asks `asks` cannot be for this recipient in this graph, or null. */
export function recipientProblem(graph: Graph, who: Recipient, asks: MemberId | null): string | null {
  if ("memberId" in who && !graph.members.has(who.memberId)) return noMember(who.memberId);
  for (const memberId of ["memberId" in who ? who.memberId : null, asks]) {
    if (memberId !== null && isSelfReportedSet(graph.members.get(memberId)))
      return `${nameOf(graph, memberId)} ${SELF_REPORTED_SET_MESSAGE}.`;
  }
  if ("create" in who) {
    const { verifier, externalId } = who.create;
    if (verifier === "person" && !isAddress(externalId)) return `${externalId} is no email address.`;
    if (verifier === "repo" && !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(externalId))
      return `${externalId} is no GitHub repo (owner/name).`;
  }
  return guestApproverProblem(graph, asks);
}

/**
 * A guest or an app gives no approvals: that is a duty in the map, not something that somebody shared with them. The
 * text names nobody, because the caller may have sent the id of a Member whom they cannot see.
 */
export const guestApproverProblem = (graph: Graph, id: string | null) =>
  id === null ? null : approverProblem(graph.members.get(id));

/** The page of a deploy skips such a suggestion with its reason. A guest there is refused with the answer. */
const appApproverProblem = (graph: Graph, id: string) => {
  const member = graph.members.get(id);
  return isGuest(member) ? null : approverProblem(member);
};

/** `access/signed-in`: whether a deploy may give its new Site to anyone who signs in, so its request says so. */
export const suggestsSignedIn = (wires: readonly { memberId: string | null; skipped: string | null }[]) =>
  wires.some((wire) => wire.memberId === KERNEL_SETS.signedIn.id && wire.skipped === null);

/** Why an approved Wire cannot be made in this graph, or null. */
export const approvedWireProblem = (graph: Graph, wire: ApprovedWire): string | null =>
  recipientProblem(graph, wire.who, wire.asks) ??
  signedInGrantProblem({ ...wire, who: "memberId" in wire.who ? wire.who.memberId : null }) ??
  (wire.asks !== null && !graph.members.has(wire.asks) ? `No Member ${wire.asks} to ask.` : null);

/** What an approved Wire gives on `target`, for `holdsGrant`. Its end counts from `now`. */
export const wireGrant = (target: Target, wire: ApprovedWire, now: number): PlainGrant => ({
  ...target,
  level: wire.level,
  ops: wire.ops,
  needsPasskey: wire.needsPasskey,
  asks: wire.asks,
  endsAt: wire.expiresIn === null ? null : now + expiresInMs(wire.expiresIn),
});

/** Whether an approval writes a new Member, which needs `control` on the Room `kitshn`. */
export const createsMembers = (wires: readonly ApprovedWire[] | undefined) =>
  (wires ?? []).some((wire) => "create" in wire.who);

/** Writes the approved Room of a new card in `writer`: a new top-level Room when asked, unless one has that name now. */
export function writeRoom(writer: Writer, graph: Graph, room: ApprovedRoom | null, fallback: RoomId): RoomId {
  if (room === null) return fallback;
  if ("roomId" in room) return room.roomId === KITSHN_ROOM_ID ? PRIVATE_ROOM_ID : room.roomId;
  const existing = findRoom(graph, room.create);
  if (existing !== null) return existing;
  const roomId = crypto.randomUUID() as RoomId;
  writer.room(roomId, { id: roomId, parentRoomId: null, name: room.create });
  return roomId;
}

/**
 * The Member ID of the guest at this address. It stays the same when they leave and come back, because the rows and the
 * keys of an Active Site belong to an ID. Apps show it to other visitors, so it follows from the address through the
 * private key of the Ask bindings: a plain hash would let a visitor test an address. `turn` counts the people who had
 * the address before and still hold their ID.
 */
export function guestId(key: Uint8Array, address: string, turn = 0): MemberId {
  const hex = createHmac("sha256", key)
    .update(`access/guest id\n${canonicalJson([address, turn])}`)
    .digest("hex");
  return hex.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") as MemberId;
}

/** The first ID of this address that is free. A former guest who changed their address as a full Member keeps theirs. */
function freeGuestId(graph: Graph, key: Uint8Array, address: string): MemberId {
  for (let turn = 0; ; turn++) {
    const id = guestId(key, address, turn);
    if (!graph.members.has(id)) return id;
  }
}

/**
 * Gives the Member of each recipient, and writes a leaf for an identity that nobody holds. A new person is a guest
 * (`access/guest`). Two recipients with one new identity make one leaf: `graph` predates them, so it does not have it.
 * `key` is the private key of the installation (`guestId`), or null when no recipient is new.
 */
export function recipientWriter(sql: SqlStorage, writer: Writer, graph: Graph, key: Uint8Array | null) {
  const made = new Map<string, MemberId>();
  return (who: Recipient): { readonly memberId: MemberId; readonly created: boolean } => {
    if ("memberId" in who) return { memberId: who.memberId, created: false };
    const { verifier, externalId: raw } = who.create;
    const externalId = raw.toLowerCase();
    const found = findLeaf(graph, verifier, externalId) ?? made.get(`${verifier}:${externalId}`) ?? null;
    if (found !== null) return { memberId: found, created: false };
    if (key === null) throw new Error("These Wires create no Member.");
    // A repo leaf takes the id and the owner set that its verifier gives it, so its first deploy finds it.
    const memberId =
      verifier === "person" ? freeGuestId(graph, key, externalId) : (`repo:${externalId}` as MemberId);
    made.set(`${verifier}:${externalId}`, memberId);
    const body = verifier === "person" ? { name: externalId, guest: true } : { name: externalId };
    writer.member(memberId, {
      member: { id: memberId, kind: "leaf", verifier, externalId, body },
      memberIds: [],
    });
    if (verifier === "repo") {
      const owner = externalId.split("/")[0]!;
      const setId = `github:${owner}`;
      const set = store.getMember(sql, setId);
      if (set === null || set.kind === "set")
        writer.member(setId, {
          member: { id: setId, kind: "set", body: set?.body ?? { name: `GitHub ${owner}` } },
          memberIds: [...store.membersOf(sql, setId), memberId],
        });
    }
    return { memberId, created: true };
  };
}

/**
 * Writes the new leaf Members and the Wires of a new card in `writer`, after the card itself. It skips a Wire whose
 * Member or approver `graph` no longer has, such as one that `member.delete` removed after the approval, and returns
 * why, one line per skipped Wire.
 */
export function writeWires(
  sql: SqlStorage,
  writer: Writer,
  graph: Graph,
  options: {
    readonly cardId: CardId;
    readonly wires: readonly ApprovedWire[];
    readonly now: number;
    /** For the ID of a new guest. null: these Wires create nobody, as those of a preview. */
    readonly key: Uint8Array | null;
  },
): string[] {
  const skipped: string[] = [];
  const recipient = recipientWriter(sql, writer, graph, options.key);
  for (const wire of options.wires) {
    const target = cardTarget(options.cardId);
    const problem =
      approvedWireProblem(graph, wire) ??
      ("memberId" in wire.who && wire.who.memberId === KERNEL_SETS.signedIn.id
        ? signedInWireProblem(loadGraph(sql), { ...target, ...wire, who: wire.who.memberId })
        : null);
    if (problem !== null) {
      const label = "memberId" in wire.who ? wire.who.memberId : wire.who.create.externalId;
      skipped.push(`the Wire for ${label}: ${problem}`);
      continue;
    }
    const id = crypto.randomUUID();
    writer.wire(id, {
      id,
      ...target,
      who: recipient(wire.who).memberId,
      level: wire.level,
      ops: wire.ops === null ? null : [...wire.ops],
      needsPasskey: wire.needsPasskey,
      asks: wire.asks,
      endsAt: wire.expiresIn === null ? null : options.now + expiresInMs(wire.expiresIn),
    });
  }
  return skipped;
}

/** Whether the card has this Wire already, with the same terms and without an end. */
export const hasWire = (graph: Graph, cardId: CardId, wire: ApprovedWire): boolean =>
  [...reviewGraph(graph).wires.values()].some(
    (each) =>
      each.targetKind === "card" &&
      each.targetId === cardId &&
      "memberId" in wire.who &&
      each.who === wire.who.memberId &&
      each.level === wire.level &&
      (each.ops ?? []).join() === (wire.ops ?? []).join() &&
      (each.ops === null) === (wire.ops === null) &&
      each.needsPasskey === wire.needsPasskey &&
      each.asks === wire.asks &&
      each.endsAt === null,
  );

/** The suggestions of a request for whoever approves it. Only who reads addresses learns that somebody has one already. */
export const suggestedFor = (
  graph: Graph,
  wires: readonly SuggestedWireView[],
  viewer: MemberId | undefined,
  now: number,
): readonly SuggestedWireView[] =>
  viewer === undefined || !readsAddresses(graph, viewer, now)
    ? wires
    : wires.map((wire) => {
        const memberId =
          wire.create?.verifier === "person" ? findLeaf(graph, "person", wire.create.externalId) : null;
        return memberId === null ? wire : { ...wire, memberId, create: null };
      });
