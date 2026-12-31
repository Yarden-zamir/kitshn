// The bridge from the v3 store (plain string ids) to a validated `@kitshn/core` Graph (branded ids).
import {
  isRecord,
  AT_PAGE,
  AT_PAGE_NAME,
  KITSHN_ROOM_ID,
  normalizeWireRequirements,
  EVERYONE_MEMBER_ID,
  principalOf,
  VERIFIERS,
  buildGraph,
  keepRequirements,
  kernelRequirements,
  type KernelCall,
  type Requirement,
  getLeaf,
  showValue,
  type Asks,
  type Card,
  type CardId,
  type Graph,
  type LeafMember,
  type Member,
  type MemberId,
  type Room,
  type RoomId,
  type Verifier,
  type Wire,
  type WireId,
  type AskNames,
} from "@kitshn/core";
import { ACCESS_WINDOW_MS, type WireRequirement } from "@kitshn/core/client";
import { sampleSql, storageKey } from "../db/cost.ts";
import { PluginError } from "../plugins/contract.ts";
import * as store from "../db/store.ts";
import { identitySwitchedOn } from "./identity-on.ts";
import { awaitsResume, closedRows, ownersLeft } from "./closed.ts";

export const toRoom = (row: store.Room): Room => ({
  id: row.id as RoomId,
  parentRoomId: row.parentRoomId as RoomId | null,
  name: row.name,
});

export const toCard = (row: store.Card): Card => ({
  ...row,
  id: row.id as CardId,
  placeId: row.placeId as CardId | null,
  roomId: row.roomId as RoomId,
});

export const toWire = (row: store.Wire): Wire => {
  const fields = {
    id: row.id as WireId,
    who: row.who as MemberId,
    level: row.level,
    ops: row.ops,
    needsPasskey: row.needsPasskey,
    asks: row.asks as Asks,
    ...(row.self === false ? { self: false as const } : {}),
    endsAt: row.endsAt,
  };
  return row.targetKind === "room"
    ? { ...fields, targetKind: "room", targetId: row.targetId as RoomId }
    : { ...fields, targetKind: "card", targetId: row.targetId as CardId };
};

const isVerifier = (value: string): value is Verifier => (VERIFIERS as readonly string[]).includes(value);

/**
 * The display name that `member.set` keeps in the member body. Known limit: a row without one (from the importer)
 * shows its id. Revisit when the importer (WP1.4) writes names.
 */
export const memberName = (body: store.Json, id: string): string => {
  const name = typeof body === "object" && body !== null && "name" in body ? body.name : undefined;
  return typeof name === "string" ? name : id;
};

/** The name of a Member in the graph, or its id when it is gone. */
export const nameOf = (graph: Graph, id: string): string =>
  id === AT_PAGE ? AT_PAGE_NAME : (graph.members.get(id)?.name ?? id);

/** The title that a card shows: its name, else its id. */
export const cardTitle = (card: { readonly id: string; readonly name: string }): string =>
  card.name === "" ? card.id : card.name;

/** The Access service token id that a `token` leaf keeps in its member body (K-402), or null. */
export const serviceTokenIdOf = (body: store.Json): string | null => {
  const id =
    typeof body === "object" && body !== null && "serviceTokenId" in body ? body.serviceTokenId : undefined;
  return typeof id === "string" && id !== "" ? id : null;
};

/** Whether a `token` leaf body marks a token that a device invite made, so kitshn may delete its service token. */
export const madeByInvite = (body: store.Json): boolean =>
  typeof body === "object" && body !== null && "device" in body && body.device === true;

export function threadName(machine: string, title?: string) {
  return title ? `${title} · T3 on ${machine}` : `T3 thread on ${machine}`;
}

// Resolve old generated labels on read. An explicit member.set replaces the generated body.
function displayName(row: store.Member, machines?: ReadonlyMap<string, string>): string {
  const name = memberName(row.body, row.id);
  if (row.kind === "set" && row.id.startsWith("grp-") && name.endsWith("/t3:agents")) {
    const machine = machines?.get(name.slice(0, -"/t3:agents".length));
    if (machine) return `T3 agents on ${machine}`;
  }
  if (
    row.kind === "leaf" &&
    row.verifier === "place" &&
    typeof row.body === "object" &&
    row.body !== null &&
    "parentPlaceId" in row.body &&
    typeof row.body.parentPlaceId === "string"
  ) {
    const place = row.body.parentPlaceId;
    const prefix = row.externalId.slice(place.length + 1) + " on ";
    if (row.externalId.startsWith(`${place}/t3:thread-`) && name.startsWith(prefix)) {
      const title = "title" in row.body && typeof row.body.title === "string" ? row.body.title : undefined;
      return threadName(machines?.get(place) ?? name.slice(prefix.length), title);
    }
  }
  return name;
}

// Approval fingerprints bind the original generated name, including for Asks made before
// display titles existed. Explicitly named Members still bind their complete current row.
const originalNames = new WeakMap<Member, string>();
export function reviewMember(member: Member | undefined) {
  const name = member && originalNames.get(member);
  return name && member ? { ...member, name } : member;
}

/** The titles that threads gave themselves, by Member. No title is an empty one. */
export type Titles = Readonly<Record<string, string>>;
const threadTitles = new WeakMap<Member, string>();
/** Those of the threads that this page names. */
export const titlesIn = (graph: Graph, page: unknown): Titles => {
  const text = JSON.stringify(page);
  // Most lines put quotes around a name, and then its own quotes and line breaks are escaped once more.
  const inside = (name: string) => JSON.stringify(name).slice(1, -1);
  const names = (name: string) => text.includes(inside(name)) || text.includes(inside(inside(name)));
  return Object.fromEntries(
    [...graph.members.values()].flatMap((member) => {
      const title = threadTitles.get(member);
      return title === undefined || !names(member.name) ? [] : [[member.id, title]];
    }),
  );
};
/**
 * The map with these titles of threads, and all else as it is now, also the machine in the name of a thread. A new title makes
 * nobody another one, so a request compares its page with the titles that it was written with.
 */
export const withTitles = (graph: Graph, titles?: Titles): Graph =>
  titles === undefined
    ? graph
    : withMembers(graph, (member) => {
        const [now, title] = [threadTitles.get(member), titles[member.id]];
        if (now === undefined || title === undefined) return member;
        const next = { ...member, name: threadName(member.name.slice(threadName("", now).length), title) };
        originalNames.set(next, originalNames.get(member)!);
        return next;
      });

/** The GitHub number of a repository, by its Member. It stays out of the Member, because requests are bound to that. */
const repoNumbers = new WeakMap<Member, string>();
export const repoNumberOf = (member: Member | undefined) => (member && repoNumbers.get(member)) ?? null;

export const toMember = (
  row: store.Member,
  memberIds: readonly string[],
  machines?: ReadonlyMap<string, string>,
): Member => {
  const original = memberName(row.body, row.id);
  const name = displayName(row, machines);
  const named = (member: Member) => {
    if (original !== name) originalNames.set(member, original);
    if (original !== name && member.kind === "leaf")
      threadTitles.set(
        member,
        isRecord(row.body) && typeof row.body["title"] === "string" ? row.body["title"] : "",
      );
    if (
      member.kind === "leaf" &&
      member.verifier === "repo" &&
      isRecord(row.body) &&
      typeof row.body["repoId"] === "string"
    )
      repoNumbers.set(member, row.body["repoId"]);
    return member;
  };
  if (row.kind === "set")
    return named({
      kind: "set",
      id: row.id as MemberId,
      name,
      memberIds: memberIds as readonly MemberId[],
      ...(row.managedBy === undefined ? {} : { managedBy: row.managedBy }),
    });
  if (row.kind === "identity")
    return { kind: "identity", id: row.id as MemberId, name, leafIds: memberIds as readonly MemberId[] };
  if (!isVerifier(row.verifier)) throw new Error(`member ${row.id} has unknown verifier "${row.verifier}"`);
  return named({
    kind: "leaf",
    id: row.id as MemberId,
    name,
    verifier: row.verifier,
    externalId: row.externalId,
    ...(store.isGuestBody(row.body) ? { guest: true as const } : {}),
  });
};

/** Keep membership edges and generated display labels identical for both policy readers. */
export function graphEntities({
  rooms,
  cards,
  members,
  edges,
}: Omit<ReturnType<typeof store.graphRows>, "wires" | "recorded">) {
  const titles = new Map(cards.map((card) => [card.id, cardTitle(card)]));
  return {
    rooms: rooms.map(toRoom),
    cards: cards.map(toCard),
    members: members.map((row) =>
      toMember(row, edges.get(row.id)?.map((edge) => edge.member_id) ?? [], titles),
    ),
  };
}

// Cache only validated facts. Policy checks still use the request's identity, proof and current time.
// The SQLite revision changes inside the writer's transaction, so neither rollback nor awaits leak a stale grant.
const snapshots = new WeakMap<SqlStorage, { revision: string; whole: Graph; shown: Graph }>();
interface Recorded {
  readonly wires: readonly store.RecordedWire[];
  /** The combined requirements by Wire id. */
  readonly requirements: ReadonlyMap<string, readonly WireRequirement[]>;
}
/** Every stored Wire of a graph, those too that the ordinary kernel cannot enforce. */
const recordings = new WeakMap<Graph, Recorded>();
/** How many Wires the ordinary kernel cannot enforce, so it left them out of this graph. */
export const omittedWires = (graph: Graph) =>
  (recordings.get(graph)?.wires.length ?? graph.wires.size) - graph.wires.size;
/** The combined requirements of a Wire, or undefined for an ordinary one. */
export const combinedRequirements = (graph: Graph, wireId: string) =>
  recordings.get(graph)?.requirements.get(wireId);

const reviews = new WeakMap<Graph, Graph>();
/**
 * The graph with every stored Wire, to show and to bind what a person reviews. It never decides: `asks` and
 * `needsPasskey` only describe a combined Wire here, so a rule on this graph could grant what the Wire does not.
 */
export function reviewGraph(graph: Graph): Graph {
  const recorded = recordings.get(graph);
  if (!recorded || recorded.wires.length === graph.wires.size) return graph;
  const known = reviews.get(graph);
  if (known) return known;
  const review = buildGraph({
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    members: [...graph.members.values()],
    wires: recorded.wires.map(toWire),
  });
  recordings.set(review, recorded);
  reviews.set(graph, review);
  return review;
}

/**
 * What a call needs. A change or the end of a share needs control of its target, and the ordinary graph leaves out one that it
 * cannot enforce. So only its target comes from the graph of all shares, and the ordinary graph still decides.
 */
export const requirementsOf = (graph: Graph, call: KernelCall): Requirement[] =>
  kernelRequirements(isShareEdit(call) ? reviewGraph(graph) : graph, call);
const isShareEdit = ({ op }: KernelCall) => op === "wire.delete" || op === "wire.set";

/** The same map with each Member as `shown` gives it, for a reader who may not see all of them (`shownGraph`). */
export function withMembers(graph: Graph, shown: (member: Member) => Member): Graph {
  const members = new Map([...graph.members].map(([id, member]) => [id, shown(member)]));
  const copy = { ...graph, members };
  const recorded = recordings.get(graph);
  if (recorded) recordings.set(copy, recorded);
  const review = reviewGraph(graph);
  if (review !== graph) reviews.set(copy, withMembers(review, shown));
  return copy;
}

/** The map with only these shares, for a text that may not depend on the others. It never decides who may call. */
export function withShares(graph: Graph, keep: (id: string) => boolean): Graph {
  const review = reviewGraph(graph);
  const next = buildGraph({
    rooms: [...review.rooms.values()],
    cards: [...review.cards.values()],
    members: [...review.members.values()],
    wires: [...review.wires.values()].filter(({ id }) => keep(id)),
  });
  const recorded = recordings.get(review);
  if (recorded) recordings.set(next, { ...recorded, wires: recorded.wires.filter(({ id }) => keep(id)) });
  return next;
}

/** The map with this card on another machine, for a move that comes later. It never decides who may call. */
export function withPlace(graph: Graph, card: Card, placeId: CardId): Graph {
  const review = reviewGraph(graph);
  const next = buildGraph({
    rooms: [...review.rooms.values()],
    cards: [...review.cards.values()].map((each) => (each.id === card.id ? { ...each, placeId } : each)),
    members: [...review.members.values()],
    wires: [...review.wires.values()],
  });
  const recorded = recordings.get(review);
  if (recorded) recordings.set(next, recorded);
  return next;
}

/** The map with one more login in these groups or accounts, for what a code lets in later. It never decides who may call. */
export function withLogin(graph: Graph, login: LeafMember, homes: readonly MemberId[]): Graph {
  const review = reviewGraph(graph);
  const joins = homes.map((id) => review.members.get(id)!);
  const next = buildGraph({
    rooms: [...review.rooms.values()],
    cards: [...review.cards.values()],
    members: [
      ...[...review.members.values()].filter((member) => !joins.includes(member)),
      login,
      ...joins.map((home): Member =>
        home.kind === "set"
          ? { ...home, memberIds: [...home.memberIds, login.id] }
          : home.kind === "identity"
            ? { ...home, leafIds: [...home.leafIds, login.id] }
            : home,
      ),
    ],
    wires: [...review.wires.values()],
  });
  const recorded = recordings.get(review);
  if (recorded) recordings.set(next, recorded);
  return next;
}

/**
 * `reviewGraph` for lines that several people read: `seen` gives each name, or the id where one of them may not see it.
 * Like that one, it never decides. `before`: the map before the change that gives `graph`. Whoever approves a new thing, or
 * one that comes back, may read its name.
 */
export function namedGraph(
  graph: Graph,
  seen: Pick<AskNames, "card" | "room" | "member">,
  before: Graph = graph,
): Graph {
  const review = reviewGraph(graph);
  const name = <K extends string, T extends { readonly name: string }>(
    all: Iterable<readonly [K, T]>,
    is: keyof typeof seen,
    old: ReadonlyMap<string, unknown>,
  ) =>
    new Map(
      [...all].map(([id, each]) => {
        if (!old.has(id)) return [id, each];
        // Every line puts the quotes around a name itself.
        const shown = seen[is](id).text.replace(showValue(each.name), () => each.name);
        return [id, { ...each, name: shown }];
      }),
    );
  const named = {
    ...review,
    cards: name(review.cards, "card", before.cards),
    rooms: name(review.rooms, "room", before.rooms),
    members: name(review.members, "member", before.members),
  };
  const recorded = recordings.get(review);
  if (recorded) recordings.set(named, recorded);
  return named;
}

/**
 * Whether this Wire opens the reads of a person without its proof: full control of the top Room that waits for nothing but the
 * passkey of its holder. A Wire of one right, or of something below the top Room, opens none.
 */
export const opensReads = (
  wire: Pick<Wire, "targetId" | "level" | "ops">,
  conditions: readonly WireRequirement[],
) =>
  wire.targetId === KITSHN_ROOM_ID &&
  wire.level === "control" &&
  wire.ops === null &&
  conditions.every((row) => row.kind === "verification");
interface Reading {
  readonly more: readonly Wire[];
  /** With the Wires that combined approvals enforce, and without them. */
  on?: Graph;
  off?: Graph;
}
const readings = new WeakMap<Graph, Reading>();
/**
 * The graph for a read of a person that changes nothing (`access/reads-without-proof`): also with the Wires of `opensReads`
 * that it lacks. While combined approvals are off, a Wire that only they can enforce gives nothing. A call that does something
 * asks for the passkey, and never comes here. `stored`: the map that `graph` was made from, where it lost some Wires.
 */
export function readingGraph(sql: SqlStorage, graph: Graph, stored: Graph = graph): Graph {
  let reading = readings.get(graph);
  if (!reading) {
    const conditions = (wire: Wire) =>
      combinedRequirements(stored, wire.id) ?? normalizeWireRequirements(wire);
    const more = [...reviewGraph(stored).wires.values()].filter(
      (wire) => !graph.wires.has(wire.id) && opensReads(wire, conditions(wire)),
    );
    readings.set(graph, (reading = { more }));
  }
  if (reading.more.length === 0) return graph;
  const state = identitySwitchedOn(sql) ? "on" : "off";
  const more = state === "on" ? reading.more : reading.more.filter(({ id }) => stored.wires.has(id));
  if (more.length === 0) return graph;
  return (reading[state] ??= buildGraph({
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    members: [...graph.members.values()],
    wires: [...graph.wires.values(), ...more],
  }));
}

/**
 * The graph for a passkey login that an Ask recorded at `provedAt`. The proof of a combined Wire ends after its window,
 * so an old one no longer opens that Wire. A Wire of the older kind asks for a passkey once, at the call or the answer.
 */
export function graphForProof(graph: Graph, provedAt: number, now: number): Graph {
  if (now - provedAt <= ACCESS_WINDOW_MS) return graph;
  const verifies = (wire: Wire) =>
    combinedRequirements(graph, wire.id)?.some((row) => row.kind === "verification") === true;
  const wires = [...graph.wires.values()];
  if (!wires.some(verifies)) return graph;
  return buildGraph({
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    members: [...graph.members.values()],
    wires: wires.filter((wire) => !verifies(wire)),
  });
}

/** The graph that decides. After a copy came back, it holds only the named owners until Resume (closed.ts). */
export const loadGraph = (sql: SqlStorage): Graph => graphs(sql).shown;

/**
 * The stored graph, also before Resume. Only for a call that kitshn admitted as one of the named owners: to show them who
 * comes back, to take access away, and to check that an owner stays.
 */
export const wholeGraph = (sql: SqlStorage): Graph => graphs(sql).whole;

function graphs(sql: SqlStorage) {
  const revision = store.getMeta(sql, "graph_revision");
  const previous = snapshots.get(storageKey(sql));
  if (previous && previous.revision === revision) return previous;
  const rows = sampleSql(sql, "graph.load", (sql) => store.graphRows(store.graphRowsAt(sql, revision)));
  const whole = recordedGraph(rows);
  const returned = awaitsResume(sql);
  const shown =
    returned === null
      ? whole
      : recordedGraph(
          ((closed) => ({ ...closed, recorded: closed.wires }))(
            closedRows(rows, ownersLeft(returned, whole, Date.now())),
          ),
        );
  if (revision !== null) snapshots.set(storageKey(sql), { revision, whole, shown });
  return { whole, shown };
}

function recordedGraph(rows: ReturnType<typeof store.graphRows>): Graph {
  const graph = buildGraph({ ...graphEntities(rows), wires: rows.wires.map(toWire) });
  const requirements = new Map(
    rows.recorded.flatMap(({ id, requirements }) => (requirements ? [[id, requirements] as const] : [])),
  );
  recordings.set(graph, { wires: rows.recorded, requirements });
  keepRequirements(graph, requirements);
  return graph;
}

/** The graph that the ordinary kernel would load after an identity change. */
export const ordinaryGraph = (
  rows: Parameters<typeof graphEntities>[0] & { readonly wires: readonly store.StoredPolicyWire[] },
  defaultAgeMs: number,
): Graph =>
  buildGraph({
    ...graphEntities(rows),
    wires: rows.wires.flatMap(store.ordinaryWire(defaultAgeMs)).map(toWire),
  });

/** The leaf that a verifier proved, or null when no Member holds that identity. */
export function findLeaf(graph: Graph, verifier: Verifier, externalId: string): MemberId | null {
  for (const member of graph.members.values())
    if (member.kind === "leaf" && member.verifier === verifier && member.externalId === externalId)
      return member.id;
  return null;
}

/** Ordinary daemon calls require an identity the machine protocol can represent. */
export function daemonCaller(graph: Graph, memberId: MemberId) {
  const leaf = getLeaf(graph, memberId);
  if (leaf.verifier === "oauth" || leaf.verifier === "view")
    throw new PluginError("refused", "An app connection or view cannot act as a machine caller.");
  return { leafId: memberId, verifier: leaf.verifier, externalId: leaf.externalId };
}

/** Whom a write of a Member records as its author. A person keeps one id on every device. */
export const authorOf = (graph: Graph, memberId: MemberId): MemberId | null =>
  memberId === EVERYONE_MEMBER_ID ? null : principalOf(graph, memberId).id;
