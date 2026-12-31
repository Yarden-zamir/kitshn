// Undo patches (K-1502). Every kernel write goes through a Writer, which records the state of each row before
// the op touched it. Undo writes those states back, through a Writer too, so an undo is itself undoable.
import { activeConfigOf } from "@kitshn/core/active-site";
import { moveProblem } from "./workload-placement.ts";
import {
  GONE,
  canonicalJson,
  dropsWorkloadLan,
  childrenOf,
  type Graph,
  type MemberId,
  EVERYONE_MEMBER_ID,
  getLeaf,
  isJsonObject,
  isGoneOp,
  isStandardVerifier,
  normalizeWireRequirements,
  principalOf,
  type JsonValue,
  AT_PAGE,
  needsProblem,
  needWire,
  newNeeds,
  startScreenId,
  viewMemberName,
  viewOfCard,
  viewOfConfig,
  type CardId,
  cardTarget,
  type RoomId,
  roomTarget,
  targetKey,
  patchTiles,
  slotBelow,
  tilesPatch,
  type ViewSlot,
  type ViewTiles,
} from "@kitshn/core";
import { Schema } from "effect";
import { LEVELS, TARGET_KINDS } from "../db/schema.ts";
import {
  CARD_TAGS,
  LINK_RELATIONS,
  distinctAssignment,
  type ApprovalRow,
  parseWireRequirements,
  rulesOf,
  type CapabilityKey,
  type CapabilityRules,
  type CardCapability,
  type JsonObject,
} from "@kitshn/core/client";
import * as store from "../db/store.ts";
import { CapabilityError } from "./capability-error.ts";
import { loadGraph, wholeGraph } from "./graph.ts";
import { deleteCardSiteMeta } from "./site-meta.ts";
import { unfinishedMove } from "./release-store.ts";
import { canRestoreSite, trackSiteCard } from "./site-retention.ts";

const Id = Schema.String;
const RoomRow = Schema.Struct({
  id: Id,
  parentRoomId: Schema.NullOr(Id),
  name: Schema.String,
});
const JsonObject = Schema.Record(Schema.String, Schema.Json);
/** A card without its capabilities: each capability is its own patch row, so Undo works on one component. */
const CardRow = Schema.Struct({
  id: Id,
  placeId: Schema.NullOr(Id),
  roomId: Id,
  name: Schema.String,
  icon: Schema.NullOr(Id),
  notes: Schema.String,
  links: Schema.Array(
    Schema.Struct({ relation: Schema.Literals(LINK_RELATIONS), toCardId: Id, config: JsonObject }),
  ),
  tags: Schema.Array(Schema.Literals(CARD_TAGS)),
});
const CapabilityState = Schema.Struct({
  version: Schema.Number,
  config: JsonObject,
  grantedBy: Schema.NullOr(Id),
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
  /** Combined requirements. `asks` and `needsPasskey` then only describe them, and Undo writes these back. */
  requirements: Schema.optionalKey(Schema.Array(Schema.Json)),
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

const Cells = Schema.Literals([1, 2, 3]);
/**
 * Where a card or a Folder was on each Screen when it left its Room (`ui_layout`). null, or a Screen that had no places
 * yet and so is not in it: it had no place of its own.
 * `loose`: another tile had that place too, so kitshn drew it elsewhere. It names Screens that not everybody sees, so
 * only Undo reads it and no page shows it.
 */
const Places = Schema.Record(
  Id,
  Schema.NullOr(
    Schema.Struct({
      col: Schema.Number,
      row: Schema.Number,
      w: Cells,
      h: Cells,
      loose: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
);
/**
 * How many places one change keeps, about 150 kB of the 2 MB that a row holds. What moves beyond it still comes back to
 * its Room with Undo, but not to its place there.
 */
export const PLACES_KEPT = 2000;

/** One row before the op touched it; `before: null` means the op created the row. */
const RowPatch = Schema.Union([
  Schema.Struct({
    table: Schema.Literal("rooms"),
    id: Id,
    before: Schema.NullOr(RoomRow),
    places: Schema.optionalKey(Places),
  }),
  Schema.Struct({
    table: Schema.Literal("cards"),
    id: Id,
    before: Schema.NullOr(CardRow),
    places: Schema.optionalKey(Places),
  }),
  /**
   * One capability of a card: `{ cardId, capability, before, after }`. `after` is what the change left (null: removed);
   * History shows the diff. A value of the card (`values`) never enters a patch, so no secret reaches History.
   */
  Schema.Struct({
    table: Schema.Literal("card_capabilities"),
    id: Id,
    cardId: Id,
    capability: Schema.String,
    before: Schema.NullOr(CapabilityState),
    after: Schema.NullOr(CapabilityState),
  }),
  Schema.Struct({ table: Schema.Literal("wires"), id: Id, before: Schema.NullOr(WireRow) }),
  Schema.Struct({
    table: Schema.Literal("members"),
    id: Id,
    before: Schema.NullOr(MemberState),
    /**
     * The change created this guest. Undo takes back only the Wires: the guest leaves with the last one, stays while
     * another share needs it, and stays for good once it is a full Member (`access/guest`).
     */
    guest: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
const Patch = Schema.Array(RowPatch);

export type RowPatch = typeof RowPatch.Type;

/** The login of this person before a change, if it is another one now. A deleted person takes their apps along anyway. */
export const movedLogin = (was: Login | null | undefined, is: Login | null | undefined): boolean =>
  was?.kind === "leaf" &&
  was.verifier === "person" &&
  is?.kind === "leaf" &&
  (is.verifier !== was.verifier || is.externalId !== was.externalId);
type Login = { readonly kind: string; readonly verifier?: string; readonly externalId?: string };

export function undoMoves(patch: readonly RowPatch[]) {
  const moves: [string, string | null][] = [];
  for (const entry of patch)
    if (entry.table === "cards" && entry.before) moves.push([entry.id, entry.before.placeId]);
  return moves;
}
export type MemberState = typeof MemberState.Type;
type WireState = typeof WireRow.Type;
type PolicyRows = Pick<ReturnType<typeof store.policyGraphRows>, "wires" | "members" | "edges">;
export type CapabilityPatch = Extract<RowPatch, { readonly table: "card_capabilities" }>;

/** The patch id of one capability of a card. A card id holds no `/`. */
export const capabilityRowId = (cardId: string, capability: string) => `${cardId}/${capability}`;

// Compare only persisted fields. Sort set-like collections without changing the state saved for Undo.
function same<T>(before: T | null, next: T | null, stored: (value: T) => unknown = (value) => value) {
  if (before === null || next === null) return before === next;
  return canonicalJson(stored(before)) === canonicalJson(stored(next));
}

const sameConfig = (a: Omit<CardCapability, "version">, b: Omit<CardCapability, "version">) =>
  same(a.config, b.config) && a.grantedBy === b.grantedBy;

const rowState = (card: store.Card): store.CardRowState => {
  const { capabilities: _, ...row } = card;
  return row;
};

const storedCard = ({ id, placeId, roomId, name, icon, notes, links, tags }: store.CardRowState) => ({
  id,
  placeId,
  roomId,
  name,
  icon,
  notes,
  links: links.map(canonicalJson).sort(),
  tags: tags.toSorted(),
});

const taken = (slots: Readonly<Record<string, ViewSlot | null>>, keys: readonly string[]) =>
  keys.flatMap((key) => slots[key] ?? []);

/** The key of a card or a Folder in the slots of a Screen. */
const placeKey = (table: "rooms" | "cards", id: string) =>
  targetKey(table === "cards" ? cardTarget(id as CardId) : roomTarget(id as RoomId));

export const rowKey = (entry: Pick<RowPatch, "table" | "id">) => `${entry.table}:${entry.id}`;

/** Writes rows through the store and keeps the first state of each row that it touches. */
export class Writer {
  readonly patch: RowPatch[] = [];
  readonly #seen = new Set<string>();
  /** The Members that this change took a Wire from, and the guests that it wrote. */
  readonly #losers = new Set<string>();
  readonly #capabilities = new Map<string, { -readonly [K in keyof CapabilityPatch]: CapabilityPatch[K] }>();
  readonly #sql: SqlStorage;
  /** The map before the first write, for `moreThanHeld`. null: nothing changed yet. */
  before: Graph | null = null;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  #record(entry: RowPatch) {
    this.before ??= wholeGraph(this.#sql);
    const key = rowKey(entry);
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.patch.push(entry);
  }

  /** Every Screen as it was before this change, read once something changes its Room. */
  #tiles: Map<string, ViewTiles> | undefined;
  /** What was in a Room before the first of them left it. */
  readonly #left = new Map<string | null, readonly string[]>();
  #kept = 0;
  readonly #back: { key: string; roomId: string; places: typeof Places.Type }[] = [];

  /** Keeps the places of a card or a Folder that goes to another Room. The first Room is the one that Undo needs. */
  #leaves(table: "rooms" | "cards", id: string, roomId: string | null) {
    const at = this.patch.findIndex((entry) => entry.table === table && entry.id === id);
    const entry = this.patch[at];
    if ((entry?.table !== "rooms" && entry?.table !== "cards") || entry.places !== undefined) return;
    this.#tiles ??= store.allTiles(this.#sql);
    if (this.#kept + this.#tiles.size > PLACES_KEPT) return;
    this.#kept += this.#tiles.size;
    if (!this.#left.has(roomId)) this.#left.set(roomId, roomId === null ? [] : this.#tilesIn(roomId));
    const key = placeKey(table, id);
    const beside = this.#left.get(roomId)!.filter((each) => each !== key);
    const places = Object.fromEntries(
      [...this.#tiles].map(([scope, { slots }]) => {
        const slot = slots[key];
        if (slot === undefined) return [scope, null];
        const free = slotBelow(slot, taken(slots, beside)) === slot;
        return [scope, free ? slot : { ...slot, loose: true as const }];
      }),
    );
    this.patch[at] = { ...entry, places };
  }

  readonly #tilesIn = (roomId: string) =>
    store.contentsOf(this.#sql, roomId).map((each) => placeKey(each.kind, each.id));

  /**
   * Puts what came back to its Room on its place there, once all of it is back. Nobody chooses a place here, so it needs no
   * right on a Screen. What somebody put there meanwhile stays, and the tile goes to the next free row below.
   */
  placeBack() {
    if (this.#back.length === 0) return;
    const inRoom = new Map(
      [...new Set(this.#back.map((each) => each.roomId))].map((id) => [id, this.#tilesIn(id)]),
    );
    for (const [scope, tiles] of store.allTiles(this.#sql)) {
      const waits = new Set(this.#back.map(({ key }) => key));
      const slots: Record<string, ViewSlot | null> = {};
      for (const { key, roomId, places } of this.#back) {
        const place = places[scope];
        waits.delete(key);
        if (!place) {
          slots[key] = null;
          continue;
        }
        const { loose, ...slot } = place;
        const beside = inRoom.get(roomId)!.filter((each) => each !== key && !waits.has(each));
        slots[key] = loose ? slot : slotBelow(slot, taken({ ...tiles.slots, ...slots }, beside));
      }
      const next = patchTiles(tiles, { slots });
      if (tilesPatch(tiles, next) !== null) store.putLayout(this.#sql, scope, next as unknown as store.Json);
    }
    this.#back.length = 0;
  }

  /** Removes every Wire of a row. A deleted row drops its Wires here too, because SQLite would drop them unrecorded. */
  dropWires(table: "rooms" | "cards" | "members", id: string) {
    for (const wire of store.wiresOfRow(this.#sql, table, id)) this.wire(wire, null);
  }

  room(id: string, next: store.Room | null) {
    if (next === null) this.dropWires("rooms", id);
    const before = store.getRoom(this.#sql, id);
    if (same(before, next)) return;
    this.#record({ table: "rooms", id, before });
    if (before && next && before.parentRoomId !== next.parentRoomId)
      this.#leaves("rooms", id, before.parentRoomId);
    if (next === null) store.deleteRoom(this.#sql, id);
    else store.putRoom(this.#sql, next);
  }

  /**
   * Writes the whole state of a card (null deletes it), recording the card row and each capability that changes. Each
   * capability whose config changes takes the next version; the version that `next` names is ignored.
   */
  card(id: string, next: store.Card | null) {
    if (next === null) this.dropWires("cards", id);
    const before = store.getCard(this.#sql, id);
    const row = before === null ? null : rowState(before);
    const changed = !same(row, next, storedCard);
    if (changed) this.#record({ table: "cards", id, before: row });
    if (row && next && row.roomId !== next.roomId) this.#leaves("cards", id, row.roomId);
    const keys = new Set([
      ...Object.keys(before?.capabilities ?? {}),
      ...Object.keys(next?.capabilities ?? {}),
    ]);
    if (next === null) {
      if (!changed) return;
      this.#view(id, before?.capabilities.view ?? null, null);
      for (const key of keys) this.#recordCapability(id, key as CapabilityKey, null);
      trackSiteCard(this.#sql, id, before, null, Date.now());
      store.deleteCard(this.#sql, id);
      deleteCardSiteMeta(this.#sql, id);
    } else {
      if (changed) store.putCardRow(this.#sql, next);
      for (const key of keys) {
        const old = before?.capabilities[key as CapabilityKey] ?? null;
        const given = next.capabilities[key as CapabilityKey] ?? null;
        if (given === null && old === null) continue;
        if (given !== null && old !== null && sameConfig(old, given)) continue;
        const value = given === null ? null : { ...given, version: (old?.version ?? 0) + 1 };
        this.#recordCapability(id, key as CapabilityKey, value);
        store.putCapability(this.#sql, id, key as CapabilityKey, value);
        if (key === "view") this.#view(id, old, value);
      }
    }
    if (before === null) trackSiteCard(this.#sql, id, null, next, Date.now());
  }

  /** Writes the card row, links and tags of an existing card; its capabilities stay. */
  cardRow(id: string, next: store.CardRowState) {
    const before = store.getCard(this.#sql, id);
    if (before === null) throw new Error(`No card ${id} to change.`);
    if (same(before, next, storedCard)) return;
    this.#record({ table: "cards", id, before: rowState(before) });
    if (before.roomId !== next.roomId) this.#leaves("cards", id, before.roomId);
    store.putCardRow(this.#sql, next);
  }

  /**
   * Sets one capability of a card (null removes it) at the next version, and marks what its reconciler must apply
   * (`capability_sync`). The config check and the rules of the set are in capability-hooks.ts.
   */
  capability(
    cardId: string,
    key: CapabilityKey,
    next: { readonly config: JsonObject; readonly grantedBy: string | null } | null,
    /** What comes with it has patch rows of its own. */
    restores = false,
  ) {
    const before = store.getCapability(this.#sql, cardId, key);
    const value: CardCapability | null =
      next === null
        ? null
        : { version: (before?.version ?? 0) + 1, config: next.config, grantedBy: next.grantedBy };
    if (value !== null && before !== null && sameConfig(before, value)) return;
    if (value === null && before === null) return;
    this.#recordCapability(cardId, key, value);
    store.putCapability(this.#sql, cardId, key, value);
    if (key === "view" && !restores) this.#view(cardId, before, value);
  }

  /**
   * `access/card-view`: the Member of a view comes, gets its name and goes with the capability, on every way that writes one.
   * The shares that its card did not name before come with it. What somebody took away since stays away.
   */
  #view(cardId: string, before: CardCapability | null, after: CardCapability | null) {
    const externalId = viewOfCard(cardId as CardId);
    const id = store.leafIdOf(this.#sql, "view", externalId);
    const next = viewOfConfig(after?.config);
    if (next === null) {
      if (id !== null) this.member(id, null);
      return;
    }
    const who = id ?? crypto.randomUUID();
    const body = { name: viewMemberName(next.name) };
    this.member(who, {
      member: { id: who, kind: "leaf", verifier: "view", externalId, body },
      memberIds: [],
    });
    // After its Member went, every share is new again.
    const needs = newNeeds(id === null ? null : viewOfConfig(before?.config), next);
    if (needs.length === 0) return;
    const graph = loadGraph(this.#sql);
    const problem = needsProblem(needs, graph);
    if (problem !== null) throw new CapabilityError(problem);
    const screen = startScreenId(graph.cards.values());
    for (const need of needs) {
      const wireId = crypto.randomUUID();
      this.wire(wireId, { ...needWire(need, screen)!, id: wireId, who });
    }
  }

  #recordCapability(cardId: string, key: CapabilityKey, after: CardCapability | null) {
    const id = capabilityRowId(cardId, key);
    const seen = this.#capabilities.get(id);
    if (seen !== undefined) seen.after = after;
    else {
      const entry = {
        table: "card_capabilities" as const,
        id,
        cardId,
        capability: key,
        before: store.getCapability(this.#sql, cardId, key),
        after,
      };
      this.#capabilities.set(id, entry);
      this.#seen.add(rowKey(entry));
      this.patch.push(entry);
    }
    if (key === "workload") {
      // Keep a detached legacy Site's id reserved. Undo restores the old unversioned content path.
      if (after?.config["driver"] === "site")
        this.#sql.exec("DELETE FROM site_heads WHERE card_id=? AND revision='detached'", cardId);
      else if (this.#capabilities.get(id)?.before?.config["driver"] === "site" && after === null)
        this.#sql.exec("INSERT OR IGNORE INTO site_heads(card_id,revision) VALUES (?, 'detached')", cardId);
    }
    if (rulesOf(key).externalSync)
      store.markCapabilityDesired(this.#sql, cardId, key, after?.version ?? null);
  }

  wire(id: string, sent: WireState | null) {
    // The columns of a Wire hold no yes at the page, so such a Wire has a row of requirements beside it.
    const next =
      sent?.asks === AT_PAGE && sent.requirements === undefined
        ? {
            ...sent,
            requirements: normalizeWireRequirements({ asks: AT_PAGE, needsPasskey: sent.needsPasskey }),
          }
        : sent;
    const before = store.recordedWire(this.#sql, id) as WireState | null;
    if (same(before, next, (wire) => ({ ...wire, ops: wire.ops?.toSorted() ?? null }))) return;
    this.#record({ table: "wires", id, before });
    if (before !== null) this.#losers.add(before.who);
    if (before?.asks) this.#losers.add(before.asks);
    if (before?.requirements !== undefined) store.dropExtendedWire(this.#sql, id);
    if (next === null) store.deleteWire(this.#sql, id);
    else if (next.requirements === undefined) store.putWire(this.#sql, next);
    else {
      store.deleteWire(this.#sql, id);
      store.insertExtendedWire(this.#sql, next, parseWireRequirements(next.requirements));
    }
  }

  member(id: string, next: MemberState | null) {
    if (next === null) this.dropWires("members", id);
    const sql = this.#sql;
    const member = store.getMember(sql, id);
    const memberIds = store.membersOf(sql, id);
    const before = member === null ? null : { member, memberIds };
    if (same(before, next, (state) => ({ ...state, memberIds: state.memberIds.toSorted() }))) return;
    const isGuest = next?.member.kind === "leaf" && store.isGuestBody(next.member.body);
    this.#record({ table: "members", id, before, ...(isGuest && before === null ? { guest: true } : {}) });
    // Undo of "make them a full Member" can leave a guest whose shares ended meanwhile.
    if (isGuest) this.#losers.add(id);
    if (next === null) {
      store.deleteMember(sql, id);
      return;
    }
    store.putMember(sql, next.member);
    for (const old of memberIds) store.removeMemberEdge(sql, id, old);
    for (const memberId of next.memberIds) store.addMemberEdge(sql, id, memberId);
  }

  /** The Members that went with their last Wire. Nobody deleted them, so Undo brings them back with that Wire. */
  readonly followed = new Set<string>();

  /**
   * `access/guest`: removes each guest that lost its last Wire. Every recorded change ends with this (`commit`), so a
   * share that ends in any of them takes its guest along, and Undo brings both back. The Member of a connection goes
   * in the same way. Only the app can make the connection itself again (`retireChangedGrants`).
   */
  dropWithoutShare() {
    for (const find of [store.guestsWithoutShare, store.connectionsWithoutShare])
      for (const id of find(this.#sql, this.#losers)) {
        this.member(id, null);
        this.followed.add(id);
      }
  }

  /** Writes the `before` state of a patch row back. After the last row comes `placeBack`. */
  restore(entry: RowPatch) {
    switch (entry.table) {
      case "rooms":
        if (entry.places && entry.before?.parentRoomId)
          this.#back.push({
            key: placeKey("rooms", entry.id),
            roomId: entry.before.parentRoomId,
            places: entry.places,
          });
        return this.room(entry.id, entry.before);
      case "cards": {
        if (entry.before === null) return this.card(entry.id, null);
        // A card that a later step of this Undo brings back gets its capabilities from their own patch rows.
        if (store.getCard(this.#sql, entry.id) === null)
          return this.card(entry.id, { ...entry.before, capabilities: {} });
        if (entry.places)
          this.#back.push({
            key: placeKey("cards", entry.id),
            roomId: entry.before.roomId,
            places: entry.places,
          });
        return this.cardRow(entry.id, entry.before);
      }
      case "card_capabilities":
        // Back to the old config at a new version, so the reconcilers see a change.
        if (store.getCard(this.#sql, entry.cardId) === null) return;
        return this.capability(entry.cardId, entry.capability as CapabilityKey, entry.before, true);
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
  const isGuestId = (id: string) => store.isGuestBody(store.getMember(sql, id)?.body ?? null);
  switch (entry.table) {
    case "members": {
      const { member: row, memberIds } = entry.before;
      if (row.kind === "leaf" && store.isGuestBody(row.body)) {
        const [set] = store.setsHolding(sql, row.id);
        if (set !== undefined) return `${store.labelOf(row)} is in the group ${set} now.`;
        if (store.approves(sql, row.id)) return `${store.labelOf(row)} approves other shares now.`;
      }
      const guests = memberIds.filter((id) => isGuestId(id));
      if (guests.length > 0)
        return `The members ${guests.join(", ")} of ${row.kind} ${row.id} are guests now.`;
      if (row.kind === "leaf") {
        const holder = store.leafIdOf(sql, row.verifier, row.externalId);
        if (holder !== null && holder !== row.id)
          return row.verifier === "person"
            ? `Somebody else has the address of ${store.labelOf(row)} now.`
            : `Member ${holder} holds ${row.verifier} ${row.externalId} now.`;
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
      const { targetKind, targetId, who, asks, requirements } = entry.before;
      const approvers =
        requirements === undefined
          ? asks === null
            ? []
            : [asks]
          : parseWireRequirements(requirements).flatMap((each) =>
              each.kind === "approval" ? [each.memberId] : [],
            );
      const target = targetKind === "room" ? store.getRoom(sql, targetId) : store.getCard(sql, targetId);
      if (target === null) return `The ${targetKind} ${targetId} of Wire ${entry.id} is gone.`;
      if (!member(who)) return `Member ${who} of Wire ${entry.id} is gone.`;
      const lost = approvers.find((id) => !member(id));
      if (lost !== undefined) return `The approver ${lost} of Wire ${entry.id} is gone.`;
      const guest = approvers.find(isGuestId);
      if (guest !== undefined) return `The approver ${guest} of Wire ${entry.id} is a guest now.`;
      return null;
    }
    case "cards": {
      const { roomId, placeId } = entry.before;
      if (store.getRoom(sql, roomId) === null) return `The Room ${roomId} of card ${entry.id} is gone.`;
      if (placeId !== null && store.getCard(sql, placeId) === null)
        return `The machine ${placeId} of card ${entry.id} is gone.`;
      const gone = entry.before.links.filter((link) => store.getCard(sql, link.toCardId) === null);
      return gone.length > 0
        ? `The cards ${gone.map((link) => link.toCardId).join(", ")} that card ${entry.id} links to are gone.`
        : null;
    }
    case "rooms": {
      const parentId = entry.before.parentRoomId;
      if (parentId === null) return null;
      const parent = store.getRoom(sql, parentId);
      if (parent === null) return `The Room ${parentId} that held ${entry.id} is gone.`;
      if (parent.parentRoomId !== null) return `The Room ${parentId} that held ${entry.id} is a Folder now.`;
      return sql.exec("SELECT 1 FROM rooms WHERE parent_room_id=? LIMIT 1", entry.id).toArray().length > 0
        ? `The Room ${entry.id} holds Folders now, so it cannot be one.`
        : null;
    }
    case "card_capabilities":
      return null;
  }
}

/**
 * The rows that a sharing change wrote, for History and for `touchedLater`. Trust settings, keys and evidence are in
 * no patch, and a retired app connection leaves only its Member row.
 */
export function sharingPatch(before: PolicyRows, after: PolicyRows): RowPatch[] {
  const wires = (rows: PolicyRows) =>
    new Map(rows.wires.map((wire) => [wire.id, store.describedWire(wire) as WireState]));
  const [old, next] = [wires(before), wires(after)];
  const members = new Set(after.members.map((member) => member.id));
  return [
    ...[...new Set([...old.keys(), ...next.keys()])].flatMap((id): RowPatch[] => {
      const was = old.get(id) ?? null;
      return same(was, next.get(id) ?? null) ? [] : [{ table: "wires", id, before: was }];
    }),
    ...before.members.flatMap((member): RowPatch[] =>
      members.has(member.id)
        ? []
        : [
            {
              table: "members",
              id: member.id,
              before: {
                member,
                memberIds: before.edges.get(member.id)?.map((edge) => edge.member_id) ?? [],
              },
            },
          ],
    ),
  ];
}

export const encodePatch = (patch: readonly RowPatch[]): store.Json => Schema.encodeSync(Patch)(patch);

/** Who made a change, when, and its summary in History. */
export type Made = { at: number; member: string; summary: string };
export interface StoredChange {
  readonly id: number;
  readonly patch: readonly RowPatch[];
}

/**
 * One change with its decoded patch, or null. Known limit: the store has no read of one change, so this reads
 * the `changes` table itself. Revisit when `store.ts` gains `getChange`.
 */
export function readChange(
  sql: SqlStorage,
  change: number,
): (StoredChange & Made & { undoBlocked: string | null }) | null {
  const [row] = sql
    .exec<{ id: number; patch: string; undo_blocked: string | null } & Made>(
      "SELECT id, patch, undo_blocked, at, member, summary FROM changes WHERE id = ?",
      change,
    )
    .toArray();
  if (row === undefined) return null;
  const { id, at, member, summary, undo_blocked: undoBlocked } = row;
  return { id, at, member, summary, patch: decodePatch(row.patch), undoBlocked };
}

/** The patch of a stored `changes` row. A row that does not decode throws. */
export const decodePatch = (text: string): readonly RowPatch[] =>
  Schema.decodeUnknownSync(Patch)(JSON.parse(text)).flatMap(withoutGone);

/** Accounts (#909) and proxies left kitshn, so Undo of an older change writes none of them back. */
function withoutGone(entry: RowPatch): readonly RowPatch[] {
  if (entry.table === "card_capabilities" && GONE.includes(entry.capability)) return [];
  if (
    entry.table === "members" &&
    entry.before?.member.kind === "leaf" &&
    entry.before.member.verifier === "proxy_token"
  )
    return [];
  if (entry.table === "cards" && entry.before)
    return [
      {
        ...entry,
        before: { ...entry.before, links: entry.before.links.filter(({ relation }) => relation !== "uses") },
      },
    ];
  if (entry.table !== "wires" || !entry.before?.ops?.some(isGoneOp)) return [entry];
  const ops = entry.before.ops.filter((op) => !isGoneOp(op));
  // Without a right that is left, the Wire stays away. An empty list is no Wire that somebody made.
  return [{ ...entry, before: ops.length === 0 ? null : { ...entry.before, ops } }];
}

/** The row of a guest that the change created, which Undo leaves to the rule of guests. */
export const createdGuest = (entry: RowPatch) => entry.table === "members" && entry.guest === true;

/** The row of a guest who left, whom Undo brings back. */
export const guestReturns = (sql: SqlStorage, entry: RowPatch) =>
  entry.table === "members" &&
  entry.before !== null &&
  store.isGuestBody(entry.before.member.body) &&
  store.getMember(sql, entry.id) === null;

export const UNDOES_NOTHING = "Undo would bring nothing back: what this change held is gone from kitshn.";
/**
 * Whether Undo would write no row: the change made only Wires that are gone, or deleted only Wires to accounts (#909).
 * A guest comes back with a Wire alone (`access/guest`).
 */
export const undoesNothing = (sql: SqlStorage, patch: readonly RowPatch[]): boolean =>
  patch.every((entry) =>
    entry.table === "wires"
      ? entry.before === null && store.recordedWire(sql, entry.id) === null
      : entry.table === "members" && (createdGuest(entry) || guestReturns(sql, entry)),
  );

/** K-1506: a later change that touches a row of `change` blocks its undo, so an undo never reverts newer work. */
export function touchedLater(sql: SqlStorage, change: StoredChange): boolean {
  const keys = new Set(change.patch.filter((entry) => !createdGuest(entry)).map(rowKey));
  return sql
    .exec<{ patch: string }>("SELECT patch FROM changes WHERE id > ? ORDER BY id", change.id)
    .toArray()
    .some((row) => decodePatch(row.patch).some((entry) => keys.has(rowKey(entry))));
}

/** True when deleting the row would drop or orphan rows that later changes made. */
export function hasDependents(sql: SqlStorage, graph: Graph, entry: RowPatch): boolean {
  if (entry.table === "card_capabilities" || entry.table === "wires") return false;
  if (store.wiresOfRow(sql, entry.table, entry.id).length > 0) return true;
  switch (entry.table) {
    case "rooms":
      return (
        [...graph.cards.values()].some((card) => card.roomId === entry.id) ||
        [...graph.rooms.values()].some((room) => room.parentRoomId === entry.id)
      );
    case "cards":
      return [...graph.cards.values()].some(
        (card) => card.placeId === entry.id || card.links.some((link) => link.toCardId === entry.id),
      );
    case "members":
      // Known limit: the Asks of a member go with it (ON DELETE CASCADE). Revisit if Asks must outlive their caller.
      return [...graph.members.values()].some(
        (member) =>
          // An automated set (`all:people`) is no dependent: its keeper drops the edge with the row.
          !(member.kind === "set" && member.managedBy !== undefined) &&
          childrenOf(member).includes(entry.id as MemberId),
      );
  }
}

/** Every Wire that asks Members, with those Members. A combined Wire that the graph leaves out counts too. */
export function approvedWires(sql: SqlStorage, graph: Graph) {
  const extended = store.extendedWires(sql);
  const ids = new Set<string>(extended.map((wire) => wire.id));
  return [
    ...[...graph.wires.values()].flatMap((wire) =>
      wire.asks === null || ids.has(wire.id)
        ? []
        : [{ ...wire, approvals: normalizeWireRequirements(wire).filter((row) => row.kind === "approval") }],
    ),
    ...extended,
  ];
}

/** One approval of a Wire: who gives it, and whether a person may give it for a request of their own. */
export type Approval = Pick<ApprovalRow, "memberId" | "self">;

/**
 * Whether different people can give each approval for at least one of `recipients`, or at all while there are none. The
 * devices and logins of one identity count once. As `isApprover`, but before anybody asks.
 */
export function answerable(
  graph: Graph,
  recipients: readonly MemberId[],
  approvals: readonly Approval[],
): boolean {
  const principal = (id: MemberId) => principalOf(graph, id).id;
  const choices = approvals.map(({ memberId, self }) => ({
    self,
    ids: [...(graph.leavesOf.get(memberId) ?? [])].filter(
      (id) => id !== EVERYONE_MEMBER_ID && isStandardVerifier(getLeaf(graph, id).verifier),
    ),
  }));
  if (recipients.length === 0) return distinctAssignment(choices.map(({ ids }) => ids.map(principal)));
  return recipients.some((leaf) => {
    const asker = principal(leaf);
    const gives = (self: boolean) => (id: MemberId) =>
      principal(id) !== asker || (self && getLeaf(graph, id).verifier === "person");
    return distinctAssignment(choices.map(({ ids, self }) => ids.filter(gives(self)).map(principal)));
  });
}

/**
 * The Wires that lost an approval in a change of Members, so they could never run: different people can no longer give
 * each one, or no recipient that remains can still get them all. Removing a recipient alone loses none. `restored`: what
 * an Undo wrote back. Its combined Wires count even if the Members changed before the Undo, but only need approvers: a
 * share that gives nothing yet is better than a Room that stays deleted.
 */
export function lostApprovals(
  sql: SqlStorage,
  before: Graph,
  after: Graph,
  now: number,
  restored: readonly RowPatch[] = [],
): string[] {
  const back = new Set(
    restored.flatMap((entry) =>
      entry.table === "wires" && entry.before?.requirements !== undefined ? [entry.id] : [],
    ),
  );
  return approvedWires(sql, after)
    .filter(({ id, who, approvals, endsAt }) => {
      if (endsAt !== null && endsAt <= now) return false;
      const recipients = [...(after.leavesOf.get(who) ?? [])];
      const known = recipients.filter((leaf) => before.members.has(leaf));
      if (!answerable(after, [], approvals)) return back.has(id) || answerable(before, [], approvals);
      // A recipient that an Undo brings back had no approvals to lose, and `answerable` reads no recipients as anybody.
      return (
        !back.has(id) &&
        known.length > 0 &&
        answerable(before, known, approvals) &&
        !answerable(after, recipients, approvals)
      );
    })
    .map(({ id }) => id);
}

/** Whether a config names the Member whose grant one of its entries spends (an Action, a hook, an op button, ...). */
const namesGrant = (value: JsonValue): boolean =>
  Array.isArray(value)
    ? value.some(namesGrant)
    : isJsonObject(value) &&
      Object.entries(value).some(
        ([key, inner]) => (key === "grantedBy" && typeof inner === "string") || namesGrant(inner),
      );

/**
 * Why Undo may not write back this capability, or null. An `undoable` capability comes back after Undo checks again
 * that the caller may set it (`undoRequirements`). Any other capability comes back only with its whole card (Undo of
 * a `card.create` or a `card.delete`), and even then not one that spends the grant of a Member (`grantedBy`), which only
 * its own op writes after its own checks. Actions and an Active Site get a new grant (`setUpAgain`).
 */
function capabilityUndoProblem(
  sql: SqlStorage,
  patch: readonly RowPatch[],
  entry: CapabilityPatch,
  rulesFor: (key: CapabilityKey) => CapabilityRules,
): string | null {
  const key = entry.capability as CapabilityKey;
  const current = store.getCapability(sql, entry.cardId, key);
  const same = JSON.stringify(current?.config ?? null) === JSON.stringify(entry.before?.config ?? null);
  if (same && (current?.grantedBy ?? null) === (entry.before?.grantedBy ?? null)) return null;
  const rules = rulesFor(key);
  if (rules.undoable) return null;
  const ops = rules.ops.join(", ") || "kitshn itself";
  const wholeCard = patch.some(
    (each) =>
      each.table === "cards" &&
      each.id === entry.cardId &&
      (each.before === null || store.getCard(sql, each.id) === null),
  );
  if (!wholeCard) return `it restores the ${key} capability, which only ${ops} changes`;
  if (entry.before === null || key === "actions") return null;
  if (key === "data" && activeConfigOf({ capabilities: { data: entry.before } as never }) !== null)
    return null;
  return entry.before.grantedBy !== null || namesGrant(entry.before.config)
    ? `it restores the ${key} capability, which spends the grant of a Member; run ${ops} instead`
    : null;
}

const hostAccessList = (config: JsonObject | undefined): readonly unknown[] =>
  Array.isArray(config?.["hostAccess"]) ? config["hostAccess"] : [];

/**
 * Why Undo may not restore this card's place or workload `hostAccess` (K-818), or null. Approved host access belongs
 * to one machine and one approval, so Undo neither carries it across a `card.set_place` nor restores dropped settings.
 */
function hostAccessUndoProblem(sql: SqlStorage, entry: RowPatch): string | null {
  if (entry.table === "cards" && entry.before !== null) {
    const current = store.getCard(sql, entry.id);
    if (
      current !== null &&
      current.placeId !== entry.before.placeId &&
      hostAccessList(current.capabilities.workload?.config).length > 0
    )
      return `it moves ${entry.id} to another machine while it holds hostAccess; move it with card.set_place instead`;
  }
  if (entry.table === "card_capabilities" && entry.capability === "workload" && entry.before !== null) {
    const before = hostAccessList(entry.before.config);
    if (before.length > 0) {
      const current = hostAccessList(store.getCard(sql, entry.cardId)?.capabilities.workload?.config);
      if (JSON.stringify(before) !== JSON.stringify(current))
        return `it restores hostAccess on ${entry.cardId}; approve it through deploy instead`;
    }
  }
  return null;
}

/**
 * Why Undo may not write back this workload config, or null: it would drop LAN ingress and open the workload through
 * Cloudflare. Undo of a LAN opt-in, or of a card's creation, removes nothing that is exposed.
 */
function lanUndoProblem(sql: SqlStorage, entry: RowPatch): string | null {
  if (entry.table !== "card_capabilities" || entry.capability !== "workload") return null;
  const current = store.getCard(sql, entry.cardId)?.capabilities.workload?.config;
  return dropsWorkloadLan(current, entry.before?.config)
    ? `it removes LAN ingress from ${entry.cardId}, which would expose it through Cloudflare. Deploy a separate card instead`
    : null;
}

/**
 * Why Undo may not write back this patch, or null: the one check of `change.undo` and of `GET /api/changes/<id>`, so the
 * History never offers an Undo that the op refuses. As `card.delete` does, the values of a card never leave with an
 * Undo, which History could not bring back.
 */
export function undoProblem(
  sql: SqlStorage,
  patch: readonly RowPatch[],
  rulesFor: (key: CapabilityKey) => CapabilityRules,
): string | null {
  for (const entry of patch) {
    if (entry.table === "cards" && entry.before !== null) {
      const card = store.getCard(sql, entry.id);
      if (card && card.placeId !== entry.before.placeId) {
        const problem = moveProblem(sql, card, entry.before.placeId);
        if (problem) return problem;
      }
    }
    const remove =
      entry.table === "cards" && entry.before === null
        ? entry.id
        : entry.table === "card_capabilities" && entry.capability === "workload" && entry.before === null
          ? entry.cardId
          : null;
    const waits = remove === null ? null : unfinishedMove(sql, remove);
    if (waits !== null) return waits;
  }
  for (const entry of patch)
    if (entry.table === "cards" && entry.before === null && store.valueKeys(sql, entry.id).length > 0)
      return `it deletes ${entry.id}, which holds keys. Delete its keys first`;
  for (const entry of patch) {
    const problem = hostAccessUndoProblem(sql, entry) ?? lanUndoProblem(sql, entry);
    if (problem !== null) return problem;
  }
  for (const entry of patch)
    if (entry.table === "card_capabilities") {
      if (
        entry.capability === "workload" &&
        entry.before?.config["driver"] === "site" &&
        store.getCard(sql, entry.cardId) === null &&
        !canRestoreSite(sql, entry.cardId)
      )
        return "the site data purge already started";
      const problem = capabilityUndoProblem(sql, patch, entry, rulesFor);
      if (problem !== null) return problem;
    }
  return null;
}
