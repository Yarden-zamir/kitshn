import { cx } from "./cx.ts";

export const DOT_STATES = ["online", "offline", "stopped", "unknown"] as const;
export type DotState = (typeof DOT_STATES)[number];

/** The words of each state, for a tooltip or a label next to the LED. */
export const DOT_TEXT: Record<DotState, string> = {
  online: "Online",
  offline: "Offline",
  stopped: "Stopped",
  unknown: "Status unknown",
};

export interface DotProps {
  readonly state: DotState;
  readonly label?: string;
  /** Decorative when adjacent text already names the state. */
  readonly "aria-hidden"?: "true";
  /** Set by a wrapping `Tooltip`. */
  readonly "aria-describedby"?: string;
}

/** A status LED. It carries its state as a spoken label, never as color only. */
export function Dot({ state, label, "aria-hidden": hidden, "aria-describedby": describedBy }: DotProps) {
  return (
    <span
      className={cx("dot", state !== "online" && state)}
      role={hidden ? undefined : "img"}
      aria-hidden={hidden}
      aria-label={hidden ? undefined : (label ?? state)}
      aria-describedby={describedBy}
    />
  );
}
