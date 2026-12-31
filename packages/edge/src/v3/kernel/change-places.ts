// Who reads a change (`history/who`): each change keeps the places that it touched, as they were then.
import {
  asTarget,
  callerLeaves,
  type CardId,
  cardTarget,
  covers,
  type Graph,
  grantsOn,
  inheritanceChain,
  KITSHN_ROOM_ID,
  type MemberId,
  type RoomId,
  roomTarget,
  type RouteOpName,
  type Target,
  targetKey,
} from "@kitshn/core";
import { actingView } from "./acting.ts";
import type { RowPatch } from "./changes.ts";

/** One thing and the Rooms above it, such as `["card:trip", "room:folder", "room:work"]`. */
type Place = readonly string[];

const isThere = (graph: Graph, on: Target) =>
  on.targetKind === "card" ? graph.cards.has(on.targetId) : graph.rooms.has(on.targetId);

/** Without the top Room: whoever controls that one reads every change. */
const placeOf = (graph: Graph, on: Target): Place =>
  inheritanceChain(graph, on)
    .map(targetKey)
    .filter((key, n) => n === 0 || key !== targetKey(roomTarget(KITSHN_ROOM_ID)));

/**
 * Every place that a change touched, before it and after it. A card or Folder that comes, goes or moves touches the Rooms
 * too, because the change names them. null: it touches no place, or a Member who stays, so it is for owners alone.
 */
export function placesOf(patch: readonly RowPatch[], before: Graph, after: Graph): readonly Place[] | null {
  const places = new Map<string, Place>();
  const touch = (graph: Graph, on: Target | null | undefined) => {
    if (!on || !isThere(graph, on)) return;
    const place = placeOf(graph, on);
    places.set(place.join(" "), place);
  };
  for (const entry of patch) {
    const [was, is] = [before, after].map((graph): Target | null | undefined => {
      switch (entry.table) {
        case "cards":
          return graph.cards.has(entry.id) ? roomTarget(graph.cards.get(entry.id)!.roomId) : undefined;
        case "rooms": {
          const room = graph.rooms.get(entry.id);
          return room && (room.parentRoomId === null ? null : roomTarget(room.parentRoomId));
        }
        default:
          return undefined;
      }
    });
    const moved = was === undefined || is === undefined || was?.targetId !== is?.targetId;
    for (const [graph, room] of [
      [before, was],
      [after, is],
    ] as const)
      switch (entry.table) {
        case "cards":
          touch(graph, cardTarget(entry.id as CardId));
          if (moved) touch(graph, room);
          break;
        case "rooms":
          touch(graph, roomTarget(entry.id as RoomId));
          if (moved) touch(graph, room);
          break;
        case "card_capabilities":
          touch(graph, cardTarget(entry.cardId as CardId));
          break;
        case "wires": {
          const wire = graph.wires.get(entry.id);
          if (wire) touch(graph, asTarget(wire));
          break;
        }
        // A guest comes and goes with their share, and that one has a place.
        case "members":
          if (before.members.has(entry.id) && after.members.has(entry.id)) return null;
          break;
      }
  }
  // Whoever controls a Room controls what is in it, so the Room alone is enough.
  const kept = [...places.values()].filter(
    (place) => !place.some((_, n) => n > 0 && places.has(place.slice(n).join(" "))),
  );
  return kept.length > 0 ? kept : null;
}

/** For a line that changes no row and is about one thing alone, such as a look inside a card. */
export const placesOn = (graph: Graph, on: Target): readonly Place[] | null =>
  isThere(graph, on) ? [placeOf(graph, on)] : null;

/** What `placesOf` found, from the row of the change. */
export const decodePlaces = (text: string | null) =>
  text === null ? null : (JSON.parse(text) as readonly Place[]);

/** Whether somebody controls a place: with a share of their own on the thing or on a Room above it. */
export type Controls = (place: Place, change?: number) => boolean;

/**
 * The control that a Member holds now, as an owner needs it to read every change: at the full level, without an approval.
 * `endedBefore`: up to which change the ID of a card meant another card, which is gone.
 */
export function controlOf(
  graph: Graph,
  viewer: MemberId,
  now: number,
  endedBefore: (cardId: string) => number,
): Controls {
  const op = "change.read" satisfies RouteOpName;
  const sharedWith = (member: MemberId): ReadonlySet<string> => {
    const leaves = callerLeaves(graph, member);
    const keys = new Set<string>();
    for (const [key, [wire]] of graph.wiresOn) {
      if (!wire || !isThere(graph, wire)) continue;
      const on = asTarget(wire);
      const mine = grantsOn(graph, on, now).some(
        (grant) =>
          // A share of a Room above counts there: the card can have been elsewhere at that time.
          targetKey(grant.source.on) === key &&
          leaves.has(grant.leafId) &&
          grant.asks === null &&
          covers(grant, { ...on, level: "control", op }, true),
      );
      if (mine) keys.add(key);
    }
    return keys;
  };
  const through = actingView();
  // For the person of a call through a view, the view has to hold it too, as for an owner (`holdsTopRoom`).
  const all = [viewer, ...(through?.memberId === viewer ? [through.view] : [])].map(sharedWith);
  const ends = new Map<string, number>();
  const endOf = (cardId: string) => {
    if (!ends.has(cardId)) ends.set(cardId, endedBefore(cardId));
    return ends.get(cardId)!;
  };
  return (place, change) =>
    all.every((shared) =>
      place.some(
        (key) =>
          shared.has(key) &&
          (change === undefined || !key.startsWith("card:") || change > endOf(key.slice("card:".length))),
      ),
    );
}

/** Whether somebody controls each place that a change touched, before it and after it. The one rule for what others did. */
export const controlsAll = (places: readonly Place[] | null, controls: Controls, change: number): boolean =>
  places !== null && places.length > 0 && places.every((place) => controls(place, change));

/** The same for what is there now of these cards and Rooms, before somebody is offered to change it back. */
export const controlsNow = (
  graph: Graph,
  { cards, rooms }: { readonly cards: readonly string[]; readonly rooms: readonly string[] },
  controls: Controls,
): boolean =>
  [...cards.map((id) => cardTarget(id as CardId)), ...rooms.map((id) => roomTarget(id as RoomId))].every(
    (on) => !isThere(graph, on) || controls(placeOf(graph, on)),
  );
