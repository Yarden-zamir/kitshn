// A drag in the List with a mouse: the card follows on the spring of the Map, the Room under it lights up, and the Rooms
// scroll while the pointer is held at an edge. Escape puts the card back.
import type { CardId, RoomId } from "@kitshn/core/client";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { LIFT_BODY, createBodyDriver, type BodyDriver } from "../rooms/physics.ts";

const SLOP = 5;
/** So near to an edge, a held pointer scrolls. */
const EDGE = 64;
/** The most that one frame scrolls, right at the edge. */
const MAX_STEP = 18;

export interface Lift {
  readonly cardIds: readonly CardId[];
  readonly name: string;
  /** The Room or Folder that a drop moves the cards to now. */
  readonly over: RoomId | null;
}

interface Pressed {
  readonly cardIds: readonly CardId[];
  readonly name: string;
  /** Whether a drop on this Room would move nothing. */
  readonly stays: (roomId: RoomId) => boolean;
  readonly onLift: () => void;
}

/** How far to scroll at `at` between `start` and `end`: nothing in the middle, faster near an edge. */
const push = (at: number, start: number, end: number) => {
  const near = at < start + EDGE ? at - start - EDGE : at > end - EDGE ? at - end + EDGE : 0;
  return Math.max(-1, Math.min(1, near / EDGE)) * MAX_STEP;
};

export function useListDrag(
  root: RefObject<HTMLDivElement | null>,
  ghost: RefObject<HTMLDivElement | null>,
  stack: RefObject<HTMLDivElement | null>,
  onDrop: (cardIds: readonly CardId[], roomId: RoomId) => void,
) {
  const [lift, setLift] = useState<Lift | null>(null);
  /** Ends the drag under way with no drop, for a List that closes. */
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  const press = (event: ReactPointerEvent<HTMLElement>, { cardIds, name, stays, onLift }: Pressed) => {
    const start = { x: event.clientX, y: event.clientY };
    const from = event.currentTarget.getBoundingClientRect();
    let pointer = start;
    let held: Lift | null = null;
    let frame: number | null = null;
    let body: BodyDriver | null = null;
    const aim = () => {
      // Through a message that lies over the Rooms: nobody drops on that.
      const target = document
        .elementsFromPoint(pointer.x, pointer.y)
        .map((element) => element.closest<HTMLElement>("[data-into]"))
        .find((element) => element !== null);
      const roomId = (target?.dataset["into"] ?? null) as RoomId | null;
      const over = roomId === null || stays(roomId) ? null : roomId;
      if (held === null || held.over !== over) setLift((held = { cardIds, name, over }));
    };
    // Runs while the drag does, so a pointer that rests at the edge still scrolls.
    const scroll = () => {
      frame = requestAnimationFrame(scroll);
      const rooms = root.current;
      if (rooms === null) return;
      const view = rooms.getBoundingClientRect();
      const column = document
        .elementFromPoint(pointer.x, pointer.y)
        ?.closest<HTMLElement>(".list-section")
        ?.querySelector<HTMLElement>(".list-body");
      const before = [rooms.scrollLeft, rooms.scrollTop, column?.scrollTop ?? 0];
      rooms.scrollLeft += push(pointer.x, view.left, view.right);
      const lanes = getComputedStyle(rooms).overflowY === "hidden" ? column : rooms;
      if (lanes) {
        const box = lanes.getBoundingClientRect();
        lanes.scrollTop += push(pointer.y, box.top, box.bottom);
      }
      if (
        [rooms.scrollLeft, rooms.scrollTop, column?.scrollTop ?? 0].some((at, index) => at !== before[index])
      )
        aim();
    };
    const end = (drop: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", escape, true);
      if (frame !== null) cancelAnimationFrame(frame);
      body?.stop();
      cancel.current = null;
      const over = held?.over ?? null;
      setLift(null);
      if (drop && over !== null) onDrop(cardIds, over);
    };
    const move = (at: PointerEvent) => {
      if (at.buttons === 0) return stop();
      pointer = { x: at.clientX, y: at.clientY };
      if (body === null) {
        if (Math.hypot(pointer.x - start.x, pointer.y - start.y) < SLOP) return;
        body = createBodyDriver(LIFT_BODY, (pose) => {
          ghost.current?.style.setProperty(
            "transform",
            `translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, 0)`,
          );
          stack.current?.style.setProperty(
            "transform",
            `rotate(${pose.angle.toFixed(2)}deg) scale(${pose.scale.toFixed(4)})`,
          );
        });
        body.start({ x: from.left, y: from.top, scale: 1 }, { ...pointer, scale: 1.03 });
        onLift();
        frame = requestAnimationFrame(scroll);
      } else body.aim({ ...pointer, scale: 1.03 });
      aim();
    };
    const up = () => end(true);
    const stop = () => end(false);
    const escape = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || body === null) return;
      key.stopPropagation();
      stop();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
    window.addEventListener("keydown", escape, true);
    cancel.current = stop;
  };
  return { lift, press };
}
