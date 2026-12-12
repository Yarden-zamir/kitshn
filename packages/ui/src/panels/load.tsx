// One async read of a panel: its state, a reload, and the view of the loading and failed states as text (no spinner).
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";

export type Load<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "failed"; readonly message: string };

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const LIVE_WINDOW_MS = 250;
const MAX_READ_WAIT_MS = 10_000;

/**
 * Filters and manual reloads take effect immediately. Group live events in a fixed window from the first
 * event. If a read takes longer, show its result and read once more so a busy stream cannot starve the view.
 */
export function usePanelRead(
  read: (current: () => boolean) => Promise<void>,
  key: string | object,
  liveTick: number,
) {
  const [version, setVersion] = useState(0);
  const run = useEffectEvent(read);
  const schedule = useRef<() => void>(() => {});
  const seen = useRef(liveTick);
  useEffect(() => {
    seen.current = liveTick;
    let generation = 0;
    const start = () => {
      const id = ++generation;
      return run(() => id === generation);
    };
    let loading = start();
    let timer: ReturnType<typeof setTimeout> | undefined;
    schedule.current = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        const id = generation;
        const next = () => {
          if (id !== generation) return;
          clearTimeout(timer);
          timer = undefined;
          loading = start();
        };
        // A stuck request must not block later updates. Ignore its reply once the next read starts.
        timer = setTimeout(next, MAX_READ_WAIT_MS);
        void loading.then(next);
      }, LIVE_WINDOW_MS);
    };
    return () => {
      generation += 1;
      clearTimeout(timer);
    };
  }, [key, version]);
  useEffect(() => {
    if (seen.current === liveTick) return;
    seen.current = liveTick;
    schedule.current();
  }, [liveTick]);
  return () => setVersion((each) => each + 1);
}

/** Keep the old data on screen until a reload lands. */
export function useLoad<T>(read: () => Promise<T>, key = "", liveTick = 0) {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const reload = usePanelRead(
    async (current) => {
      try {
        const data = await read();
        if (current()) setState({ status: "ready", data });
      } catch (error) {
        if (current()) setState({ status: "failed", message: messageOf(error) });
      }
    },
    key,
    liveTick,
  );
  return { state, reload };
}

/** The loading and failed text of a read, or `children` with its data. */
export function Loaded<T>({
  state,
  what,
  onRetry,
  children,
}: {
  readonly state: Load<T>;
  /** For the text, such as `the History`. */
  readonly what: string;
  readonly onRetry: () => void;
  readonly children: (data: T) => ReactNode;
}) {
  if (state.status === "loading") return <p className="label">Loading {what}…</p>;
  if (state.status === "failed")
    return (
      <div className="panel-note" role="alert">
        <p>
          Could not load {what}: {state.message}
        </p>
        <Button size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  return children(state.data);
}

/** A short local time, such as `Dec 1, 14:05`. */
export const when = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
