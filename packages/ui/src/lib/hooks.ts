import { useCallback, useEffect, useRef } from "react";

/** `setTimeout` for a component: what still waits ends with it. */
export function useLater() {
  const waiting = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = waiting.current;
    return () => timers.forEach(clearTimeout);
  }, []);
  return useCallback((run: () => void, ms: number) => {
    const timer = setTimeout(() => {
      waiting.current.delete(timer);
      run();
    }, ms);
    waiting.current.add(timer);
  }, []);
}
