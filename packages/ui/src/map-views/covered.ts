// How much of a view a panel of the page covers, so the view keeps what somebody opened in the part that shows.
import { useLayoutEffect, useState, type RefObject } from "react";

export interface Covered {
  readonly right: number;
  readonly bottom: number;
}
const NOTHING: Covered = { right: 0, bottom: 0 };

export function useCovered(frame: RefObject<HTMLElement | null>): Covered {
  const [covered, setCovered] = useState<Covered>(NOTHING);
  useLayoutEffect(() => {
    const stage = frame.current?.closest<HTMLElement>(".stage");
    if (!stage || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => measure());
    const measure = () => {
      const panel = stage.querySelector<HTMLElement>(":scope > .overlay");
      const view = frame.current?.getBoundingClientRect();
      if (!panel || !view) return setCovered(NOTHING);
      const over = panel.getBoundingClientRect();
      const wide = over.width > view.width * 0.75;
      // A sheet over the whole view, as an enlarged panel, leaves no free part to scroll to.
      const next = wide
        ? { right: 0, bottom: over.height > view.height * 0.9 ? 0 : Math.round(view.bottom - over.top) }
        : { right: Math.round(view.right - over.left), bottom: 0 };
      setCovered((now) => (now.right === next.right && now.bottom === next.bottom ? now : next));
    };
    const watch = () => {
      sizes.disconnect();
      sizes.observe(stage);
      const panel = stage.querySelector(":scope > .overlay");
      if (panel) sizes.observe(panel);
      measure();
    };
    const panels = new MutationObserver(watch);
    panels.observe(stage, { childList: true });
    watch();
    return () => {
      panels.disconnect();
      sizes.disconnect();
    };
  }, [frame]);
  return covered;
}
