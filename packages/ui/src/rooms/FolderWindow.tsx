import type { Room } from "@kitshn/core/client";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { roomDrop } from "./drop.ts";
import { wirePill } from "./RoomCard.tsx";
import { PAD, gridHeight, gridWidth, type WindowPlace } from "./grid.ts";

/** The head bar of a Folder window, in world units. */
export const WIN_HEAD = 44;

export interface FolderWindowProps {
  readonly folder: Room;
  /** The `--rc` accent of the parent room, for the card icons. */
  readonly accent: CSSProperties;
  readonly parentName: string;
  readonly place: WindowPlace;
  /** Rows that the cards need; the window grows to show them all. */
  readonly rows: number;
  readonly cardCount: number;
  readonly directWires: number;
  readonly directPublic?: boolean;
  readonly hoistRecommended?: boolean;
  readonly over: boolean;
  /** A drop from outside the page lands here: the dashed frame of `.drop-target`. */
  readonly dropTarget?: boolean;
  readonly dim: boolean;
  /** Lifted while its head or knob drags; a one-shot settle on release. */
  readonly moving: boolean;
  readonly landed: boolean;
  readonly onHeadDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  readonly onAccess: () => void;
  readonly onTurnIntoRoom: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** A movable, resizable mini-canvas for one Folder. Its cards inherit the Wires of the parent Room. */
export function FolderWindow(props: FolderWindowProps) {
  const { folder, place } = props;
  const rows = Math.max(place.rows, props.rows);
  return (
    <section
      className={cx(
        "room window",
        props.over && "over",
        props.dropTarget === true && "drop-target",
        props.dim && "dim",
        props.moving && "moving",
        props.landed && !props.moving && "landed",
      )}
      style={{
        ...props.accent,
        left: place.x,
        top: place.y,
        width: PAD * 2 + gridWidth(place.cols),
        height: WIN_HEAD + PAD * 2 + gridHeight(rows),
      }}
      data-drop={roomDrop(folder.id)}
      aria-label={`Folder ${folder.name}`}
    >
      <header
        className="win-head"
        onPointerDown={(event) => {
          if (!(event.target as Element).closest("button")) props.onHeadDown(event);
        }}
      >
        <Icon name="folder" />
        <span className="win-title">
          <strong className="clip" data-rename-room={folder.id}>
            {folder.name}
          </strong>
          <span className="muted clip">
            in <span data-rename-room={folder.parentRoomId}>{props.parentName}</span>
          </span>
        </span>
        <span className="count">{props.cardCount}</span>
        {props.hoistRecommended === true && (
          <Tooltip content="Every card in this Folder shares a direct Wire. Open Access to hoist it to the Folder.">
            <button
              type="button"
              className="room-hoist-star"
              aria-label={`Open Access for ${folder.name}, hoist recommended`}
              onClick={props.onAccess}
            >
              *
            </button>
          </Tooltip>
        )}
        {wirePill(props.directWires, "Folder", { directPublic: props.directPublic })}
        <Button size="sm" onClick={props.onAccess}>
          Access
        </Button>
        <Button size="sm" variant="primary" onClick={props.onTurnIntoRoom}>
          Turn into room
        </Button>
        <Button size="sm" icon aria-label={`Close folder ${folder.name}`} onClick={props.onClose}>
          ✕
        </Button>
      </header>
      <div
        className="room-grid"
        data-grid={folder.id}
        style={{ top: WIN_HEAD + PAD, width: gridWidth(place.cols), height: gridHeight(rows) }}
      >
        {props.cardCount === 0 && <p className="room-empty">Drop cards here</p>}
        {props.children}
      </div>
      <span className="knob room-knob" aria-hidden="true" onPointerDown={props.onResizeStart} />
    </section>
  );
}
