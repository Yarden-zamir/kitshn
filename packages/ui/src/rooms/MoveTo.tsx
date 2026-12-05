// The Rooms and Folders that cards can move to (`card.move`), as one button each. The current one is pressed. Under
// each other Room: its gate for the viewer and what the move does to access (impact.ts).
import type { Card, Graph, MemberId, PauseMode, Room, RoomId } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { GateTag } from "./ActionGate.tsx";
import { AccessRow } from "./Impact.tsx";
import { changesAccess, moveDiff, moveGate } from "./impact.ts";
import { mapRooms } from "./model.ts";

/** `Home lab / Media` for a Folder, the name for a top-level Room. */
export const roomLabel = (graph: Graph, room: Room) =>
  room.parentRoomId === null
    ? room.name
    : `${graph.rooms.get(room.parentRoomId)?.name ?? "?"} / ${room.name}`;

export interface MoveToProps {
  readonly graph: Graph;
  /** The cards to move. */
  readonly cards: readonly Card[];
  /** The leaf Member of the viewer, for the gate of each move. */
  readonly viewer: MemberId;
  readonly now: number;
  /** Whether `graph` is the full admin graph (`snapshot.admin`). */
  readonly admin?: boolean;
  readonly pauseMode?: PauseMode;
  readonly onMove: (toRoomId: RoomId) => void;
}

export function MoveTo({ graph, cards, viewer, now, admin = true, pauseMode = "off", onMove }: MoveToProps) {
  const options = { complete: admin, pauseMode };
  return (
    <div className="move-to" role="group" aria-label="Move to">
      {mapRooms(graph).map((room) => {
        const current = cards.every((card) => card.roomId === room.id);
        const gate = current ? null : moveGate(graph, viewer, cards, room.id, now, options);
        const diff = current ? null : moveDiff(graph, cards, room.id, now);
        return (
          <div key={room.id} className="move-to-row">
            <span className="move-to-pick">
              <Button
                size="sm"
                pressed={current}
                disabled={gate?.kind === "deny"}
                onClick={() => {
                  if (!current) onMove(room.id);
                }}
              >
                {roomLabel(graph, room)}
              </Button>
              {gate && <GateTag gate={gate} compact />}
            </span>
            {diff && changesAccess(diff) && <AccessRow graph={graph} diff={diff} now={now} />}
          </div>
        );
      })}
    </div>
  );
}
