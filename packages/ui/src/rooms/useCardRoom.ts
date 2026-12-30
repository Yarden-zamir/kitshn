// The Room of a new card, for each dialog that makes one: Private for owners. A partial map needs an explicit choice.
import type { Graph, RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { kernelCall } from "./apply.ts";
import { kernelGate } from "./impact.ts";
import { PRIVATE_ROOM_ID, mapRooms } from "./model.ts";
import type { RoomsSnapshot } from "./source.ts";

/** `wanted`: the Room whose menu opened the dialog. */
export function useCardRoom(
  graph: Graph,
  snapshot: RoomsSnapshot,
  now: number,
  wanted: RoomId | null = null,
) {
  const rooms = mapRooms(graph);
  // Default only to a Room with visible authority. Private cannot be chosen implicitly on a partial denial.
  const gateFor = (targetRoomId: RoomId, complete = true) =>
    kernelGate(
      graph,
      snapshot.viewer,
      kernelCall({
        name: "card.create",
        input: { name: "New card", roomId: targetRoomId, placeId: null, capabilities: {} },
      }),
      now,
      { complete, requireVisibleWire: true, pauseMode: snapshot.pauseMode },
    );
  const [selected, setRoomId] = useState<RoomId | null>(wanted);
  const [defaultRoom] = useState<RoomId>(() => {
    // Prefer Private whenever the viewer can create there (including behind a passkey or Ask) so an owner never
    // accidentally drops a new card into a shared Room.
    if (graph.rooms.has(PRIVATE_ROOM_ID) && gateFor(PRIVATE_ROOM_ID).kind !== "deny") return PRIVATE_ROOM_ID;
    const room =
      rooms.find((each) => gateFor(each.id).kind === "allow") ??
      rooms.find((each) => gateFor(each.id).kind !== "deny");
    return room?.id ?? PRIVATE_ROOM_ID;
  });
  const roomId = selected ?? (snapshot.admin ? defaultRoom : null);
  return { rooms, roomId, setRoomId, gate: roomId === null ? null : gateFor(roomId, snapshot.admin) };
}
