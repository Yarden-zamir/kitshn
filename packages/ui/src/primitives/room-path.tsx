import type { Room, RoomId } from "@kitshn/core/client";
import type { MenuItem } from "./Menu.tsx";
import "./room-menu.css";

type Entry = Pick<Room, "id" | "name"> & { readonly parentRoomId?: RoomId | null };

/** Only resolve parents in the supplied view. A Folder shared on its own stays reachable. */
export function roomPath(rooms: ReadonlyMap<RoomId, Entry>, room: Entry) {
  const parent = room.parentRoomId && rooms.get(room.parentRoomId);
  return parent ? `${parent.name} / ${room.name}` : room.name;
}

export function selectedPath(rooms: readonly Entry[], id: RoomId) {
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const room = byId.get(id);
  return room && roomPath(byId, room);
}

/** The map has one level of Folders. Keep each caller's order within each level. */
export function roomBranches<T extends Entry>(rooms: readonly T[]) {
  const children = new Map(rooms.map((room) => [room.id, [] as T[]]));
  const roots = rooms.filter((room) => {
    const siblings = room.parentRoomId && children.get(room.parentRoomId);
    if (!siblings) return true;
    siblings.push(room);
    return false;
  });
  return roots.map((room) => ({ room, folders: children.get(room.id)! }));
}

/** History and first-deploy approval mix Rooms with other kinds of menu item. */
export function roomMenuItems<T extends Entry>(
  rooms: readonly T[],
  selected: RoomId | undefined,
  item: (room: T) => MenuItem,
): MenuItem[] {
  return roomBranches(rooms).map(({ room, folders }) => {
    if (!folders.length) return item(room);
    return {
      ...item(room),
      branch: {
        label: "Folders in " + room.name,
        expanded: folders.some((folder) => folder.id === selected),
        items: folders.map((folder) => {
          const choice = item(folder);
          return {
            ...choice,
            label: (
              <span className="room-menu-folder">
                <span aria-hidden="true">└</span>
                <span className="sr-only">{room.name} / </span>
                {choice.label}
              </span>
            ),
          };
        }),
      },
    };
  });
}
