import { cardTarget, roomTarget, type CardId, type RoomId, type Target } from "@kitshn/core/client";
import { useEffect, useRef, type MouseEvent } from "react";

function nameAt(element: EventTarget | null): HTMLElement | null {
  return element instanceof Element
    ? element.closest<HTMLElement>("[data-rename-card], [data-rename-room]")
    : null;
}

/**
 * The map opens tiles on pointerup, before the browser can dispatch dblclick. Wait only on a
 * name. A second press cancels the first open even if the second press turns into a drag.
 */
export function useNameClick() {
  const pressed = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    pressed.current = null;
  };
  useEffect(() => cancel, []);

  const down = (event: PointerEvent) => {
    cancel();
    if (
      event.button === 0 &&
      event.pointerType !== "touch" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    )
      pressed.current = nameAt(event.target);
  };

  const open = (action: () => void) => {
    const name = pressed.current;
    if (!name) return action();
    // Browsers expose the double-click event but not the system double-click interval.
    timer.current = setTimeout(() => {
      cancel();
      if (name.isConnected) action();
    }, 400);
  };

  const doubleClick = (event: MouseEvent): Target | null => {
    const name = nameAt(event.target);
    if (!name || (event.detail > 0 && name !== pressed.current)) return null;
    cancel();
    const { renameCard, renameRoom } = name.dataset;
    return renameCard !== undefined ? cardTarget(renameCard as CardId) : roomTarget(renameRoom as RoomId);
  };

  return { down, open, doubleClick, cancel };
}
