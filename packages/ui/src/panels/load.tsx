// One async read of a panel: its state, a reload, and the view of the loading and failed states as text (no spinner).
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";

export type Load<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "failed"; readonly message: string };

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Reads once, and again on `reload()` or when `key` changes. A reload keeps the old data on screen until it lands. */
export function useLoad<T>(read: () => Promise<T>, key = "") {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const [version, setVersion] = useState(0);
  const run = useEffectEvent(read);
  useEffect(() => {
    let current = true;
    run().then(
      (data) => current && setState({ status: "ready", data }),
      (error: unknown) => current && setState({ status: "failed", message: messageOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [version, key]);
  return { state, reload: () => setVersion((each) => each + 1) };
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
