// Undo patches (K-1502). Every kernel write goes through a Writer, which records the state of each row before
// the op touched it. Undo writes those states back, through a Writer too, so an undo is itself undoable.
import {
  cardTarget,
  childrenOf,
  roomTarget,
  targetKey,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
} from "@kitshn/core";
import { Schema } from "effect";
import { LEVELS, TARGET_KINDS } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { deleteCardSiteMeta } from "./site-meta.ts";
import { trackSiteCard } from "./site-retention.ts";

const Id = Schema.String;
const RoomRow = Schema.Struct({
  id: Id,
  parentRoomId: Schema.NullOr(Id),
  name: Schema.String,
});
const CardRow = Schema.Struct({
  id: Id,
  kind: Schema.String,
  placeId: Schema.NullOr(Id),
  roomId: Id,
  body: Schema.Json,
});
const WireRow = Schema.Struct({
  id: Id,
  targetKind: Schema.Literals(TARGET_KINDS),
  targetId: Id,
  who: Id,
  level: Schema.Literals(LEVELS),
  ops: Schema.NullOr(Schema.Array(Schema.String)),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(Id),
  endsAt: Schema.NullOr(Schema.Number),
});
const MemberRow = Schema.Union([
  Schema.Struct({
    id: Id,
    kind: Schema.Literal("leaf"),
    verifier: Schema.String,
    externalId: Schema.String,
    body: Schema.Json,
  }),
  Schema.Struct({ id: Id, kind: Schema.Literal("identity"), body: Schema.Json }),
  Schema.Struct({ id: Id, kind: Schema.Literal("set"), body: Schema.Json }),
]);
/** A member row with the direct members of an identity or a set. */
const MemberState = Schema.Struct({ member: MemberRow, memberIds: Schema.Array(Id) });

/** One row before the op touched it; `before: null` means the op created the row. */
const RowPatch = Schema.Union([
  Schema.Struct({ table: Schema.Literal("rooms"), id: Id, before: Schema.NullOr(RoomRow) }),
  Schema.Struct({ table: Schema.Literal("cards"), id: Id, before: Schema.NullOr(CardRow) }),
  Schema.Struct({ table: Schema.Literal("wires"), id: Id, before: Schema.NullOr(WireRow) }),
  Schema.Struct({ table: Schema.Literal("members"), id: Id, before: Schema.NullOr(MemberState) }),
]);
const Patch = Schema.Array(RowPatch);

export type RowPatch = typeof RowPatch.Type;
export type MemberState = typeof MemberState.Type;

export const rowKey = (entry: Pick<RowPatch, "table" | "id">) => `${entry.table}:${entry.id}`;

/** Writes rows through the store and keeps the first state of each row that it touches. */
export class Writer {
  readonly patch: RowPatch[] = [];
  readonly #seen = new Set<string>();
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  #record(entry: RowPatch) {
    const key = rowKey(entry);
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.patch.push(entry);
  }

  room(id: string, next: store.Room | null) {
    this.#record({ table: "rooms", id, before: store.getRoom(this.#sql, id) });
    if (next === null) store.deleteRoom(this.#sql, id);
    else store.putRoom(this.#sql, next);
  }

  card(id: string, next: store.Card | null) {
    const before = store.getCard(this.#sql, id);
    this.#record({ table: "cards", id, before });
    if (next === null) {
      store.deleteCard(this.#sql, id);
      deleteCardSiteMeta(this.#sql, id);
    } else store.putCard(this.#sql, next);
    trackSiteCard(this.#sql, id, before, next, Date.now());
  }

  wire(id: string, next: store.Wire | null) {
    this.#record({ table: "wires", id, before: store.getWire(this.#sql, id) });
    if (next === null) store.deleteWire(this.#sql, id);
    else store.putWire(this.#sql, next);
  }

  member(id: string, next: MemberState | null) {
    const sql = this.#sql;
    const member = store.getMember(sql, id);
    const memberIds = store.membersOf(sql, id);
    this.#record({ table: "members", id, before: member === null ? null : { member, memberIds } });
    if (next === null) {
      store.deleteMember(sql, id);
      return;
    }
    store.putMember(sql, next.member);
    for (const old of memberIds) store.removeMemberEdge(sql, id, old);
    for (const memberId of next.memberIds) store.addMemberEdge(sql, id, memberId);
  }

  /** Writes the `before` state of a patch row back. */
  restore(entry: RowPatch) {
    switch (entry.table) {
      case "rooms":
        return this.room(entry.id, entry.before);
      case "cards":
        return this.card(entry.id, entry.before);
      case "wires":
        return this.wire(entry.id, entry.before);
      case "members":
        return this.member(entry.id, entry.before);
    }
  }
}

/**
 * Why the `before` row of `entry` cannot come back now, or null. A later change can take the identity of a deleted
 * leaf, or remove a row that the old row names: a member of a set, or the target, Member or approver of a Wire. The
 * check reads the store, so rows that the same Undo restored before this one count.
 */
export function restoreConflict(sql: SqlStorage, entry: RowPatch): string | null {
  if (entry.before === null) return null;
  const member = (id: string) => store.getMember(sql, id) !== null;
  switch (entry.table) {
    case "members": {
      const { member: row, memberIds } = entry.before;
      if (row.kind === "leaf") {
        const holder = store.leafIdOf(sql, row.verifier, row.externalId);
        if (holder !== null && holder !== row.id)
          return `Member ${holder} holds ${row.verifier} ${row.externalId} now.`;
      }
      const gone = memberIds.filter((id) => !member(id));
      if (gone.length > 0) return `The members ${gone.join(", ")} of ${row.kind} ${row.id} are gone.`;
      if (row.kind !== "identity") return null;
      const taken = memberIds.flatMap((id) => {
        const other = store.identityHolding(sql, id);
        return other !== null && other !== row.id ? [`${id} (in ${other})`] : [];
      });
      return taken.length > 0
        ? `The leaves ${taken.join(", ")} of identity ${row.id} sit in another identity now.`
        : null;
    }
    case "wires": {
      const { targetKind, targetId, who, asks } = entry.before;
      const target = targetKind === "room" ? store.getRoom(sql, targetId) : store.getCard(sql, targetId);
      if (target === null) return `The ${targetKind} ${targetId} of Wire ${entry.id} is gone.`;
      if (!member(who)) return `Member ${who} of Wire ${entry.id} is gone.`;
      if (asks !== null && !member(asks)) return `The approver ${asks} of Wire ${entry.id} is gone.`;
      return null;
    }
    case "rooms":
    case "cards":
      return null;
  }
}

export const encodePatch = (patch: readonly RowPatch[]): store.Json => Schema.encodeSync(Patch)(patch);

export interface StoredChange {
  readonly id: number;
  readonly patch: readonly RowPatch[];
}

/**
 * One change with its decoded patch, or null. Known limit: the store has no read of one change, so this reads
 * the `changes` table itself. Revisit when `store.ts` gains `getChange`.
 */
export function readChange(sql: SqlStorage, id: number): StoredChange | null {
  const [row] = sql
    .exec<{ id: number; patch: string }>("SELECT id, patch FROM changes WHERE id = ?", id)
    .toArray();
  if (row === undefined) return null;
  return { id: row.id, patch: decodePatch(row.patch) };
}

/** The patch of a stored `changes` row. A row that does not decode throws. */
export const decodePatch = (text: string): readonly RowPatch[] =>
  Schema.decodeUnknownSync(Patch)(JSON.parse(text));

/** K-1506: a later change that touches a row of `change` blocks its undo, so an undo never reverts newer work. */
export function touchedLater(sql: SqlStorage, change: StoredChange): boolean {
  const keys = new Set(change.patch.map(rowKey));
  return sql
    .exec<{ patch: string }>("SELECT patch FROM changes WHERE id > ? ORDER BY id", change.id)
    .toArray()
    .some((row) => decodePatch(row.patch).some((entry) => keys.has(rowKey(entry))));
}

/** True when deleting the row would drop or orphan rows that later changes made. */
export function hasDependents(graph: Graph, entry: RowPatch): boolean {
  switch (entry.table) {
    case "rooms":
      return (
        [...graph.cards.values()].some((card) => card.roomId === entry.id) ||
        [...graph.rooms.values()].some((room) => room.parentRoomId === entry.id) ||
        (graph.wiresOn.get(targetKey(roomTarget(entry.id as RoomId)))?.length ?? 0) > 0
      );
    case "cards":
      return (
        [...graph.cards.values()].some((card) => card.placeId === entry.id) ||
        (graph.wiresOn.get(targetKey(cardTarget(entry.id as CardId)))?.length ?? 0) > 0
      );
    case "members":
      // Known limit: the Asks of a member go with it (ON DELETE CASCADE). Revisit if Asks must outlive their caller.
      return (
        [...graph.wires.values()].some((wire) => wire.who === entry.id || wire.asks === entry.id) ||
        [...graph.members.values()].some((member) => childrenOf(member).includes(entry.id as MemberId))
      );
    case "wires":
      return false;
  }
}
