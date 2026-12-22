import { useEffect, useId, useRef, type ReactNode } from "react";
import { cx } from "./cx.ts";
import { useHold } from "../lib/reload.ts";

export interface DialogProps {
  readonly open: boolean;
  /** Keep Escape and the backdrop from dismissing a pending save. */
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly heading: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  /** An extra class on the dialog, for a dialog that styles its own width or layout. */
  readonly className?: string;
  /** Controls in the header, right of the heading, such as a Close button. */
  readonly headerActions?: ReactNode;
}

/**
 * A modal on the native `<dialog>` top layer: focus trap and Escape for free, a flat scrim, no blur. Escape closes
 * only this dialog, never the panel under it, and focus goes back to what opened it, even when the parent unmounts it.
 */
export function Dialog(props: DialogProps) {
  const { open, busy, onClose, heading, children, footer, className, headerActions } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  // A dialog is a workflow from its opening to its close: a draft, a file, a one-time code or a login.
  useHold(open);

  /** What had focus when the dialog opened: it gets focus back when the dialog closes or unmounts. */
  const opener = useRef<HTMLElement | null>(null);
  const restoreFocus = () => {
    const element = opener.current;
    opener.current = null;
    if (element?.isConnected) element.focus();
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
    if (!open) restoreFocus();
  }, [open]);
  // A parent that unmounts the dialog instead of closing it. The node is still in the page on a StrictMode remount.
  useEffect(
    () => () => {
      if (!ref.current?.isConnected) restoreFocus();
    },
    [],
  );

  return (
    <dialog
      ref={ref}
      className={cx("dialog", className)}
      aria-labelledby={headingId}
      onClose={onClose}
      onCancel={busy ? (event) => event.preventDefault() : undefined}
      onKeyDown={(event) => {
        // The panel under the dialog listens for Escape too: only the topmost layer closes.
        if (event.key === "Escape") event.stopPropagation();
      }}
      onClick={(event) => {
        // A click on the dialog element itself is a click on the scrim.
        if (!busy && event.target === event.currentTarget) onClose();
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
