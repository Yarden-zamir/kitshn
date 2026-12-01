import { cx } from "./cx.ts";

export type DotState = "online" | "offline" | "stopped" | "unknown";

/** A status LED. It carries its state as a spoken label, never as color only. */
export function Dot({ state, label }: { readonly state: DotState; readonly label?: string }) {
  return <span className={cx("dot", state !== "online" && state)} role="img" aria-label={label ?? state} />;
}
