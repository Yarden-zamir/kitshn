// The Back button closes what lies over the map, as on a phone, and never leaves kitshn for it. An open panel puts one
// entry with the same address into the history. Back takes that entry away and closes the panel; closing the panel in
// another way takes the entry away too, so no press of Back is ever lost.
import { useEffect, useEffectEvent, useRef } from "react";

const OVER = { kitshnOver: true } as const;
const isOver = () => (window.history.state as Partial<typeof OVER> | null)?.kitshnOver === true;
const here = () => window.location.href;

export function useBackCloses(open: boolean, close: () => void) {
  /** The page itself goes back over the entry of a panel, and closes nothing for it. */
  const leaving = useRef(false);
  const leave = () => {
    leaving.current = true;
    window.history.back();
  };
  useEffect(() => {
    if (leaving.current) return;
    if (open && !isOver()) window.history.pushState(OVER, "", here());
    if (!open && isOver()) leave();
  }, [open]);
  const onPop = useEffectEvent(() => {
    if (leaving.current) {
      leaving.current = false;
      // A panel opened while the entry of the last one went away.
      if (open && !isOver()) window.history.pushState(OVER, "", here());
      return;
    }
    // Back from another view, or Forward, onto the entry of a panel that is closed.
    if (isOver()) {
      if (!open) leave();
    } else if (open) close();
  });
  useEffect(() => {
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
}
