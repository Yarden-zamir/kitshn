import type { ComponentProps, ReactNode } from "react";
import { cx } from "./cx.ts";

type ToggleProps = Omit<ComponentProps<"input">, "type" | "title" | "children" | "role"> & {
  readonly label: ReactNode;
};

/** A styled native checkbox with `role="switch"`. The whole label is the hit target. */
export function Switch({ label, className, ...rest }: ToggleProps) {
  return (
    <label className={cx("toggle", className)}>
      <input type="checkbox" role="switch" className="switch" {...rest} />
      <span>{label}</span>
    </label>
  );
}

export function Checkbox({ label, className, ...rest }: ToggleProps) {
  return (
    <label className={cx("toggle", className)}>
      <input type="checkbox" className="check" {...rest} />
      <span>{label}</span>
    </label>
  );
}
