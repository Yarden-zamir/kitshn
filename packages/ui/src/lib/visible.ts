// A tab that nobody looks at asks the Worker for nothing. A read that a change asks for goes through `whenVisible`.

export const tabHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/** Calls `onVisible` each time the tab comes back into view. Returns the unsubscribe. */
export function onTabVisible(onVisible: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const listen = () => {
    if (!tabHidden()) onVisible();
  };
  document.addEventListener("visibilitychange", listen);
  return () => document.removeEventListener("visibilitychange", listen);
}

export interface VisibleWork {
  /** Runs the work now. In a hidden tab: once, when it comes back into view, however often this is called. */
  readonly run: () => void;
  readonly cancel: () => void;
}

export function whenVisible(work: () => void): VisibleWork {
  let stop: (() => void) | null = null;
  const cancel = () => {
    stop?.();
    stop = null;
  };
  return {
    run() {
      if (!tabHidden()) work();
      else
        stop ??= onTabVisible(() => {
          cancel();
          work();
        });
    },
    cancel,
  };
}
