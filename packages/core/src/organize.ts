// A new destination inherits only its parent (or kitshn). Neither a creator Wire nor a Wire in the
// request can authorize a move, a deletion or another grant in the same command.
import { canonicalJson, showValue } from "./ask.ts";
import { isSelfReportedSet, KERNEL_SETS, SELF_REPORTED_SET_MESSAGE } from "./auto-sets.ts";
import { isActive } from "./audience.ts";
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  askedMember,
  cardTarget,
  effectiveWires,
  getCard,
  getMember,
  getRoom,
  getWire,
  isView,
  leavesOf,
  roomTarget,
  targetKey,
  type Graph,
  type RoomId,
  type Wire,
  type WireId,
} from "./model.ts";
import { SIGNED_IN_TARGET_MESSAGE } from "./signed-in.ts";
import { askedName } from "./wire-text.ts";
import type { OpInput } from "./ops.ts";
import type { Ask, Requirement } from "./rule.ts";

export type Organization = Omit<OpInput<"organize.createRoomAndMove">, "requestId">;
type Fields = Organization["wires"][number];
type Given = Omit<Fields, "asks"> & Pick<Wire, "asks">;

export class OrganizeError extends Error {}

/** The inherited authority of the new destination is exactly that of this existing Room. */
export function organizeGrants(input: Organization): OpInput<"wire.set">[] {
  const target = roomTarget(input.parentRoomId ?? KITSHN_ROOM_ID);
  return input.wires.map((fields) => ({ ...fields, ...target, wireId: null }));
}

function emptied(graph: Graph, input: Organization): RoomId[] {
  const moving = new Set(input.cards.map(({ cardId }) => cardId));
  const sources = new Set(input.cards.map(({ fromRoomId }) => fromRoomId));
  for (const card of graph.cards.values()) if (!moving.has(card.id)) sources.delete(card.roomId);
  return [...sources].filter((id) => getRoom(graph, id).parentRoomId !== null).sort();
}

/** Use the existing op scopes on the original graph, including the destination side of card.move. */
export function organizeRequirements(graph: Graph, input: Organization): Requirement[] {
  const destination = roomTarget(input.parentRoomId ?? KITSHN_ROOM_ID);
  const needs: Requirement[] = [{ ...destination, level: "control", op: "room.create" }];
  if (input.wires.length) needs.push({ ...destination, level: "control", op: "wire.set" });
  if (input.cards.length) needs.push({ ...destination, level: "control", op: "card.move" });
  const promoted = new Set(input.promoteWireIds.map((id) => getWire(graph, id).targetId));
  for (const { cardId } of input.cards) {
    needs.push({ ...cardTarget(cardId), level: "control", op: "card.move" });
    if (promoted.has(cardId)) needs.push({ ...cardTarget(cardId), level: "control", op: "wire.delete" });
  }
  for (const id of emptied(graph, input))
    needs.push({ ...roomTarget(id), level: "control", op: "room.delete" });
  return needs;
}

// A new Wire here cannot name `self`, so a Wire that says no never matches one.
const key = ({ who, level, ops, needsPasskey, asks, endsAt, self = true }: Given & { self?: boolean }) =>
  canonicalJson({ who, level, ops, needsPasskey, asks, endsAt, self });

/** Bind the actual access paths and set memberships, without card contents, credentials or generated ids. */
export function organizeEffects(graph: Graph, input: Organization, now: number) {
  const { name, parentRoomId, wires, promoteWireIds } = input;
  if (
    parentRoomId !== null &&
    (parentRoomId === KITSHN_ROOM_ID || getRoom(graph, parentRoomId).parentRoomId !== null)
  )
    throw new OrganizeError("A Folder needs a top-level Room other than kitshn.");
  if (!name.trim() || (!input.cards.length && !wires.length))
    throw new OrganizeError("Give the Room a name and at least one card or Wire.");
  const moving = new Set(input.cards.map(({ cardId }) => cardId));
  if (moving.size !== input.cards.length) throw new OrganizeError("A card can move only once.");
  const grants = new Set(wires.map(key));
  if (grants.size !== wires.length) throw new OrganizeError("Each new Wire must be distinct.");
  for (const wire of wires) {
    if (!isActive(wire, now)) throw new OrganizeError("A Wire for the new Room expired.");
    for (const id of [wire.who, askedMember(wire.asks)]) {
      if (id === null) continue;
      const member = getMember(graph, id);
      if (id === KERNEL_SETS.signedIn.id) throw new OrganizeError(SIGNED_IN_TARGET_MESSAGE);
      if (isSelfReportedSet(member)) throw new OrganizeError(`${id} ${SELF_REPORTED_SET_MESSAGE}.`);
      if (id === wire.asks && member.kind === "leaf" && member.verifier === "oauth")
        throw new OrganizeError("A connected app cannot approve requests.");
      if (id === wire.asks && isView(member)) throw new OrganizeError("A view cannot approve requests.");
      if (member.kind === "leaf" && member.verifier === "proxy_token")
        throw new OrganizeError("A proxy token cannot receive or approve a Room Wire.");
    }
  }
  const remove = new Set<WireId>();
  for (const id of promoteWireIds) {
    const wire = getWire(graph, id);
    if (remove.has(id) || wire.targetKind !== "card" || !moving.has(wire.targetId) || !grants.has(key(wire)))
      throw new OrganizeError("Promote only matching direct Wires of the selected cards.");
    remove.add(id);
  }
  const affected = new Set<WireId>();
  const access = (all: readonly Wire[]) => {
    for (const wire of all) affected.add(wire.id);
    return all
      .filter((w) => isActive(w, now))
      .map((w) => w.id)
      .sort();
  };
  const cards = input.cards.map(({ cardId, fromRoomId }) => {
    const card = getCard(graph, cardId);
    if (card.roomId !== fromRoomId) throw new OrganizeError("A selected card moved. Check the map again.");
    const versions = Object.fromEntries(
      Object.entries(card.capabilities).map(([key, capability]) => [key, capability?.version]),
    );
    return {
      cardId,
      fromRoomId,
      placeId: card.placeId,
      versions,
      before: access(effectiveWires(graph, cardTarget(cardId))),
    };
  });
  const inherited = access(effectiveWires(graph, roomTarget(parentRoomId ?? KITSHN_ROOM_ID)));
  const folders = emptied(graph, input);
  for (const id of folders)
    for (const wire of graph.wiresOn.get(targetKey(roomTarget(id))) ?? []) remove.add(wire.id);
  const before = [...affected].sort().map((id) => getWire(graph, id));
  const members = new Set([...before, ...wires].flatMap((w) => [w.who, askedMember(w.asks) ?? []].flat()));
  const subjects = [...members].sort().map((id) => ({ id, leaves: [...leavesOf(graph, id)].sort() }));
  return {
    name,
    parentRoomId,
    cards,
    wires,
    inherited,
    folders,
    remove: [...remove].sort(),
    before,
    subjects,
  };
}

export type OrganizeEffects = ReturnType<typeof organizeEffects>;

/** One approval can cover this command only when all pending requirements accept that approver. */
export const organizeApprover = (pending: Ask["pending"]) =>
  pending[0]?.approvers.find((id) => pending.every((entry) => entry.approvers.includes(id)));

function grantText(wire: Given) {
  const scope = wire.ops === null ? "" : ` for ${showValue(wire.ops)}`;
  const passkey = wire.needsPasskey ? " with a passkey" : "";
  const approval = wire.asks === null ? "" : ` after approval by ${askedName(wire.asks, showValue)}`;
  const end = wire.endsAt === null ? "" : ` until ${wire.endsAt}`;
  return `${showValue(wire.who)} ${wire.level}${scope}${passkey}${approval}${end}`;
}

/** The caller can read the Ask too. Name requested grants and public access, never hidden Members of the source or parent. */
export function organizeText(effects: OrganizeEffects): string {
  const { name, parentRoomId, cards, wires, folders, remove, before, inherited } = effects;
  const destination = parentRoomId === null ? "Room" : `Folder in ${showValue(parentRoomId)}`;
  const parts = [`Create ${destination} named ${showValue(name)}.`];
  for (const card of cards) parts.push(`Move ${card.cardId} from ${card.fromRoomId}.`);
  for (const wire of wires) parts.push(`Grant ${grantText(wire)}.`);
  const applied = new Set(inherited);
  const removed = new Set(remove);
  const previous = new Set(cards.flatMap((card) => card.before));
  const hidden = new Map<string, number>();
  for (const wire of before) {
    if (wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID) continue;
    const action = removed.has(wire.id)
      ? "Remove"
      : wire.targetKind === "card"
        ? null
        : applied.has(wire.id)
          ? "Inherit"
          : previous.has(wire.id)
            ? "Leave"
            : null;
    if (action === null) continue;
    if (wire.who === EVERYONE_MEMBER_ID || wire.targetKind === "card")
      parts.push(`${action} ${grantText(wire)} on ${showValue(wire.targetId)}.`);
    else hidden.set(action, (hidden.get(action) ?? 0) + 1);
  }
  for (const [action, count] of hidden)
    parts.push(`${action} ${count} other ${count === 1 ? "Wire" : "Wires"}.`);
  if (folders.length) parts.push(`Delete empty Folders ${showValue(folders)}.`);
  return parts.join(" ");
}
