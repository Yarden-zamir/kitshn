// The Rooms and Folders that a card can move to (`card.move`), as one button each. The current one is pressed.
import type { Card, Graph, Room, RoomId } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";

/** `Home lab / Media` for a Folder, the name for a top-level Room. */
export const roomLabel = (graph: Graph, room: Room) =>
  room.parentRoomId === null
    ? room.name
    : `${graph.rooms.get(room.parentRoomId)?.name ?? "?"} / ${room.name}`;

export interface MoveToProps {
  readonly graph: Graph;
  readonly card: Card;
  readonly onMove: (toRoomId: RoomId) => void;
}

export function MoveTo({ graph, card, onMove }: MoveToProps) {
  return (
    <div className="move-to" role="group" aria-label="Move to">
      {[...graph.rooms.values()].map((room) => (
        <Button
          key={room.id}
          size="sm"
          pressed={room.id === card.roomId}
          onClick={() => {
            if (room.id !== card.roomId) onMove(room.id);
          }}
        >
          {roomLabel(graph, room)}
        </Button>
      ))}
    </div>
  );
}
