// A tab that nobody looks at asks the Worker for nothing. A read that a change asks for goes through `whenVisible`.

export const tabHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/** Calls `listener` each time the tab hides or comes back into view. Returns the unsubscribe. */
export function onVisibility(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/** Calls `onVisible` each time the tab comes back into view. Returns the unsubscribe. */
export const onTabVisible = (onVisible: () => void) =>
  onVisibility(() => {
    if (!tabHidden()) onVisible();
  });

/** Calls back when somebody sees this tab again, or when it has a network again while they look. Returns the unsubscribe. */
export function onComeBack(callback: () => void): () => void {
  const online = () => {
    if (!tabHidden()) callback();
  };
  const stop = onTabVisible(callback);
  window.addEventListener("online", online);
  return () => {
    stop();
    window.removeEventListener("online", online);
  };
}

/** Calls back when somebody goes to another window. A website in a preview can take the focus too, and that is no reason. */
export function onLeave(listener: () => void): () => void {
  const left = () => {
    if (!document.hasFocus()) listener();
  };
  window.addEventListener("blur", left);
  return () => window.removeEventListener("blur", left);
}

export interface VisibleWork {
  /** Runs the work now. In a hidden tab: once, when it comes back into view, however often this is called. */
  readonly run: () => void;
  readonly cancel: () => void;
}

/** `anyway`: work that a hidden tab does at once too, because somebody waits for it. */
export function whenVisible(work: () => void, anyway: () => boolean = () => false): VisibleWork {
  let stop: (() => void) | null = null;
  const cancel = () => {
    stop?.();
    stop = null;
  };
  return {
    run() {
      if (!tabHidden() || anyway()) work();
      else
        stop ??= onTabVisible(() => {
          cancel();
          work();
        });
    },
    cancel,
  };
}
