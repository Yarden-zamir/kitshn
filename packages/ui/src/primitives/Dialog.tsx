import { useEffect, useId, useRef, type ReactNode } from "react";
import { cx } from "./cx.ts";

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly heading: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  /** An extra class on the dialog, for a dialog that styles its own width or layout. */
  readonly className?: string;
  /** Controls in the header, right of the heading, such as a Close button. */
  readonly headerActions?: ReactNode;
}

/** A modal on the native `<dialog>` top layer: focus trap and Escape for free, a flat scrim, no blur. */
export function Dialog({ open, onClose, heading, children, footer, className, headerActions }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={cx("dialog", className)}
      aria-labelledby={headingId}
      onClose={onClose}
      onClick={(event) => {
        // A click on the dialog element itself is a click on the scrim.
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {open && (
        <>
          <header className="panel-head">
            <h2 id={headingId}>{heading}</h2>
            {headerActions}
          </header>
          <div className="panel-body">{children}</div>
          {footer && <footer className="panel-foot">{footer}</footer>}
        </>
      )}
    </dialog>
  );
}
