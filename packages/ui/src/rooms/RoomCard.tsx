import type { Card, Level, Room } from "@kitshn/core/client";
import type { PointerEvent } from "react";
import { cx } from "../primitives/cx.ts";
import { Dot } from "../primitives/Dot.tsx";
import type { MenuAnchor } from "../primitives/Menu.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { activityLabel, activityTone, type Activity } from "./activity.ts";
import { CELL_H, CELL_W, cellOrigin, spanPx, type GridRect } from "./grid.ts";
import { cardFace } from "./face.ts";

export const LEVEL_MARK: Record<Level, string> = { control: "CTRL", use: "USE", view: "VIEW" };

interface TileProps {
  readonly rect: GridRect;
  /** The slot to show instead of `rect` while a drag pushes this tile aside. */
  readonly pushedTo: { readonly col: number; readonly row: number } | undefined;
  readonly dim: boolean;
  /** The level of the highlighted Member here, or null when the highlight has no level. */
  readonly reach: Level | null | undefined;
  readonly target: boolean;
  readonly directWires: number;
}

const place = (rect: GridRect, pushedTo: TileProps["pushedTo"]) => {
  const { x, y } = cellOrigin(pushedTo ?? rect);
  return { left: x, top: y, width: spanPx(rect.w, CELL_W), height: spanPx(rect.h, CELL_H) };
};

const wirePill = (count: number) =>
  count > 0 && (
    <span className="wire-pill" aria-label={`${count} direct ${count === 1 ? "Wire" : "Wires"}`}>
      ⚡{count}
    </span>
  );

export interface RoomCardProps extends TileProps {
  readonly card: Card;
  /** Bloom: false renders the card muted and grayscale (no Wire, not public). */
  readonly lit: boolean;
  readonly selected: boolean;
  readonly lifted: boolean;
  readonly landed: boolean;
  /** The job or upload that runs on this card now. */
  readonly activity: Activity | undefined;
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  readonly onOpen: () => void;
  /** Opens the card menu at a viewport point: right-click, the context menu key, or `⋯`. */
  readonly onMenu: (anchor: MenuAnchor) => void;
}

export function RoomCard(props: RoomCardProps) {
  const { card, rect } = props;
  const face = cardFace(card);
  const size = `s${rect.w}x${rect.h}`;
  const { activity } = props;
  const style = place(rect, props.pushedTo);
  const below = (element: Element) => {
    const box = element.getBoundingClientRect();
    return { x: box.left, y: box.bottom + 4 };
  };
  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-label={[
          face.title,
          card.kind,
          face.status,
          ...(props.lit ? [] : ["private"]),
          ...(activity ? [activityLabel(activity)] : []),
        ].join(", ")}
        aria-pressed={props.selected}
        data-card={card.id}
        className={cx(
          "tile",
          size,
          props.lit ? "lit" : "muted",
          props.selected && "selected",
          props.dim && "dim",
          props.pushedTo && "pushed",
          props.target && "folder-target",
          props.lifted && "lifted",
          props.landed && "landed",
        )}
        style={style}
        onPointerDown={props.onPointerDown}
        onDoubleClick={props.onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onMenu({ x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") props.onOpen();
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            props.onMenu(below(event.currentTarget));
          }
        }}
      >
        <span className="tile-icon" aria-hidden="true">
          {face.icon}
        </span>
        <span className="tile-name clip">{face.title}</span>
        {activity ? (
          <span className="tile-job">
            <Tag tone={activityTone(activity)}>{activityLabel(activity)}</Tag>
            {rect.w > 1 && activity.text !== null && <span className="mono clip">{activity.text}</span>}
          </span>
        ) : (
          rect.w === 2 && face.address !== null && <span className="tile-host mono clip">{face.address}</span>
        )}
        <span className="tile-badges">
          {props.reach && <span className="tier-mark">{LEVEL_MARK[props.reach]}</span>}
          {card.public && <span className="tier-mark public">PUBLIC</span>}
          {wirePill(props.directWires)}
          <Dot state={face.status} label={`${face.title} is ${face.status}`} />
        </span>
        <span className="knob" aria-hidden="true" onPointerDown={props.onResizeStart} />
      </div>
      {/* A sibling, not a child: a button inside the tile button would be a nested control. */}
      <button
        type="button"
        className={cx("tile-more", props.selected && "shown")}
        style={{ left: style.left + 4, top: style.top + 4 }}
        aria-label={`Actions for ${face.title}`}
        aria-haspopup="menu"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => props.onMenu(below(event.currentTarget))}
      >
        ⋯
      </button>
    </>
  );
}

export interface FolderTileProps extends TileProps {
  readonly room: Room;
  readonly cards: readonly Card[];
  readonly open: boolean;
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onOpen: () => void;
}

/** A Folder (a child Room) in its parent's grid: a preview of its cards and its direct-Wire pill. */
export function FolderTile(props: FolderTileProps) {
  const { room, cards, rect } = props;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Folder ${room.name}, ${cards.length} cards`}
      aria-expanded={props.open}
      data-folder={room.id}
      className={cx(
        "tile folder",
        `s${rect.w}x${rect.h}`,
        props.open && "selected",
        props.dim && "dim",
        props.pushedTo && "pushed",
        props.target && "folder-target",
      )}
      style={place(rect, props.pushedTo)}
      onPointerDown={props.onPointerDown}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onOpen();
      }}
    >
      <span className="folder-mini" aria-hidden="true">
        {cards.slice(0, 4).map((card) => (
          <span key={card.id}>{cardFace(card).icon}</span>
        ))}
      </span>
      <span className="tile-name clip">{room.name}</span>
      <span className="tile-badges">
        {props.reach && <span className="tier-mark">{LEVEL_MARK[props.reach]}</span>}
        {wirePill(props.directWires)}
        <span className="count">{cards.length}</span>
      </span>
    </div>
  );
}
