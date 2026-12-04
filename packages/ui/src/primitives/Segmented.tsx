import type { KeyboardEvent, ReactNode } from "react";
import { cx } from "./cx.ts";

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  /** The spoken name when `label` is a symbol, such as `∞`. */
  readonly ariaLabel?: string;
}

export interface SegmentedProps<T extends string> {
  /** The name of the group for assistive tech. */
  readonly label: string;
  readonly options: readonly SegmentedOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean;
  readonly size?: "md" | "lg";
  readonly className?: string;
}

const STEP: Partial<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/** One choice of a few. Each option is a toggle button with `aria-pressed`; arrow keys move the choice. */
export function Segmented<T extends string>(props: SegmentedProps<T>) {
  const { label, options, value, onChange, className } = props;
  const disabled = props.disabled ?? false;
  const size = props.size ?? "md";
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = options.findIndex((option) => option.value === value);
    const step = STEP[event.key];
    let next: number;
    if (step !== undefined) next = (current + step + options.length) % options.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    else return;
    event.preventDefault();
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    event.currentTarget.querySelectorAll("button")[next]?.focus();
  };
  return (
    <div
      role="group"
      aria-label={label}
      className={cx("seg", size === "lg" && "lg", className)}
      onKeyDown={onKeyDown}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          aria-label={option.ariaLabel}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
