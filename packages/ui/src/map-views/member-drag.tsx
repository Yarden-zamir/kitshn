// A Member that somebody drags out of the Who panel onto a view: a Room, a card, or a tier of the sharing panel. The page
// holds the drag, and the view only marks what is under it (`dropMember`).
import { onLeave } from "../lib/visible.ts";
import type { Graph, Level, MemberId, Target } from "@kitshn/core/client";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Icon } from "../primitives/Icons.tsx";
import { parseDrop } from "../rooms/drop.ts";
import { dropAt } from "../rooms/drop-at.ts";
import { memberIcon } from "../rooms/MatrixDiff.tsx";

type Point = { readonly x: number; readonly y: number };
/** Pixels a press must travel before it counts as a drag. */
const SLOP = 5;

interface Carried {
  readonly memberId: MemberId;
  /** The `data-drop` value under the pointer. */
  readonly over: string | null;
  /** Where the pill starts. Later moves go to it with no render. */
  readonly at: Point;
}

/** What a drop does: a Wire on a Room or card, or a level that the sharing panel reviews first. */
export interface MemberDrop {
  readonly memberId: MemberId;
  readonly target: Target;
  /** null: on the Room or card itself. */
  readonly tier: Level | null;
}

const spotOf = (value: string): Omit<MemberDrop, "memberId"> => {
  const spot = parseDrop(value);
  switch (spot.kind) {
    case "room":
      return { target: { targetKind: "room", targetId: spot.roomId }, tier: null };
    case "card":
      return { target: { targetKind: "card", targetId: spot.cardId }, tier: null };
    case "tier":
      return { target: spot.target, tier: spot.level };
  }
};

export function useMemberDrag(graph: Graph, onDrop: (drop: MemberDrop) => void) {
  const [carried, setCarried] = useState<Carried | null>(null);
  const pill = useRef<HTMLDivElement>(null);
  /** Ends the drag under way with no drop. */
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  /**
   * A press on a Member outside the view, such as a row of the Who panel. Past the slop it becomes a drag. A release
   * before that does nothing here, so the click of the row still selects it.
   */
  const start = (memberId: MemberId, event: ReactPointerEvent<HTMLElement>) => {
    // On a phone the panel lies over the view, so there is nothing to drop on.
    if (event.button !== 0 || event.pointerType === "touch") return;
    cancel.current?.();
    const from = { x: event.clientX, y: event.clientY };
    const box = event.currentTarget.getBoundingClientRect();
    /** Inside the pressed row a sloppy click never gives access. */
    const inRow = ({ x, y }: Point) =>
      box.width > 0 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    let held: Carried | null = null;
    const end = (drop: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", stop);
      stay();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("selectstart", hold);
      cancel.current = null;
      setCarried(null);
      if (drop && held?.over != null) onDropRef.current({ memberId, ...spotOf(held.over) });
    };
    const move = (at: PointerEvent) => {
      if (at.pointerType === "mouse" && at.buttons === 0) return stop();
      const point = { x: at.clientX, y: at.clientY };
      if (held === null && (Math.hypot(point.x - from.x, point.y - from.y) < SLOP || inRow(point))) return;
      const [top] = document.elementsFromPoint(point.x, point.y);
      // Back on its row or on an open panel it lands nowhere. The sharing panel takes it on a tier only.
      const over =
        inRow(point) || top?.closest(".overlay")
          ? null
          : dropAt(point, (value) => !top?.closest(".matrix") || value.startsWith("tier|"));
      if (pill.current) pill.current.style.translate = `${point.x}px ${point.y}px`;
      if (held === null || held.over !== over) setCarried((held = { memberId, over, at: point }));
    };
    const up = () => end(true);
    const stop = () => end(false);
    const hold = (select: Event) => select.preventDefault();
    const escape = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || held === null) return;
      // Not also the panel under the pointer.
      key.preventDefault();
      key.stopPropagation();
      stop();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", stop);
    const stay = onLeave(stop);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("selectstart", hold);
    cancel.current = stop;
  };
  const onDropRef = useRef(onDrop);
  useEffect(() => {
    onDropRef.current = onDrop;
  });

  const value = carried?.over ?? null;
  const over = useMemo(() => (value === null ? null : spotOf(value)), [value]);
  const member = carried === null ? undefined : graph.members.get(carried.memberId);
  return {
    start,
    memberId: carried?.memberId ?? null,
    /** What a drop lands on now. */
    over,
    pill: carried !== null && (
      <div
        ref={pill}
        className="ghost"
        style={{ translate: `${carried.at.x}px ${carried.at.y}px` }}
        aria-hidden="true"
      >
        <span className="ghost-pill">
          {member && <Icon name={memberIcon(member)} />}
          {member ? `${member.name}: drop on a Room, card or tier` : carried.memberId}
        </span>
      </div>
    ),
  };
}
