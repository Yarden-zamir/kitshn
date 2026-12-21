// The bridge from the v3 store (plain string ids) to a validated `@kitshn/core` Graph (branded ids).
import {
  VERIFIERS,
  buildGraph,
  getLeaf,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type Room,
  type RoomId,
  type Verifier,
  type Wire,
  type WireId,
} from "@kitshn/core";
import { sampleSql, storageKey } from "../db/cost.ts";
import { PluginError } from "../plugins/contract.ts";
import * as store from "../db/store.ts";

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
    asks: row.asks as MemberId | null,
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
export const nameOf = (graph: Graph, id: string): string => graph.members.get(id as MemberId)?.name ?? id;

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

export const toMember = (
  row: store.Member,
  memberIds: readonly string[],
  machines?: ReadonlyMap<string, string>,
): Member => {
  const original = memberName(row.body, row.id);
  const name = displayName(row, machines);
  const named = (member: Member) => {
    if (original !== name) originalNames.set(member, original);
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
  });
};

/** Keep membership edges and generated display labels identical for both policy readers. */
export function graphEntities({
  rooms,
  cards,
  members,
  edges,
}: Omit<ReturnType<typeof store.graphRows>, "wires">) {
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
const snapshots = new WeakMap<SqlStorage, { revision: string; graph: Graph }>();
export function loadGraph(sql: SqlStorage): Graph {
  const revision = store.getMeta(sql, "graph_revision");
  const previous = snapshots.get(storageKey(sql));
  if (previous && previous.revision === revision) return previous.graph;
  const rows = sampleSql(sql, "graph.load", (sql) => graphRowsAt(sql, revision));
  const graph = buildGraph({ ...graphEntities(rows), wires: rows.wires.map(toWire) });
  if (revision !== null) snapshots.set(storageKey(sql), { revision, graph });
  return graph;
}

// budget/graph-snapshot: hibernation drops the in-memory graph, and each wake would read every graph row again
// (about 900 rows on a five-machine map). The rows are kept as one `meta` value under the revision they were read
// at, so a wake reads 2 rows. graph_revision rotates in the same transaction as any graph change, including writes
// of an older Worker, so a stored snapshot is only ever used for the exact rows it was built from.
export const GRAPH_SNAPSHOT_KEY = "graph_snapshot";
// SQLite in Durable Objects caps a value at 2 MB. A larger map falls back to reading the rows.
const SNAPSHOT_MAX_CHARS = 1_000_000;
type GraphRows = ReturnType<typeof store.graphRows>;

export function graphRowsAt(sql: SqlStorage, revision: string | null): GraphRows {
  if (revision === null) return store.graphRows(sql);
  const stored = store.getMeta(sql, GRAPH_SNAPSHOT_KEY);
  const prefix = `${revision}\n`;
  if (stored?.startsWith(prefix)) {
    try {
      const { edges, ...rest } = JSON.parse(stored.slice(prefix.length)) as Omit<GraphRows, "edges"> & {
        edges: [string, GraphRows["edges"] extends Map<string, infer V> ? V : never][];
      };
      return { ...rest, edges: new Map(edges) };
    } catch {
      // An unreadable snapshot is rebuilt from the rows below.
    }
  }
  const rows = store.graphRows(sql);
  const body = JSON.stringify({ ...rows, edges: [...rows.edges] });
  if (prefix.length + body.length <= SNAPSHOT_MAX_CHARS)
    store.putMeta(sql, GRAPH_SNAPSHOT_KEY, prefix + body);
  return rows;
}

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
  if (leaf.verifier === "oauth" || leaf.verifier === "proxy_token")
    throw new PluginError("refused", "An app connection or proxy token cannot act as a machine caller.");
  return { leafId: memberId, verifier: leaf.verifier, externalId: leaf.externalId };
}
