import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cx } from "./cx.ts";
import { dialogOpens, type Wait } from "../lib/map-requests.ts";
import { useHold } from "../lib/reload.ts";
import { Button } from "./Button.tsx";

export interface DialogProps {
  readonly open: boolean;
  /** It works on something besides a change of kitshn, such as a file. It knows of its own changes by itself. */
  readonly busy?: boolean;
  /** Runs only while nothing is on its way. */
  readonly onClose: () => void;
  readonly heading: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  /** An extra class on the dialog, for a dialog that styles its own width or layout. */
  readonly className?: string;
  /** Controls in the header, right of the heading, such as a Close button. */
  readonly headerActions?: ReactNode;
  /** The dialog has steps after an approval, and shows by itself how it goes on. */
  readonly goesOn?: boolean;
}

/**
 * A modal on the native `<dialog>` top layer: focus trap and Escape for free, a flat scrim, no blur. Escape closes
 * only this dialog, never the panel under it, and focus goes back to what opened it, even when the parent unmounts it.
 *
 * While something is on its way, nothing closes it: not Escape, the scrim, its header or its footer.
 *
 * Once a change of this dialog waits for approvals, the form is over: the dialog says only that it waits. So no Cancel
 * stands beside a change that goes on.
 */
export function Dialog(props: DialogProps) {
  const { open, busy, onClose, heading, children, footer, className, headerActions, goesOn = false } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  // A dialog is a workflow from its opening to its close: a draft, a file, a one-time code or a login.
  useHold(open);

  const [wait, setWait] = useState<Wait | null>(null);
  const [sending, setSending] = useState(0);
  const held = (busy === true || sending > 0) && !wait;
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const leave = dialogOpens({
      goesOn,
      show: setWait,
      close: () => close.current(),
      // The map sends in a transition, and React shows what a transition sets only once it ends.
      sends: (more) => queueMicrotask(() => setSending((count) => count + more)),
    });
    return () => {
      leave();
      setWait(null);
    };
  }, [open, goesOn]);

  /** What had focus when the dialog opened: it gets focus back when the dialog closes or unmounts. */
  const opener = useRef<HTMLElement | null>(null);
  const restoreFocus = () => {
    const element = opener.current;
    opener.current = null;
    if (element?.isConnected) element.focus();
  };

  /** A browser can close a dialog although nobody may, such as on a second Escape. An open one comes back then. */
  const [shut, setShut] = useState(0);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      opener.current ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
    if (!open) restoreFocus();
  }, [open, shut]);
  // The button that sent is off now, and a key in nothing goes past the dialog.
  useEffect(() => {
    if (held && !ref.current?.querySelector(":focus:enabled")) ref.current?.focus();
  }, [held]);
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
      tabIndex={-1}
      aria-busy={held}
      onClose={() => {
        if (!open) return;
        if (!held) onClose();
        setShut((count) => count + 1);
      }}
      onCancel={held ? (event) => event.preventDefault() : undefined}
      onKeyDown={(event) => {
        // The panel under the dialog listens for Escape too: only the topmost layer closes.
        if (event.key !== "Escape") return;
        event.stopPropagation();
        if (held) event.preventDefault();
      }}
      onClick={(event) => {
        // A click on the dialog element itself is a click on the scrim.
        if (!held && event.target === event.currentTarget) onClose();
      }}
    >
      {open && (
        <>
          <header className="panel-head">
            <h2 id={headingId}>{heading}</h2>
            {!wait && headerActions && (
              <fieldset className="dialog-actions" disabled={held}>
                {headerActions}
              </fieldset>
            )}
          </header>
          {/* Hidden and not gone: a form that somebody has to send again keeps what they wrote. */}
          <div className="panel-body" hidden={wait !== null}>
            {children}
          </div>
          {wait && (
            <div className="panel-body">
              <p role="status">{wait.text}</p>
              {wait.stop && (
                <p className="muted">If you stop waiting, nothing happens, even if they approve.</p>
              )}
            </div>
          )}
          {wait ? (
            <footer className="panel-foot">
              <a
                className="btn"
                href={`/ask/${encodeURIComponent(wait.id)}?request=1`}
                target="_blank"
                rel="noreferrer"
              >
                See the request
              </a>
              {wait.stop && (
                <Button
                  onClick={() => {
                    wait.stop?.();
                    onClose();
                  }}
                >
                  Stop waiting
                </Button>
              )}
              <Button variant="primary" onClick={onClose}>
                Close
              </Button>
            </footer>
          ) : (
            footer && (
              <footer className="panel-foot">
                <fieldset className="dialog-actions" disabled={held}>
                  {footer}
                </fieldset>
              </footer>
            )
          )}
        </>
      )}
    </dialog>
  );
}
