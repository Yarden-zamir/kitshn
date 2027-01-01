// Pending moves on the map: the origin card or Folder gets a `⏳ → Room` sticker in its own marks (RoomCard.tsx), the
// destination Room gets a dashed ghost card, and a dashed connector joins them. A click on any of the three opens the request in the Inbox.
import { WaitTag } from "../primitives/MoveSticker.tsx";
import {
  roomTarget,
  targetKey,
  cardTarget,
  type Graph,
  type RoomId,
  type ViewMove,
} from "@kitshn/core/client";
import { type CSSProperties } from "react";
import { cx } from "../primitives/cx.ts";
import { CELL_H, CELL_W, HEAD, PAD, cellOrigin, spanPx, type Box } from "./grid.ts";
import { extraGhostRows, type GhostNeed, type RoomBox } from "./model.ts";
import type { FlightSlot } from "./pending-actions.ts";
import { ghostSlot, subjectName, type Arrival, type FlightMove, type MovePath } from "./pending-moves.ts";

/** One pending move on the world plane: where it starts, where its ghost sits, and the connector between them. */
export interface MovePlace<M extends MovePath = ViewMove> {
  readonly move: M;
  readonly origin: Box;
  readonly ghost: Box;
  readonly path: string;
}

const center = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** A curve from the nearest side of `from` to the nearest side of `to`, along the axis where they are farther apart. */
export function connectorPath(from: Box, to: Box): string {
  const a = center(from);
  const b = center(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const sign = Math.sign(dx) || 1;
    const sx = a.x + (sign * from.width) / 2;
    const ex = b.x - (sign * to.width) / 2;
    const bend = Math.max(40, Math.abs(ex - sx) / 2) * sign;
    return `M ${sx} ${a.y} C ${sx + bend} ${a.y}, ${ex - bend} ${b.y}, ${ex} ${b.y}`;
  }
  const sign = Math.sign(dy) || 1;
  const sy = a.y + (sign * from.height) / 2;
  const ey = b.y - (sign * to.height) / 2;
  const bend = Math.max(40, Math.abs(ey - sy) / 2) * sign;
  return `M ${a.x} ${sy} C ${a.x} ${sy + bend}, ${b.x} ${ey - bend}, ${b.x} ${ey}`;
}

/** The world box of a grid item of a top-level Room. */
export const itemBox = (box: RoomBox, rect: { col: number; row: number; w: number; h: number }): Box => {
  const { x, y } = cellOrigin(rect);
  return {
    x: box.x + PAD + x,
    y: box.y + HEAD + PAD + y,
    width: spanPx(rect.w, CELL_W),
    height: spanPx(rect.h, CELL_H),
  };
};

const overlapsRect = (
  a: { readonly col: number; readonly row: number; readonly w: number; readonly h: number },
  b: { readonly col: number; readonly row: number; readonly w: number; readonly h: number },
) => a.col < b.col + b.w && b.col < a.col + a.w && a.row < b.row + b.h && b.row < a.row + a.h;

type Rect = { readonly col: number; readonly row: number; readonly w: number; readonly h: number };

/**
 * Where each pending move draws, and the extra rows that each top-level Room takes for its incoming ghosts. A card in
 * a Folder starts at the Folder tile; a move into a Folder lands its ghost in the Folder's Room. A card dropped on a
 * free slot waits in that slot, so the Room grows only when the slot reaches below its grid; an occupied slot or
 * unslotted ghost waits below both the grid and any slotted ghost so no two tiles overlap. `arrivals` (new cards and
 * Folders) share the same slots, so a ghost never covers another.
 */
export function placeMoves<M extends MovePath>(
  graph: Graph,
  boxes: readonly RoomBox[],
  moves: readonly M[],
  arrivals: readonly Arrival[] = [],
): {
  readonly places: MovePlace<M>[];
  readonly arrivals: ReadonlyMap<string, Box>;
  readonly extraRows: ReadonlyMap<RoomId, number>;
} {
  const topOf = (roomId: RoomId) => graph.rooms.get(roomId)?.parentRoomId ?? roomId;
  const boxOf = (roomId: RoomId) => boxes.find((each) => each.room.id === topOf(roomId));
  const incoming = new Map<RoomId, GhostNeed>();
  const usedSlots = new Map<RoomId, Rect[]>();
  /** Claims the dropped slot of a ghost in `toBox` when it is free, else counts it below the grid. */
  const claim = (toBox: RoomBox, rawSlot: FlightSlot | null): Rect | null => {
    const claimed = usedSlots.get(toBox.room.id) ?? [];
    const slot =
      rawSlot !== null &&
      !toBox.items.some((each) => overlapsRect(each.rect, rawSlot)) &&
      !claimed.some((each) => overlapsRect(each, rawSlot))
        ? rawSlot
        : null;
    const need = incoming.get(toBox.room.id) ?? { count: 0, bottom: 0 };
    if (slot === null) {
      incoming.set(toBox.room.id, { ...need, count: need.count + 1 });
    } else {
      claimed.push(slot);
      usedSlots.set(toBox.room.id, claimed);
      incoming.set(toBox.room.id, { ...need, bottom: Math.max(need.bottom, slot.row + slot.h) });
    }
    return slot;
  };
  const resolved: {
    readonly move: M;
    readonly toBox: RoomBox;
    readonly origin: Box;
    readonly slot: Rect | null;
  }[] = [];
  for (const move of moves) {
    const { subject } = move;
    const fromBox = boxOf(move.from.id);
    const toBox = boxOf(move.to.id);
    if (!fromBox || !toBox) continue;
    // The tile that stands for the subject: the card, its Folder, or the Folder that moves.
    const key =
      subject.kind === "folder"
        ? targetKey(roomTarget(subject.room.id))
        : move.from.parentRoomId === null
          ? targetKey(cardTarget(subject.card.id))
          : targetKey(roomTarget(move.from.id));
    const item = fromBox.items.find((each) => each.rect.id === key);
    if (!item) continue;
    resolved.push({ move, toBox, origin: itemBox(fromBox, item.rect), slot: claim(toBox, ghostSlot(move)) });
  }
  const landing = arrivals.flatMap((arrival) => {
    const toBox = boxOf(arrival.to.id);
    return toBox ? [{ arrival, toBox, slot: claim(toBox, ghostSlot(arrival)) }] : [];
  });
  const unslottedIndex = new Map<RoomId, number>();
  const ghostAt = (toBox: RoomBox, slot: Rect | null): Box => {
    if (slot !== null) return itemBox(toBox, slot);
    const cols = Math.max(1, toBox.cols);
    const index = unslottedIndex.get(toBox.room.id) ?? 0;
    unslottedIndex.set(toBox.room.id, index + 1);
    const startRow = Math.max(toBox.rows, incoming.get(toBox.room.id)?.bottom ?? 0);
    return itemBox(toBox, { col: index % cols, row: startRow + Math.floor(index / cols), w: 1, h: 1 });
  };
  const places: MovePlace<M>[] = resolved.map(({ move, toBox, origin, slot }) => {
    const ghost = ghostAt(toBox, slot);
    return { move, origin, ghost, path: connectorPath(origin, ghost) };
  });
  const arrived = new Map(landing.map(({ arrival, toBox, slot }) => [arrival.key, ghostAt(toBox, slot)]));
  const extraRows = new Map<RoomId, number>();
  for (const [roomId, need] of incoming) {
    const box = boxes.find((each) => each.room.id === roomId);
    const rows = extraGhostRows(need, box?.rows ?? 0, box?.cols ?? 1);
    if (rows > 0) extraRows.set(roomId, rows);
  }
  return { places, arrivals: arrived, extraRows };
}

const at = (box: Box): CSSProperties => ({ left: box.x, top: box.y, width: box.width, height: box.height });

/** `claude-laptop asks you` or `Waits for dana`. */
const whoLine = (move: ViewMove) =>
  move.mine ? `Waits for ${move.ask.approver}` : `${move.ask.caller.name} asks ${move.ask.approver}`;

/** The arrowheads: one per direction, because a marker cannot take the color of the line that uses it everywhere. */
const ARROWS = { answer: "pending-arrow", mine: "pending-arrow-mine" } as const;

/** The connectors and ghosts of the pending moves, in world coordinates. */
export function PendingMoveLayer({
  places,
  onOpen,
}: {
  readonly places: readonly MovePlace[];
  readonly onOpen: (askId: ViewMove["ask"]["id"]) => void;
}) {
  if (places.length === 0) return null;
  return (
    <>
      <svg className="pending-links" aria-hidden="true">
        <defs>
          {Object.entries(ARROWS).map(([kind, id]) => (
            <marker
              key={id}
              id={id}
              viewBox="-1 -1 12 12"
              refX="7"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" className={cx("pending-arrow", kind === "mine" && "mine")} />
            </marker>
          ))}
        </defs>
        {places.map(({ move, path }) => (
          <g key={move.ask.id} className={cx("pending-link", move.mine && "mine")}>
            {/* A wide clear stroke under the dashes, so the thin line is easy to hit. */}
            <path
              d={path}
              className="pending-hit"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                // If another tile's pending sticker sits directly under this crossing connector, open that sticker's move.
                const under = document
                  .elementsFromPoint?.(event.clientX, event.clientY)
                  .find((el) => el.closest?.("[data-pending-ask]"));
                const underId = under?.closest<HTMLElement>("[data-pending-ask]")?.dataset.pendingAsk;
                onOpen((underId ?? move.ask.id) as ViewMove["ask"]["id"]);
              }}
            />
            {/* A solid dark casing under the colored dashes: the line reads on the dots, on Rooms and in both themes. */}
            <path d={path} className="pending-case" />
            <path
              d={path}
              className="pending-line"
              markerEnd={`url(#${move.mine ? ARROWS.mine : ARROWS.answer})`}
            />
          </g>
        ))}
      </svg>
      {places.map(({ move, ghost }) => {
        const name = subjectName(move.subject);
        return (
          <button
            key={move.ask.id}
            type="button"
            className={cx("pending-ghost", move.mine && "mine")}
            style={at(ghost)}
            aria-label={`${name} waits to move into ${move.to.name}: ${whoLine(move)}`}
            onClick={() => onOpen(move.ask.id)}
          >
            <span className="pending-ghost-title clip">{name}</span>
            {move.to.parentRoomId !== null && (
              <span className="pending-ghost-into clip">into {move.to.name}</span>
            )}
            <span className="tag pending-tag clip">
              <WaitTag mine={move.mine} />
            </span>
            <span className="pending-ghost-who clip">{whoLine(move)}</span>
          </button>
        );
      })}
    </>
  );
}

/**
 * The card moves of this tab that wait for the Worker, drawn as pending moves of the viewer: the connector and a ghost
 * that says what it waits for. Neither takes a click: the move ends by itself, landed or refused.
 */
export function FlightMoveLayer({ places }: { readonly places: readonly MovePlace<FlightMove>[] }) {
  if (places.length === 0) return null;
  return (
    <>
      <svg className="pending-links" aria-hidden="true">
        <defs>
          <marker
            id="flight-arrow"
            viewBox="-1 -1 12 12"
            refX="7"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" className="pending-arrow mine" />
          </marker>
        </defs>
        {places.map(({ move, path }) => (
          <g key={move.flight.key} className="pending-link mine flight">
            <path d={path} className="pending-case" />
            <path d={path} className="pending-line" markerEnd="url(#flight-arrow)" />
          </g>
        ))}
      </svg>
      {places.map(({ move, ghost }) => {
        const name = subjectName(move.subject);
        const waits = move.flight.passkey ? "waits for your passkey" : "is moving";
        return (
          <div
            key={move.flight.key}
            role="status"
            className="pending-ghost mine flight"
            style={at(ghost)}
            aria-label={`${name} ${waits} into ${move.to.name}`}
          >
            <span className="pending-ghost-title clip">{name}</span>
            {move.to.parentRoomId !== null && (
              <span className="pending-ghost-into clip">into {move.to.name}</span>
            )}
            <span className="tag pending-tag clip">{move.flight.passkey ? "🔑 Passkey…" : "⏳ Moving…"}</span>
          </div>
        );
      })}
    </>
  );
}
