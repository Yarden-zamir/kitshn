import { useEffect, useState } from "react";

/**
 * The ids that joined `ids` at its last change, for one-shot keyframes (a born room, a card that blooms). The first
 * render returns none, so nothing plays on load. The set clears after `ms`, so a later remount does not play it again.
 */
export function useArrivals<T extends string>(ids: readonly T[], ms: number): ReadonlySet<T> {
  const key = [...ids].sort().join("\n");
  const [seen, setSeen] = useState(key);
  const [arrived, setArrived] = useState<ReadonlySet<T>>(() => new Set());
  // Adjusts state during render when `ids` changes (the React pattern for state that follows a prop).
  if (seen !== key) {
    const before = new Set(seen.split("\n"));
    setSeen(key);
    setArrived(new Set(ids.filter((id) => !before.has(id))));
  }
  useEffect(() => {
    if (arrived.size === 0) return;
    const timer = setTimeout(() => setArrived(new Set()), ms);
    return () => clearTimeout(timer);
  }, [arrived, ms]);
  return arrived;
}
