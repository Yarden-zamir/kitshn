import { startTransition, useEffect, useState } from "react";
import { onTabVisible, tabHidden } from "./visible.ts";

/**
 * The current time, stepped every `stepMs` as a low-priority transition so background ticks never block input. The
 * clock of a hidden tab stands still.
 */
export function useNow(stepMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const step = () => startTransition(() => setNow(Date.now()));
    const timer = setInterval(() => {
      if (!tabHidden()) step();
    }, stepMs);
    const stopVisible = onTabVisible(step);
    return () => {
      clearInterval(timer);
      stopVisible();
    };
  }, [stepMs]);
  return now;
}
