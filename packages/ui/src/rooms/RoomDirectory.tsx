import type { Room, RoomId } from "@kitshn/core/client";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { RoomSwatch } from "./EntityText.tsx";
import { roomBranches, roomPath } from "../primitives/room-path.tsx";
import "./room-directory.css";

/** The caller supplies the action so a disclosure never picks, moves or previews a Room. */
export function RoomDirectory({
  rooms,
  selected,
  children,
  searching,
}: {
  readonly rooms: readonly Room[];
  readonly selected?: RoomId | null;
  readonly searching?: boolean;
  readonly children: (room: Room) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(() => {
    const parent = rooms.find((room) => room.id === selected)?.parentRoomId;
    return new Set(parent ? [parent] : []);
  });
  return (
    <ul
      className="room-directory"
      onKeyDown={(event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : index + (event.key === "ArrowDown" ? 1 : -1);
        event.preventDefault();
        event.stopPropagation();
        buttons[next]?.focus();
      }}
    >
      {roomBranches(rooms).map(({ room, folders }) => {
        const open = searching || expanded.has(room.id);
        return (
          <li key={room.id}>
            <div className="room-directory-row">
              {folders.length > 0 && !searching && (
                <Button
                  size="sm"
                  className="room-branch"
                  aria-label={`Folders in ${room.name}`}
                  aria-expanded={open}
                  onClick={() => {
                    const next = new Set(expanded);
                    if (open) next.delete(room.id);
                    else next.add(room.id);
                    setExpanded(next);
                  }}
                >
                  {open ? "▾" : "▸"}
                </Button>
              )}
              {children(room)}
            </div>
            {open && folders.length > 0 && (
              <ul aria-label={room.name}>
                {folders.map((folder) => (
                  <li key={folder.id}>{children(folder)}</li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function RoomSelect({
  rooms,
  value,
  onChange,
  disabled,
}: {
  readonly rooms: readonly Room[];
  readonly value: RoomId | null;
  readonly onChange: (id: RoomId) => void;
  readonly disabled?: boolean;
}) {
  const [expanded, setOpen] = useState(false);
  const open = expanded && !disabled && rooms.length > 0;
  if (expanded && !open) setOpen(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open) trigger.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const selected = value === null ? undefined : byId.get(value);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <div
      className="room-select"
      role="group"
      aria-label="Room"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          close();
        }
      }}
    >
      <Button
        ref={trigger}
        size="sm"
        aria-label={open ? "Close Room picker" : undefined}
        aria-expanded={open}
        disabled={disabled || !rooms.length}
        onClick={() => setOpen(!open)}
      >
        {selected && <RoomSwatch room={selected} />}
        <span>{selected ? roomPath(byId, selected) : "Choose Room"}</span>
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </Button>
      {open && (
        <RoomDirectory rooms={rooms} selected={value}>
          {(room) => (
            <Button
              size="sm"
              pressed={value === room.id}
              onClick={() => {
                onChange(room.id);
                close();
              }}
            >
              <RoomSwatch room={room} />
              <span>{room.name}</span>
            </Button>
          )}
        </RoomDirectory>
      )}
    </div>
  );
}
