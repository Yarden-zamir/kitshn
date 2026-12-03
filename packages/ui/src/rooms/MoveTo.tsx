// The Rooms and Folders that cards can move to (`card.move`), as one button each. The current one is pressed.
import type { Graph, Room, RoomId } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";

/** `Home lab / Media` for a Folder, the name for a top-level Room. */
export const roomLabel = (graph: Graph, room: Room) =>
  room.parentRoomId === null
    ? room.name
    : `${graph.rooms.get(room.parentRoomId)?.name ?? "?"} / ${room.name}`;

export interface MoveToProps {
  readonly graph: Graph;
  /** The Room that holds every card to move, or null when they sit in several. */
  readonly current: RoomId | null;
  readonly onMove: (toRoomId: RoomId) => void;
}

export function MoveTo({ graph, current, onMove }: MoveToProps) {
  return (
    <div className="move-to" role="group" aria-label="Move to">
      {[...graph.rooms.values()].map((room) => (
        <Button
          key={room.id}
          size="sm"
          pressed={room.id === current}
          onClick={() => {
            if (room.id !== current) onMove(room.id);
          }}
        >
          {roomLabel(graph, room)}
        </Button>
      ))}
    </div>
  );
}
