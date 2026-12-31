// Files, a folder, links or text that somebody drags into a view from outside the page. The frame takes them in the same
// way in every view: a view of kitshn only marks where its Rooms are (`data-into`, or `data-drop` and `data-folder` of
// the Map).
import { onLeave } from "../lib/visible.ts";
import { PRIVATE_ROOM_ID, type Graph, type RoomId } from "@kitshn/core/client";
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { cx } from "../primitives/cx.ts";
import { isRoomDrop, parseDrop } from "../rooms/drop.ts";
import { carriesDrop, takeDataTransfer, type TakenDrop } from "../rooms/drop/take.ts";
import { kernelGate, gateOptionsOf } from "../rooms/impact.ts";
import { publicRoomIds } from "../rooms/model.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";

type Point = { readonly x: number; readonly y: number };

/** The Room or Folder under the pointer, for a drop from outside the page. */
function outsideDropAt(point: Point): RoomId | null {
  for (const element of document.elementsFromPoint(point.x, point.y)) {
    if (!(element instanceof HTMLElement)) continue;
    const { into, folder, drop } = element.dataset;
    if (into ?? folder) return (into ?? folder) as RoomId;
    if (drop === undefined || !isRoomDrop(drop)) continue;
    const spot = parseDrop(drop);
    if (spot.kind === "room") return spot.roomId;
  }
  return null;
}

/** A drag from outside the page over a view, as its pill shows it. */
interface OutsideDrag {
  /** The Room or Folder that takes the drop; null when none does. */
  readonly roomId: RoomId | null;
  readonly text: string;
  /** The drop makes nothing (a pause, no Room, no right to add cards): the pill says why, and a drop says it again. */
  readonly blocked: boolean;
  /** Where the pill starts; later moves of the same verdict move it through its ref, with no render. */
  readonly at: Point;
}

const PAUSED_DROP = "kitshn is paused: resume it to drop";
const sameOutside = (a: OutsideDrag | null, b: OutsideDrag) =>
  a !== null && a.roomId === b.roomId && a.text === b.text && a.blocked === b.blocked;

/** The handlers for the element of a view. */
export interface OutsideDropHandlers {
  readonly onDragEnter: (event: ReactDragEvent) => void;
  readonly onDragOver: (event: ReactDragEvent) => void;
  readonly onDragLeave: (event: ReactDragEvent) => void;
  readonly onDrop: (event: ReactDragEvent) => void;
}

export function useOutsideDrop(facts: {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly setNotice: (notice: string) => void;
  readonly onDrop: (roomId: RoomId, taken: TakenDrop) => void;
}) {
  const { graph, snapshot, now, setNotice, onDrop } = facts;
  const [outsideDrag, setOutsideDrag] = useState<OutsideDrag | null>(null);
  const pill = useRef<HTMLDivElement>(null);
  /** The `dragenter`s minus the `dragleave`s, so moving over the children of a Room never clears it. */
  const depth = useRef(0);
  /** A native drag started inside the page (a link or an image of a tile): no drop from outside. */
  const insideDrag = useRef(false);
  useEffect(() => {
    const start = () => (insideDrag.current = true);
    const end = () => {
      insideDrag.current = false;
      depth.current = 0;
      setOutsideDrag(null);
    };
    const onPointerDown = () => (insideDrag.current = false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") end();
    };
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end);
    document.addEventListener("pointerdown", onPointerDown, true);
    const stay = onLeave(end);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end);
      document.removeEventListener("pointerdown", onPointerDown, true);
      stay();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  /** Moves the pill to `point`, kept inside the window. */
  const placePill = (point: Point) => {
    const element = pill.current;
    if (element === null) return;
    // 24: the 14px offset of `.ghost` from the pointer and a 10px gutter.
    const x = Math.max(0, Math.min(point.x, window.innerWidth - element.offsetWidth - 24));
    const y = Math.max(0, Math.min(point.y, window.innerHeight - element.offsetHeight - 24));
    element.style.translate = `${x}px ${y}px`;
  };
  useLayoutEffect(() => {
    if (outsideDrag !== null) placePill(outsideDrag.at);
  }, [outsideDrag]);

  /** A drag from outside the page directly over the view, and not over a portaled menu or dialog. */
  const fromOutside = (event: ReactDragEvent) =>
    !insideDrag.current &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target) &&
    carriesDrop([...event.dataTransfer.types]);
  const endOutside = () => {
    depth.current = 0;
    setOutsideDrag(null);
  };
  /** A drop beside every Room never chooses a shared one. Even Private can inherit Everyone from kitshn. */
  const outsideAt = (at: Point): OutsideDrag => {
    if (snapshot.pauseMode !== "off") return { roomId: null, text: PAUSED_DROP, blocked: true, at };
    const target = outsideDropAt(at);
    const roomId = target ?? PRIVATE_ROOM_ID;
    const everyonesPrivate = target === null && publicRoomIds(graph, now).has(roomId);
    if (target === null && (!graph.rooms.has(roomId) || everyonesPrivate)) {
      return {
        roomId: null,
        text: everyonesPrivate
          ? "Everyone can view Private. Drop directly on the Room you want"
          : "Private is unavailable. Drop directly on a Room you control",
        blocked: true,
        at,
      };
    }
    const gate = kernelGate(
      graph,
      snapshot.viewer,
      { op: "card.create", input: { name: "New card", roomId, placeId: null, capabilities: {} } },
      now,
      // A partial map can defer an explicit choice to the Worker. Require a visible grant for an implicit one.
      target === null ? undefined : gateOptionsOf(snapshot),
    );
    const name = graph.rooms.get(roomId)?.name ?? roomId;
    if (gate.kind === "deny")
      return {
        roomId,
        text:
          target === null ? `${gate.reason} Drop directly on a Room you control` : `${name}: ${gate.reason}`,
        blocked: true,
        at,
      };
    if (target === null && !snapshot.admin)
      return {
        roomId: null,
        text: "Cannot verify who can see Private. Drop directly on the Room you want",
        blocked: true,
        at,
      };
    return { roomId, text: `Drop into ${name}`, blocked: false, at };
  };

  const handlers: OutsideDropHandlers = {
    onDragEnter(event) {
      if (fromOutside(event)) depth.current += 1;
    },
    onDragOver(event) {
      if (!fromOutside(event)) return;
      // The view takes every outside drop, so the browser never opens a dropped file in place of the page. A drop that
      // makes nothing says why in a notice.
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      const point = { x: event.clientX, y: event.clientY };
      placePill(point);
      const next = outsideAt(point);
      setOutsideDrag((current) => (sameOutside(current, next) ? current : next));
    },
    onDragLeave(event) {
      if (outsideDrag === null) return;
      depth.current -= 1;
      const related = event.relatedTarget;
      // Safari gives no relatedTarget, so the count decides there.
      const left = related instanceof Node ? !event.currentTarget.contains(related) : depth.current <= 0;
      if (left) endOutside();
    },
    onDrop(event) {
      if (!fromOutside(event)) return;
      event.preventDefault();
      const verdict = outsideAt({ x: event.clientX, y: event.clientY });
      endOutside();
      if (verdict.roomId === null || verdict.blocked) {
        setNotice(
          snapshot.pauseMode !== "off"
            ? "kitshn is paused, so a drop makes nothing. Resume it, then drop again."
            : verdict.text.endsWith(".")
              ? verdict.text
              : `${verdict.text}.`,
        );
        return;
      }
      // The DataTransfer is empty once this handler returns: take it now, before any await.
      onDrop(verdict.roomId, takeDataTransfer(event.dataTransfer));
    },
  };
  return {
    handlers,
    /** The Room or Folder that takes the drop now, for its frame. */
    dropRoom: outsideDrag !== null && !outsideDrag.blocked ? outsideDrag.roomId : null,
    pill: outsideDrag !== null && (
      <div
        ref={pill}
        className={cx("ghost", "outside-drop", outsideDrag.blocked && "blocked")}
        style={{ translate: `${outsideDrag.at.x}px ${outsideDrag.at.y}px` }}
        aria-hidden="true"
      >
        <span className="ghost-pill">{outsideDrag.text}</span>
      </div>
    ),
  };
}
