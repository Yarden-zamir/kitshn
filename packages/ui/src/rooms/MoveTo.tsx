// The Move picker: one row per Room or Folder that cards can move to (`card.move`), with the gate glyph of the
// move. A hover or keyboard focus previews the move, a click runs it. On touch the first tap previews and the second
// tap moves. The preview is the gate line here and the matrix diff that the caller shows (MatrixDiff.tsx). A move that
// the preview gates with an Ask goes through the "Why?" step first.
import type { Card, Graph, MemberId, PauseMode, Room, RoomId } from "@kitshn/core/client";
import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { AskWhyDialog, GATE_GLYPH, GATE_LABEL } from "./ActionGate.tsx";
import { RoomChip, RoomSwatch, type EntityNav } from "./EntityText.tsx";
import { RequiresRow } from "./Impact.tsx";
import { cardFace } from "./face.ts";
import { moveDiff, moveGate, tierDiff, type Gate, type TierDiff } from "./impact.ts";
import { MatrixDiff, MoveHeadline } from "./MatrixDiff.tsx";
import { RoomDirectory } from "./RoomDirectory.tsx";
import { roomPath } from "../primitives/room-path.tsx";
import { orderedRooms } from "./model.ts";

/** `Home lab / Media` for a Folder, the name for a top-level Room. */
export const roomLabel = (graph: Graph, room: Room) => roomPath(graph.rooms, room);

/** The Rooms that hold `cards`, the Room of the first card first. */
export const roomsOf = (graph: Graph, cards: readonly Card[]): Room[] =>
  [...new Set(cards.map((card) => card.roomId))].flatMap((id) => graph.rooms.get(id) ?? []);

/** Whether the focus came from the keyboard. A tap focuses a row too, and must not count as its preview. */
function keyboardFocus(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    // An engine without `:focus-visible` (the test DOM): every focus counts.
    return true;
  }
}

/**
 * Whether a finger made the press that a click ends. The press tells it: on iOS Safari a `click` is a mouse event
 * with no pointer type. A click from the keyboard has no press, so it reads as no touch.
 */
export function useTouchPress() {
  const touch = useRef(false);
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      touch.current = event.pointerType === "touch";
    },
    onPointerCancel: () => {
      touch.current = false;
    },
    /** Reads the press of the click that runs now, once. */
    take: () => {
      const was = touch.current;
      touch.current = false;
      return was;
    },
  };
}

/** A move that the picker previews: where to, what it does to access, and the gate that it needs. */
export interface MovePreview {
  readonly to: Room;
  readonly diff: TierDiff;
  readonly gate: Gate;
}

export interface MoveContext {
  readonly graph: Graph;
  /** The cards to move. */
  readonly cards: readonly Card[];
  /** The leaf Member of the viewer, for the gate of each move. */
  readonly viewer: MemberId;
  readonly now: number;
  /** Whether `graph` is the full admin graph (`snapshot.admin`). */
  readonly admin?: boolean;
  readonly pauseMode?: PauseMode;
  /** Why nobody moves these cards there from here, such as a view that may not (`viewRefusalOf`). null: they can. */
  readonly stops?: (toRoomId: RoomId) => string | null;
}

function gateTo(
  { graph, cards, viewer, now, admin = true, pauseMode = "off", stops }: MoveContext,
  to: RoomId,
): Gate {
  const gate = moveGate(graph, viewer, cards, to, now, { complete: admin, pauseMode });
  const why = gate.kind === "deny" ? null : (stops?.(to) ?? null);
  return why === null ? gate : { kind: "deny", reason: why };
}

/** The preview of moving the cards to `toRoomId`, or null when there is no such Room. */
export function movePreview(context: MoveContext, toRoomId: RoomId | null): MovePreview | null {
  const { graph, cards, now } = context;
  const to = toRoomId === null ? undefined : graph.rooms.get(toRoomId);
  if (to === undefined) return null;
  return {
    to,
    diff: moveDiff(graph, cards, to.id, now),
    gate: gateTo(context, to.id),
  };
}

/** Moves the cards. `intent`: the Why of the Ask that the move makes, when the preview gated it with one. */
export type OnMove = (toRoomId: RoomId, intent?: string) => void;

export interface RoomPickerProps extends MoveContext {
  /** The Room whose move shows as the preview. */
  readonly preview: RoomId | null;
  readonly onPreview: (roomId: RoomId | null) => void;
  readonly onMove: OnMove;
}

/** The rows of the Move picker, and under them the headline and the gate of the previewed move. */
export function RoomPicker(props: RoomPickerProps) {
  const { graph, cards, now, preview, onPreview, onMove } = props;
  const shown = movePreview(props, preview);
  const froms = roomsOf(graph, cards);
  const press = useTouchPress();
  /** A finger made the preview: it stays until another tap, and a button under it moves the cards. */
  const [tapped, setTapped] = useState(false);
  const start = (room: Room, gate: Gate | null) => {
    if (gate?.kind === "ask") setAsking({ to: room, gate, diff: moveDiff(graph, cards, room.id, now) });
    else if (gate?.kind !== "deny") onMove(room.id);
  };
  /** The move that waits for its "Why?" step. */
  const [asking, setAsking] = useState<MovePreview | null>(null);
  return (
    <div className="room-picker">
      {/* The preview ends when the pointer leaves the group, not a row: a preview that changes the height of a
          centered dialog moves the rows, and a row that slides from under the pointer must not end it. */}
      <div
        role="group"
        aria-label="Move to"
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") onPreview(null);
        }}
      >
        <RoomDirectory key={froms[0]?.id} rooms={orderedRooms(graph)} selected={froms[0]?.id ?? null}>
          {(room) => {
            const current = cards.every((card) => card.roomId === room.id);
            const gate = current ? null : gateTo(props, room.id);
            const blocked = gate?.kind === "deny";
            return (
              <Button
                size="sm"
                className={cx(preview === room.id && "previewing", blocked && "blocked")}
                onPointerDown={press.onPointerDown}
                onPointerCancel={press.onPointerCancel}
                pressed={current}
                aria-disabled={blocked || undefined}
                onPointerEnter={(event) => {
                  if (event.pointerType !== "touch") onPreview(current ? null : room.id);
                }}
                onFocus={(event) => {
                  if (!current && keyboardFocus(event.currentTarget)) onPreview(room.id);
                }}
                onBlur={() => {
                  if (!tapped) onPreview(null);
                }}
                onClick={() => {
                  const touch = press.take();
                  setTapped(touch);
                  if (current) return;
                  if (touch && preview !== room.id) {
                    onPreview(room.id);
                    return;
                  }
                  start(room, gate);
                }}
              >
                <RoomSwatch room={room} />
                <span>{room.name}</span>
                {gate && gate.kind !== "allow" && (
                  <span
                    className="room-pill-gate"
                    role="img"
                    aria-label={`${gate.label ?? GATE_LABEL[gate.kind]}: ${gate.reason}`}
                  >
                    {GATE_GLYPH[gate.kind]}
                  </span>
                )}
              </Button>
            );
          }}
        </RoomDirectory>
      </div>
      {shown && (
        <div className={cx("move-summary", shown.gate.kind === "deny" && "gate-deny")} role="status">
          <div className="move-summary-head">
            <MoveHeadline
              graph={graph}
              from={froms[0] ?? null}
              to={shown.to}
              more={Math.max(0, froms.length - 1)}
            />
            {shown.gate.kind === "allow" && <span className="muted move-no-gate">No gate</span>}
          </div>
          <RequiresRow graph={graph} gate={shown.gate} />
          {tapped && shown.gate.kind !== "deny" && (
            <Button variant="primary" className="move-go" onClick={() => start(shown.to, shown.gate)}>
              {shown.gate.kind === "ask" ? "Ask to move to" : "Move to"} {shown.to.name}
            </Button>
          )}
        </div>
      )}
      {asking && (
        <AskWhyDialog
          open
          gate={asking.gate}
          action={
            <>
              Move {cards.length === 1 && cards[0] ? cardFace(cards[0]).title : `${cards.length} cards`} to{" "}
              {roomLabel(graph, asking.to)}
            </>
          }
          onClose={() => setAsking(null)}
          onSend={(intent) => {
            setAsking(null);
            onMove(asking.to.id, intent);
          }}
        />
      )}
    </div>
  );
}

/** `ROOM [Home lab] +1 more … [Move ▾]`: where the cards are, and the button that unfolds the picker. */
export function RoomLine({
  graph,
  cards,
  open,
  onToggle,
  nav,
  children,
}: {
  readonly graph: Graph;
  readonly cards: readonly Card[];
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly nav?: EntityNav | undefined;
  /** What follows the Room chip: the tags of a previewed hoist or new Room. */
  readonly children?: ReactNode;
}) {
  const [first, ...rest] = roomsOf(graph, cards);
  return (
    <div className="room-line">
      <span className="label">Room</span>
      {children ?? (
        <>
          {first && <RoomChip room={first} label={roomLabel(graph, first)} nav={nav} />}
          {rest.length > 0 && <span className="muted room-line-more">+{rest.length} more</span>}
        </>
      )}
      <Button size="sm" className="room-line-move" pressed={open} aria-expanded={open} onClick={onToggle}>
        Move {open ? "▴" : "▾"}
      </Button>
    </div>
  );
}

export interface MoveToProps extends MoveContext {
  readonly onMove: OnMove;
  /** Shows the access of the cards as it is while no move is previewed. Else the matrix shows with a preview only. */
  readonly always?: boolean;
  /** The line under the matrix. */
  readonly foot?: string;
}

/**
 * The picker with its own read-only matrix: `Move to…` of the map and the group panel. The card panel shows the
 * preview in its Access Matrix instead (AccessMatrix.tsx).
 */
export function MoveTo({ onMove, always = false, foot, ...context }: MoveToProps) {
  const [preview, setPreview] = useState<RoomId | null>(null);
  const shown = movePreview(context, preview);
  const { graph, cards, now } = context;
  const [only] = cards;
  const diff = shown?.diff ?? (always ? tierDiff(graph, graph, cards, now) : null);
  return (
    <div className="move-picker">
      <RoomPicker {...context} preview={preview} onPreview={setPreview} onMove={onMove} />
      {diff && (
        <div className={cx("matrix move-matrix", shown && "previewing")}>
          <header className="matrix-head">
            <span className="tag plain">{cards.length === 1 ? "Card" : `${cards.length} cards`}</span>
            <strong className="clip">{cards.length === 1 && only ? cardFace(only).title : ""}</strong>
            {shown && <span className="tag accent">Preview · in {shown.to.name}</span>}
          </header>
          <MatrixDiff graph={graph} diff={diff} now={now} partial={context.admin === false} />
          {foot !== undefined && <p className="matrix-foot">{foot}</p>}
        </div>
      )}
    </div>
  );
}
