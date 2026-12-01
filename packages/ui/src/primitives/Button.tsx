import type { ComponentProps } from "react";
import { cx } from "./cx.ts";

/** Native `title` is banned (kitshn-ui skill): use `Tooltip`. An icon button must have a text label. */
export type ButtonProps = Omit<ComponentProps<"button">, "title"> & {
  readonly variant?: "default" | "primary" | "danger";
  readonly size?: "md" | "sm";
  /** Sets `aria-pressed`, which also paints the button in the accent color. */
  readonly pressed?: boolean;
} & ({ readonly icon?: false } | { readonly icon: true; readonly "aria-label": string });

export function Button({
  variant = "default",
  size = "md",
  icon = false,
  pressed,
  className,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        "btn",
        variant !== "default" && variant,
        size === "sm" && "sm",
        icon && "icon",
        className,
      )}
      aria-pressed={pressed}
      {...rest}
    />
  );
}
