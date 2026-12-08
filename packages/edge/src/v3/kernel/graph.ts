// The bridge from the v3 store (plain string ids) to a validated `@kitshn/core` Graph (branded ids).
import {
  VERIFIERS,
  buildGraph,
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
import * as store from "../db/store.ts";

const ids = (sql: SqlStorage, table: "cards" | "members") =>
  sql
    .exec<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)
    .toArray()
    .map((row) => row.id);

const must = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`${what} went away while the graph loaded`);
  return value;
};

export const toRoom = (row: store.Room): Room => ({
  id: row.id as RoomId,
  parentRoomId: row.parentRoomId as RoomId | null,
  name: row.name,
});

export const toCard = (row: store.Card): Card => ({
  id: row.id as CardId,
  kind: row.kind,
  placeId: row.placeId as CardId | null,
  roomId: row.roomId as RoomId,
  body: row.body,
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

/**
 * The title that a card shows: its body `title` (plugin capability 1), else its body `name` (files, places), else
 * its id.
 */
export function cardTitle(card: Card): string {
  const body = card.body;
  const text = (key: "title" | "name") => {
    const value =
      typeof body === "object" && body !== null && key in body
        ? (body as Record<string, unknown>)[key]
        : null;
    return typeof value === "string" && value !== "" ? value : null;
  };
  return text("title") ?? text("name") ?? card.id;
}

/** The Access service token id that a `token` leaf keeps in its member body (K-402), or null. */
export const serviceTokenIdOf = (body: store.Json): string | null => {
  const id =
    typeof body === "object" && body !== null && "serviceTokenId" in body ? body.serviceTokenId : undefined;
  return typeof id === "string" && id !== "" ? id : null;
};

/** Whether a `token` leaf body marks a token that a device invite made, so kitshn may delete its service token. */
export const madeByInvite = (body: store.Json): boolean =>
  typeof body === "object" && body !== null && "device" in body && body.device === true;

export const toMember = (row: store.Member, memberIds: readonly string[]): Member => {
  const name = memberName(row.body, row.id);
  if (row.kind === "set")
    return { kind: "set", id: row.id as MemberId, name, memberIds: memberIds as readonly MemberId[] };
  if (row.kind === "identity")
    return { kind: "identity", id: row.id as MemberId, name, leafIds: memberIds as readonly MemberId[] };
  if (!isVerifier(row.verifier)) throw new Error(`member ${row.id} has unknown verifier "${row.verifier}"`);
  return {
    kind: "leaf",
    id: row.id as MemberId,
    name,
    verifier: row.verifier,
    externalId: row.externalId,
  };
};

/**
 * Every room, card, member, member edge and Wire as a Graph that `buildGraph` validated. A bad stored graph
 * throws a `GraphError`. Known limit: it reads the whole graph on each call, which suits a personal-to-team map.
 * Revisit when a map holds thousands of cards, with a graph cache that every write invalidates.
 */
export function loadGraph(sql: SqlStorage): Graph {
  const rooms = store.listRooms(sql);
  const cards = ids(sql, "cards").map((id) => must(store.getCard(sql, id), `card ${id}`));
  const members = ids(sql, "members").map((id) => must(store.getMember(sql, id), `member ${id}`));
  const wires = [
    ...rooms.flatMap((room) => store.wiresOn(sql, "room", room.id)),
    ...cards.flatMap((card) => store.wiresOn(sql, "card", card.id)),
  ];
  return buildGraph({
    rooms: rooms.map(toRoom),
    cards: cards.map(toCard),
    wires: wires.map(toWire),
    members: members.map((row) => toMember(row, row.kind === "leaf" ? [] : store.membersOf(sql, row.id))),
  });
}

/** The leaf that a verifier proved, or null when no Member holds that identity. */
export function findLeaf(graph: Graph, verifier: Verifier, externalId: string): MemberId | null {
  for (const member of graph.members.values())
    if (member.kind === "leaf" && member.verifier === verifier && member.externalId === externalId)
      return member.id;
  return null;
}
