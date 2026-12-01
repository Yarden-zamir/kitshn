import type { Card, Level, Room } from "@kitshn/core/client";
import type { PointerEvent } from "react";
import { cx } from "../primitives/cx.ts";
import { Dot } from "../primitives/Dot.tsx";
import { CELL_H, CELL_W, cellOrigin, spanPx, type GridRect } from "./grid.ts";
import { cardFace } from "./model.ts";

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
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  readonly onOpen: () => void;
}

export function RoomCard(props: RoomCardProps) {
  const { card, rect } = props;
  const face = cardFace(card);
  const size = `s${rect.w}x${rect.h}`;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${face.title}, ${card.kind}, ${face.status}${props.lit ? "" : ", private"}`}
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
      style={place(rect, props.pushedTo)}
      onPointerDown={props.onPointerDown}
      onDoubleClick={props.onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onOpen();
      }}
    >
      <span className="tile-icon" aria-hidden="true">
        {face.icon}
      </span>
      <span className="tile-name clip">{face.title}</span>
      {rect.w === 2 && face.address !== null && <span className="tile-host mono clip">{face.address}</span>}
      <span className="tile-badges">
        {props.reach && <span className="tier-mark">{LEVEL_MARK[props.reach]}</span>}
        {card.public && <span className="tier-mark public">PUBLIC</span>}
        {wirePill(props.directWires)}
        <Dot state={face.status} label={`${face.title} is ${face.status}`} />
      </span>
      <span className="knob" aria-hidden="true" onPointerDown={props.onResizeStart} />
    </div>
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
