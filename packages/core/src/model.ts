// The four nouns of kitshn v3 (docs/v3/architecture.md section 2.1) and the graph that holds them.
// Pure: no I/O. The `effect` import is type-only, so the UI bundle stays free of `effect`.
import type { Brand } from "effect";
import type { CardParts } from "./card.ts";
import { isRestrictedVerifier, type Level, type Verifier } from "./levels.ts";

export {
  LEVELS,
  RESTRICTED_VERIFIERS,
  STANDARD_VERIFIERS,
  VERIFIERS,
  atLeast,
  higherLevel,
  isRestrictedVerifier,
  isStandardVerifier,
  type Level,
  type RestrictedVerifier,
  type StandardVerifier,
  type Verifier,
} from "./levels.ts";

export type RoomId = string & Brand.Brand<"RoomId">;
export type CardId = string & Brand.Brand<"CardId">;
export type WireId = string & Brand.Brand<"WireId">;
export type MemberId = string & Brand.Brand<"MemberId">;
export type AskId = string & Brand.Brand<"AskId">;
export type ChangeId = string & Brand.Brand<"ChangeId">;
export type JobId = string & Brand.Brand<"JobId">;

/** The states of an Ask. A cancelled Ask reads as `denied` with no answer. */
export const ASK_STATES = ["pending", "approved", "denied", "expired"] as const;
export type AskState = (typeof ASK_STATES)[number];

/** A hostname of an exposure: lowercase labels, as Cloudflare DNS takes them. */
export const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The longest zone name whose card id fits a `CardId` (64 characters). */
const ZONE_NAME_MAX = 64 - "zone-".length;
const ZONE_NAME_CHARS = new Set("abcdefghijklmnopqrstuvwxyz0123456789.-");

/**
 * The fixed id of the zone card of a DNS zone: `zone-` and the lowercase name with each `.` as `_`. A hostname holds no
 * `_`, so two zones never share an id. null for a name that does not fit.
 */
export function zoneCardId(zone: string): CardId | null {
  const name = zone.trim().toLowerCase();
  const fits =
    name.length > 0 &&
    name.length <= ZONE_NAME_MAX &&
    !name.startsWith(".") &&
    !name.startsWith("-") &&
    [...name].every((char) => ZONE_NAME_CHARS.has(char));
  if (!fits) return null;
  return `zone-${name.replaceAll(".", "_")}` as CardId;
}

/** The domain of a zone card, from its fixed id (`zoneCardId`). */
export const zoneOfCard = (cardId: CardId): string => cardId.slice("zone-".length).replaceAll("_", ".");

/** The zone card ids that may hold a hostname, the longest zone first: `a.b.c` gives `a.b.c`, `b.c`, then `c`. */
export function zoneCardIdsOf(hostname: string): CardId[] {
  const labels = hostname.trim().toLowerCase().split(".");
  return labels.flatMap((_, index) => zoneCardId(labels.slice(index).join(".")) ?? []);
}

/** `<account>.workers.dev`, the domain that Cloudflare gives each account, when the map has its address there. */
export const includedDomain = (mapHost: string): string | null =>
  /^kitshn\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev)$/.exec(mapHost.toLowerCase())?.[1] ?? null;
/** Whether a domain or an address belongs to it. Each address there is one Worker, so it takes only pages. */
export const isIncluded = (host: string) => host.toLowerCase().endsWith(".workers.dev");

/** The Room that holds cards nobody else reaches. It holds no Wires and stays a private top-level Room. */
export const PRIVATE_ROOM_ID = "private" as RoomId;
/**
 * The top Room. Every other Room, Private included, inherits its Wires, so `control` on it is what an owner holds:
 * K-105 keeps it reachable by a person. It is top-level and holds no card and no Folder: it only holds Wires. A graph without it (a part of the map, as a non-owner sees it) has no such inheritance.
 */
export const KITSHN_ROOM_ID = "kitshn" as RoomId;

/** The `ops` entry that covers every op. `<namespace>.*` covers every op of one namespace, such as `card.*`. */
export const EVERY_OP = "*";
const NAMESPACE_SUFFIX = ".*";
/**
 * The prefix of an event in a Wire `ops` list: `event:<plugin>.<name>` (events.ts). It keeps events apart from ops, so
 * `github.*` never covers `event:github.pushed`.
 */
export const EVENT_PREFIX = "event:";
/** The `ops` entry that covers every event, and no op. */
export const EVERY_EVENT = `${EVENT_PREFIX}*`;
/**
 * The right on a machine that lets subscriptions run their commands and functions there. It is no operation, so nobody
 * calls it. Whoever holds it chooses the command, but only an event starts it.
 */
export const EVENTS_RUN = "events.run";

/**
 * Whether one entry of a Wire `ops` list covers `op`: the same name, `*`, the `<namespace>.*` of the op, or for an
 * event `event:*` and `event:<plugin>.*`.
 */
export const opPatternCovers = (pattern: string, op: string) =>
  pattern === op ||
  pattern === EVERY_OP ||
  (pattern === EVERY_EVENT && op.startsWith(EVENT_PREFIX)) ||
  // `card.*` covers the ops that start with `card.`, and `event:github.*` the events that start with `event:github.`.
  (pattern.endsWith(NAMESPACE_SUFFIX) && op.startsWith(pattern.slice(0, -"*".length)));

/**
 * The built-in place of the Cloudflare edge, beside the `everyone` Member and the `kitshn` Room. It holds the `place`
 * capability (`kind: "edge"`, `ingress: "tunnel"`), is always online, and has no daemon: no `/connect` WebSocket, no
 * Session and no `place.stats`. A `site` or `cf-worker` card on the edge has it as its `placeId`.
 */
export const PLACE_EDGE_ID = "place-edge" as CardId;

/**
 * What stands for the machine of an app when the reader may not see that machine (`map/hidden-machine`). It says that
 * the app runs somewhere, and nothing else. No card id starts with `:`, and it is no DNS label.
 */
export const HIDDEN_PLACE_ID = ":hidden" as CardId;
/** The words for it, after "on". */
export const HIDDEN_PLACE = "a machine that you can't see";

/** How a place reads when the reader does not have its card, or null for a place that needs one. */
export const unseenPlace = (placeId: string | null): string | null =>
  placeId === HIDDEN_PLACE_ID ? HIDDEN_PLACE : placeId === PLACE_EDGE_ID ? "the Cloudflare edge" : null;

/**
 * The place that runs a card: the card itself for a card with the `place` capability (whose `placeId` is null), else its `placeId`. Null
 * for cards with no place. Every check of "this card runs on that place" reads it, so a machine also owns its own place
 * card, which carries its Session endpoint (docs/v3/architecture.md section 3).
 */
export const ownerPlace = (card: Pick<Card, "id" | "capabilities" | "placeId">): CardId | null =>
  // `isPlaceCard` of card.ts, inline: the `/ask` bundle reads this module and must not carry card.ts.
  card.capabilities.place !== undefined ? card.id : card.placeId;

/** A place with a daemon: every place card but `place-edge`. */
export const isMachineCard = (card: { readonly id: string; readonly capabilities: Card["capabilities"] }) =>
  card.capabilities.place !== undefined && card.id !== PLACE_EDGE_ID;

/** The machine (a place with a daemon) that runs a card, or null for the edge and for cards with no place. */
export const machinePlace = (card: {
  readonly id: string;
  readonly placeId: string | null;
  readonly capabilities: Card["capabilities"];
}): CardId | null => {
  const place = (card.capabilities.place !== undefined ? card.id : card.placeId) as CardId | null;
  return place === PLACE_EDGE_ID ? null : place;
};

/** A new proxy takes over mesh routing and writes the card's store link. */
export function proxySetupProblem(
  card: Parameters<typeof machinePlace>[0] & Pick<Card, "links">,
): string | null {
  if (card.capabilities.proxy !== undefined) return null;
  if (card.capabilities.place || machinePlace(card)) return "Use a separate card to keep the machine route";
  return card.links.some((link) => link.relation === "uses") ? "Already uses a linked store" : null;
}

/**
 * Where a deploy or an event handler runs: one Member (a machine's place leaf or a set of machines), an ordered
 * priority list (the first that has an online machine wins), or the machines in every Member of `allOf`. Each entry
 * names a Member by id, or by its name in any case (`resolveRunOn` of the edge).
 */
export type RunOnTarget = string | readonly string[] | { readonly allOf: readonly string[] };

/** A permission boundary. A Folder is a Room with a parent; the parent is always a top-level Room. */
export interface Room {
  readonly id: RoomId;
  readonly parentRoomId: RoomId | null;
  readonly name: string;
}

/** A resource on the map: its Room, its place, and its capabilities, links and tags (card.ts). It has no kind. */
export interface Card extends CardParts {
  readonly id: CardId;
  /**
   * The place card that runs this card: a machine, or `place-edge` for a site or Worker on Cloudflare. Null for a place
   * itself and for a card with no place. `machinePlace` reads the machine, null for the edge. In the map of a reader who
   * may not see that machine it is `HIDDEN_PLACE_ID`.
   */
  readonly placeId: CardId | null;
  readonly roomId: RoomId;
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
  /** false: the person who asks may not give the approval of `asks` themselves. Without it, they may. */
  readonly self?: false;
  /** Epoch ms. null: permanent. */
  readonly endsAt: number | null;
};

/**
 * The built-in leaf Member that stands for anyone, signed in or not. Every ordinary caller holds its grants too, and a request
 * with no Access login calls as it. A Wire to it is an ordinary Wire: a full-level `view` Wire compiles to an Access
 * Bypass (compile.ts).
 */
export const EVERYONE_MEMBER_ID = "everyone" as MemberId;

/** A restricted verifier (`proxy_token`) has no ordinary caller authority, including public grants. */
export function callerLeaves(graph: Graph, caller: MemberId): ReadonlySet<MemberId> {
  const member = graph.members.get(caller);
  if (member?.kind !== "leaf" || isRestrictedVerifier(member.verifier)) return new Set();
  return new Set([caller, EVERYONE_MEMBER_ID]);
}

/** The email of a person, as an Access login proves it. */
export const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,253}$/;

/** Guardrail 1: only a person can prove a passkey. Tokens, repos and places get nothing from a passkey Wire. */
export const canUsePasskey = (verifier: Verifier) => verifier === "person";

export type LeafMember = {
  readonly kind: "leaf";
  readonly id: MemberId;
  readonly name: string;
  readonly verifier: Verifier;
  /** The identity that the verifier proves: an email, a service token client id, a repo, a machine id. */
  readonly externalId: string;
  /** A person whom sharing created (guest.ts): in no set and no identity, and gone with its last Wire. */
  readonly guest?: true;
};
/**
 * One person or account behind several leaves, such as an email and the tokens of their phones. A Wire to it reaches
 * each of its leaves, and `principalOf` names it for any of them.
 */
export type IdentityMember = {
  readonly kind: "identity";
  readonly id: MemberId;
  readonly name: string;
  /** Leaves only, never `everyone`, and a leaf sits in at most one identity (`buildGraph` checks both). */
  readonly leafIds: readonly MemberId[];
};
/**
 * Who keeps the members of an automated set: the kernel (`plugin: "kernel"`, such as `all:people`) or a plugin (such as
 * `place` for `place:os-linux`). Nobody else changes, renames or deletes such a set; Wires to it work as to any set.
 */
export interface ManagedBy {
  readonly plugin: string;
  readonly key: string;
}
/** A group of Members: leaves, identities and other sets, with no cycle. */
export type SetMember = {
  readonly kind: "set";
  readonly id: MemberId;
  readonly name: string;
  readonly memberIds: readonly MemberId[];
  /** Set only on an automated set, whose members the kernel or a plugin keeps. */
  readonly managedBy?: ManagedBy;
};
export type Member = LeafMember | IdentityMember | SetMember;
/** A Member without its name. A guest is named by their email address, and not everybody may read that. */
export type UnnamedLeaf = Omit<LeafMember, "name">;
export type UnnamedMember = UnnamedLeaf | Omit<IdentityMember, "name"> | Omit<SetMember, "name">;

/** The direct Members of an identity or a set; a leaf holds none. */
export const childrenOf = (member: UnnamedMember): readonly MemberId[] =>
  member.kind === "leaf" ? [] : member.kind === "identity" ? member.leafIds : member.memberIds;

export interface GraphInput {
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly wires: readonly Wire[];
  readonly members: readonly Member[];
}

/** A validated graph with its indexes. Make one with `buildGraph` (build.ts). */
export interface Graph {
  readonly rooms: ReadonlyMap<RoomId, Room>;
  readonly cards: ReadonlyMap<CardId, Card>;
  readonly wires: ReadonlyMap<WireId, Wire>;
  readonly members: ReadonlyMap<MemberId, UnnamedMember>;
  readonly wiresOn: ReadonlyMap<string, readonly Wire[]>;
  /** The leaves of each Member, identities and sets expanded transitively. A leaf holds only itself. */
  readonly leavesOf: ReadonlyMap<MemberId, ReadonlySet<MemberId>>;
  /** The identity of each leaf that sits in one. */
  readonly identityOf: ReadonlyMap<MemberId, MemberId>;
}
/** The map as somebody reads it: only here do the Members have names (`shownGraph`). */
export interface MapFor extends Graph {
  readonly members: ReadonlyMap<MemberId, Member>;
}
/**
 * The map with every name, for what kitshn compares, binds or keeps itself. Each use says why nobody reads an email
 * address there.
 */
export const wholeMap = (graph: Graph) => graph as MapFor;

export type Noun = "room" | "card" | "wire" | "member";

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
  | { readonly issue: "unsupported-requirements"; readonly wireId: WireId }
  | { readonly issue: "empty-ops"; readonly wireId: WireId }
  | { readonly issue: "bad-ends-at"; readonly wireId: WireId }
  | { readonly issue: "place-not-a-place"; readonly cardId: CardId; readonly placeId: CardId }
  | { readonly issue: "bad-top-room"; readonly reason: "has-parent" | "holds-folder" | "holds-card" }
  /** Only the `everyone` Member is a leaf with the `everyone` verifier. */
  | { readonly issue: "bad-everyone"; readonly memberId: MemberId }
  | { readonly issue: "oauth-membership"; readonly memberId: MemberId; readonly leafId: MemberId }
  /** A guest holds only what somebody shared with it, so it sits in no set and no identity. */
  | { readonly issue: "guest-membership"; readonly memberId: MemberId; readonly leafId: MemberId }
  /** An identity holds only leaves, and never `everyone`. */
  | { readonly issue: "identity-holds-non-leaf"; readonly identityId: MemberId; readonly memberId: MemberId }
  /** A leaf sits in at most one identity. */
  | {
      readonly issue: "leaf-in-two-identities";
      readonly leafId: MemberId;
      readonly identityIds: readonly MemberId[];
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

/** Whether the card `cardId` exists and runs on the place `placeId` (`ownerPlace`). */
export const runsOn = (graph: Graph, cardId: CardId, placeId: CardId) => {
  const card = graph.cards.get(cardId);
  return card !== undefined && ownerPlace(card) === placeId;
};

export const targetKey = (target: Target) => `${target.targetKind}:${target.targetId}`;
export const roomTarget = (targetId: RoomId): Target => ({ targetKind: "room", targetId });
export const cardTarget = (targetId: CardId): Target => ({ targetKind: "card", targetId });
/** The bare target of anything that carries one, such as a Wire. */
export const asTarget = (target: Target): Target =>
  target.targetKind === "room" ? roomTarget(target.targetId) : cardTarget(target.targetId);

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

type MemberOf<G extends Graph> = G["members"] extends ReadonlyMap<MemberId, infer M> ? M : never;
export function getMember<G extends Graph>(graph: G, id: MemberId): MemberOf<G> {
  const member = graph.members.get(id) as MemberOf<G> | undefined;
  if (!member) throw new MissingError("member", id);
  return member;
}

export function getLeaf(graph: Graph, id: MemberId): UnnamedLeaf {
  const member = getMember(graph, id);
  if (member.kind !== "leaf") throw new Error(`Member ${id} is a ${member.kind}, not a leaf`);
  return member;
}

/** Who a leaf is to people: its identity when it sits in one, else the leaf itself. */
export interface Principal {
  readonly id: MemberId;
  readonly kind: "identity" | "leaf";
}

/** The Principal of a leaf, or of an identity (itself). A set stands for no one, so it throws. */
export function principalOf(graph: Graph, memberId: MemberId): Principal {
  const member = getMember(graph, memberId);
  if (member.kind === "set") throw new Error(`Member ${memberId} is a set, not a leaf or an identity`);
  const identityId = member.kind === "leaf" ? graph.identityOf.get(memberId) : undefined;
  const principal = identityId === undefined ? member : getMember(graph, identityId);
  return {
    id: principal.id,
    kind: principal.kind === "identity" ? "identity" : "leaf",
  };
}

export function leavesOf(graph: Graph, id: MemberId): ReadonlySet<MemberId> {
  const leaves = graph.leavesOf.get(id);
  if (!leaves) throw new MissingError("member", id);
  return leaves;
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
