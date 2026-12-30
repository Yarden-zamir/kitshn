// The pure effect of an op on a snapshot. It drives the optimistic UI (`useOptimistic`) and the demo backend,
// so both show the same result. The Worker stays the source of truth: the map reloads after each op.
import {
  childrenAfter,
  EVERYONE_MEMBER_ID,
  GraphError,
  buildGraph,
  checkK105,
  targetKey,
  type CardId,
  defaultPlaceOf,
  isGuest,
  normalAddress,
  personAt,
  type Graph,
  type K105Result,
  type KernelCall,
  type Level,
  type Member,
  type MemberId,
  type OpInput,
  type PauseMode,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
  type Card,
  withPlaceSetting,
  writeValuesMeta,
  type JsonObject,
  signedInWireProblem,
} from "@kitshn/core/client";
import { PRIVATE_ROOM_ID } from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";

/** The pause mode that a `pause.set` input asks for. */
export const pauseModeOf = (input: OpInput<"pause.set">): PauseMode =>
  !input.paused ? "off" : input.lockdown === true ? "lockdown" : "pause";

/** `access/guest`: a guest whose last Wire this change ends leaves with it, as in the kernel. */
function withoutEndedGuests(before: RoomsSnapshot, after: RoomsSnapshot): RoomsSnapshot {
  const holds = ({ graph }: RoomsSnapshot, id: MemberId) => graph.wires.some((wire) => wire.who === id);
  const members = after.graph.members.filter(
    (member) => !isGuest(member) || holds(after, member.id) || !holds(before, member.id),
  );
  return members.length === after.graph.members.length
    ? after
    : { ...after, graph: { ...after.graph, members } };
}

/** `newId`: the id of a room or Wire that the call creates. The Worker picks the real one. */
export const applyCall = (snapshot: RoomsSnapshot, call: Call, newId: string): RoomsSnapshot =>
  withoutEndedGuests(snapshot, callEffect(snapshot, call, newId));

function callEffect(snapshot: RoomsSnapshot, call: Call, newId: string): RoomsSnapshot {
  const { graph } = snapshot;
  const withGraph = (patch: Partial<RoomsSnapshot["graph"]>): RoomsSnapshot => ({
    ...snapshot,
    graph: { ...graph, ...patch },
  });
  switch (call.name) {
    case "card.set_place": {
      const { cardId, placeId } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => (card.id === cardId ? { ...card, placeId } : card)),
      });
    }
    case "card.move": {
      const { cardId, toRoomId } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => (card.id === cardId ? { ...card, roomId: toRoomId } : card)),
        // Private safety (docs/v3/architecture.md section 2.1): a card that enters Private loses its direct Wires.
        wires:
          toRoomId === PRIVATE_ROOM_ID
            ? graph.wires.filter((wire) => !(wire.targetKind === "card" && wire.targetId === cardId))
            : graph.wires,
      });
    }
    case "room.create": {
      const { name, parentRoomId } = call.input;
      return withGraph({ rooms: [...graph.rooms, { id: newId as RoomId, parentRoomId, name }] });
    }
    case "room.move": {
      const { roomId, toParentRoomId } = call.input;
      return withGraph({
        rooms: graph.rooms.map((room) =>
          room.id === roomId ? { ...room, parentRoomId: toParentRoomId } : room,
        ),
      });
    }
    case "room.turn_into_room": {
      const { roomId } = call.input;
      return withGraph({
        rooms: graph.rooms.map((room) => (room.id === roomId ? { ...room, parentRoomId: null } : room)),
      });
    }
    case "wire.set": {
      const { wireId, ...fields } = call.input;
      const wire: Wire = { ...fields, id: wireId ?? (newId as WireId) };
      const known = graph.wires.some((each) => each.id === wire.id);
      return withGraph({
        wires: known
          ? graph.wires.map((each) => (each.id === wire.id ? wire : each))
          : [...graph.wires, wire],
      });
    }
    case "wire.share": {
      const { who, timeZone: _, ...fields } = call.input;
      const guests: Member[] = [];
      const wires = who.map((recipient, index): Wire => {
        const id = `${newId}-${index}` as WireId;
        if ("memberId" in recipient) return { ...fields, id, who: recipient.memberId };
        // Only a command names a machine by its card. The map names the Member.
        if ("machine" in recipient) {
          const machine = graph.members.find(
            (each) =>
              each.kind === "leaf" && each.verifier === "place" && each.externalId === recipient.machine,
          );
          return { ...fields, id, who: machine?.id ?? (recipient.machine as string as MemberId) };
        }
        const externalId = normalAddress(recipient.create.externalId);
        const known = personAt(graph.members, externalId);
        if (known !== null) return { ...fields, id, who: known };
        const guest = `${newId}-guest-${index}` as MemberId;
        guests.push({
          kind: "leaf",
          id: guest,
          name: externalId,
          verifier: "person",
          externalId,
          guest: true,
        });
        return { ...fields, id, who: guest };
      });
      return withGraph({ members: [...graph.members, ...guests], wires: [...graph.wires, ...wires] });
    }
    case "wire.delete":
      return withGraph({ wires: graph.wires.filter((wire) => wire.id !== call.input.wireId) });
    case "pause.set":
      return { ...snapshot, pauseMode: pauseModeOf(call.input) };
    case "room.rename": {
      const { roomId, ...patch } = call.input;
      return withGraph({
        rooms: graph.rooms.map((room) => (room.id === roomId ? { ...room, ...patch } : room)),
      });
    }
    case "card.create": {
      const { name, roomId, placeId, notes, capabilities } = call.input;
      const card: Card = {
        id: newId as CardId,
        roomId,
        placeId,
        name,
        icon: null,
        notes: notes ?? "",
        links: [],
        tags: [],
        capabilities: Object.fromEntries(
          Object.entries(capabilities).map(([key, config]) => [key, { version: 1, config, grantedBy: null }]),
        ),
      };
      return withGraph({ cards: [...graph.cards, card] });
    }
    case "card.delete": {
      const { cardId } = call.input;
      return withGraph({
        cards: graph.cards.filter((card) => card.id !== cardId),
        wires: graph.wires.filter((wire) => !(wire.targetKind === "card" && wire.targetId === cardId)),
      });
    }
    case "room.delete": {
      const { roomId } = call.input;
      return withGraph({
        rooms: graph.rooms.filter((room) => room.id !== roomId),
        wires: graph.wires.filter((wire) => !(wire.targetKind === "room" && wire.targetId === roomId)),
      });
    }
    case "card.set_data": {
      const { cardId, ...fields } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => (card.id === cardId ? { ...card, ...fields } : card)),
      });
    }
    case "card.set_capability": {
      const { cardId, capability, config } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => {
          if (card.id !== cardId) return card;
          const before = card.capabilities[capability];
          const version = (before?.version ?? 0) + 1;
          const next =
            capability === "values_meta"
              ? (writeValuesMeta(before?.config ?? {}, config) as JsonObject)
              : config;
          // As the Worker does: a site or Worker added to a card with no place runs on place-edge.
          const placeId =
            capability === "workload" && card.placeId === null
              ? (defaultPlaceOf({ workload: config }) as CardId | null)
              : card.placeId;
          return {
            ...card,
            placeId,
            capabilities: { ...card.capabilities, [capability]: { version, config: next, grantedBy: null } },
          };
        }),
      });
    }
    case "card.remove_capability": {
      const { cardId, capability } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => {
          if (card.id !== cardId) return card;
          const { [capability]: _, ...rest } = card.capabilities;
          return { ...card, capabilities: rest };
        }),
      });
    }
    case "card.set_tags": {
      const { cardId, tags } = call.input;
      return withGraph({ cards: graph.cards.map((card) => (card.id === cardId ? { ...card, tags } : card)) });
    }
    case "member.set": {
      const { memberId, ...fields } = call.input;
      const id = memberId ?? (newId as MemberId);
      // A guest stays one until `guest: false` makes them a full Member.
      const guest =
        fields.kind === "leaf" && fields.guest !== false && isGuest(graph.members.find((m) => m.id === id));
      const before = graph.members.find((each) => each.id === id);
      // `serviceTokenId` lives in the kernel only: the graph has no field for it.
      const member: Member =
        fields.kind === "leaf"
          ? {
              kind: "leaf",
              id,
              name: fields.name,
              verifier: fields.verifier,
              externalId: fields.externalId ?? (before?.kind === "leaf" ? before.externalId : ""),
              ...(guest && { guest }),
            }
          : fields.kind === "identity"
            ? {
                kind: "identity",
                id,
                name: fields.name ?? before?.name ?? "",
                leafIds: childrenAfter(before, fields),
              }
            : {
                kind: "set",
                id,
                name: fields.name ?? before?.name ?? "",
                memberIds: childrenAfter(before, fields),
              };
      const known = graph.members.some((each) => each.id === id);
      return withGraph({
        members: known
          ? graph.members.map((each) => (each.id === id ? member : each))
          : [...graph.members, member],
      });
    }
    case "member.delete": {
      // Same cascade as the kernel: the Member's Wires go, and every account and set drops it.
      const { memberId } = call.input;
      return withGraph({
        members: graph.members
          .filter((each) => each.id !== memberId)
          .map((each): Member =>
            each.kind === "set" && each.memberIds.includes(memberId)
              ? { ...each, memberIds: each.memberIds.filter((id) => id !== memberId) }
              : each.kind === "identity" && each.leafIds.includes(memberId)
                ? { ...each, leafIds: each.leafIds.filter((id) => id !== memberId) }
                : each,
          ),
        wires: graph.wires.filter((wire) => wire.who !== memberId),
      });
    }
    case "place.set_ingress": {
      const { placeId, ingress } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => {
          const place = card.capabilities.place;
          if (card.id !== placeId || place === undefined) return card;
          const config: JsonObject = { ...place.config, ingress };
          return {
            ...card,
            capabilities: { ...card.capabilities, place: { ...place, version: place.version + 1, config } },
          };
        }),
      });
    }
    case "place.set_mesh":
    case "place.set_local_network":
    case "place.set_build_cache": {
      const { placeId, ...setting } = call.input;
      return withGraph({
        cards: graph.cards.map((card) => {
          const place = card.capabilities.place;
          if (card.id !== placeId || place === undefined) return card;
          const config = withPlaceSetting(place.config, setting);
          return {
            ...card,
            capabilities: { ...card.capabilities, place: { ...place, version: place.version + 1, config } },
          };
        }),
      });
    }
    // Ask answers and Undo: the reload shows them. An Ask read and a join code change nothing.
    case "ask.answer":
    case "ask.cancel":
    case "organize.createRoomAndMove":
    case "client.propose":
    case "client.status":
    case "client.disconnect":
    case "client.preview":
    case "client.review":
    case "client.grant":
    case "client.revoke":
    case "routes.configure": // Only the gateway can confirm route availability.

    case "card.look":
    case "card.look_end":
    case "command.status":
    case "ask.read":
    case "change.undo":
    case "card.stage_icon":
    case "machine.join":
      return snapshot;
  }
}

const K105_TEXT: Record<Extract<K105Result, { ok: false }>["reason"], string> = {
  "no-top-room": "This map has no Room kitshn (K-105).",
  "no-permanent-owner":
    "This change leaves no person with permanent control of the Room kitshn (K-105). Timed, ops-scoped and asks Wires do not count.",
};

/** The K-105 reason that the Worker would give for `call`, or null. An already broken graph never blocks. */
export function k105Refusal(snapshot: RoomsSnapshot, call: Call, now: number): string | null {
  const before = checkK105(buildGraph(snapshot.graph), now);
  if (!before.ok) return null;
  const after = checkK105(buildGraph(applyCall(snapshot, call, "k105-probe").graph), now);
  return after.ok ? null : K105_TEXT[after.reason];
}

/** `call` as the rule reads it. Only a graph-gated op has kernel requirements (`kernelRequirements`). */
export const kernelCall = (call: Call) => ({ op: call.name, input: call.input }) as KernelCall;

/** The `wire.set` input of `fields` on `target`. `wireId: null` makes a new Wire. */
export function wireSetInput(
  target: Target,
  wireId: WireId | null,
  fields: Omit<Wire, "id" | "targetKind" | "targetId">,
): OpInput<"wire.set"> {
  const sent = { ...fields, asks: fields.asks };
  return target.targetKind === "room"
    ? { ...sent, wireId, targetKind: "room", targetId: target.targetId }
    : { ...sent, wireId, targetKind: "card", targetId: target.targetId };
}

/**
 * Why the Worker would refuse `call` before it runs: a graph that it breaks (such as a Member set cycle) or K-105.
 * null when the local checks pass; the Worker still has the last word.
 */
export function localRefusal(snapshot: RoomsSnapshot, call: Call, now: number): string | null {
  try {
    const signedIn =
      call.name === "wire.set" ? signedInWireProblem(buildGraph(snapshot.graph), call.input) : null;
    return signedIn ?? k105Refusal(snapshot, call, now);
  } catch (error) {
    if (error instanceof GraphError)
      return `This change breaks the map: ${error.issues.map((each) => each.issue).join(", ")}.`;
    throw error;
  }
}

/** A new permanent, full-level Wire for `who` on `target`. */
export const newWireCall = (target: Target, who: MemberId, level: Level): Call => ({
  name: "wire.set",
  input: wireSetInput(target, null, { who, level, ops: null, needsPasskey: false, asks: null, endsAt: null }),
});

/**
 * The direct Wires of `everyone` on `target` that make it public: full level, no ops, no Ask and no passkey. A scoped
 * Wire of `everyone` is an ordinary Wire, and those of a Room above stay with their Room.
 */
export const everyoneWires = (graph: Graph, target: Target): readonly Wire[] =>
  (graph.wiresOn.get(targetKey(target)) ?? []).filter(
    (wire) =>
      wire.who === EVERYONE_MEMBER_ID && wire.ops === null && wire.asks === null && !wire.needsPasskey,
  );

/**
 * "Make public": a full-level `view` Wire of `everyone`, unless one of `everyoneWires` holds `target` already.
 * "Turn public off": the delete of each of `everyoneWires`. Both are ordinary Wire edits.
 */
export const publicCalls = (graph: Graph, target: Target, on: boolean): Call[] => {
  const wires = everyoneWires(graph, target);
  if (on) return wires.length > 0 ? [] : [newWireCall(target, EVERYONE_MEMBER_ID, "view")];
  return wires.map((wire) => ({ name: "wire.delete", input: { wireId: wire.id } }));
};
