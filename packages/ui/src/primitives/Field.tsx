import { useId, type ComponentProps, type ReactNode } from "react";
import { cx } from "./cx.ts";

export type FieldProps = Omit<ComponentProps<"input">, "title" | "id"> & {
  readonly label: ReactNode;
  /** A message here marks the input invalid and describes it. */
  readonly error?: string | null;
};

export function Field(props: FieldProps) {
  const { label, error: rawError, className, ...rest } = props;
  const error = rawError ?? null;
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="field-wrap">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <input
        id={id}
        className={cx("field", className)}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? undefined : errorId}
        {...rest}
      />
      {error !== null && (
        <span id={errorId} className="field-error">
          {error}
        </span>
      )}
    </div>
  );
}
