import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cx } from "./cx.ts";
import { dialogOpens, type AskingDialog, type Wait } from "../lib/map-requests.ts";
import { loginWaits } from "../lib/op.ts";
import { questionWaits } from "../lib/page-questions.ts";
import { useHold } from "../lib/reload.ts";
import { Button } from "./Button.tsx";

export interface DialogProps {
  readonly open: boolean;
  /**
   * It works on something besides a change of kitshn, such as a file. It knows of its own changes by itself. A text that
   * changes says that the work moves.
   */
  readonly busy?: boolean | string;
  /** What is lost if somebody leaves before the answer. */
  readonly lateLoss?: string | undefined;
  /** Runs only while nothing is on its way, or once that takes too long. */
  readonly onClose: () => void;
  readonly heading: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  /** An extra class on the dialog, for a dialog that styles its own width or layout. */
  readonly className?: string;
  /** Controls in the header, right of the heading, such as a Close button. */
  readonly headerActions?: ReactNode;
  /**
   * The dialog has steps after an approval, and shows by itself how it goes on. A function does the next step, once the
   * change that waited went out.
   */
  readonly goesOn?: boolean | (() => void);
}

/** Without an answer for this long, the person may leave. */
const LATE_MS = 10_000;

/**
 * A modal on the native `<dialog>` top layer: focus trap and Escape for free, a flat scrim, no blur. Escape closes
 * only this dialog, never the panel under it, and focus goes back to what opened it, even when the parent unmounts it.
 *
 * While something is on its way, nothing closes it: not Escape, the scrim, its header or its footer. After `LATE_MS`
 * without an answer it says so and has a Close. The map then says how it ended (`dialogSends`).
 *
 * Once a change of this dialog waits for approvals, the form is over: the dialog says only that it waits. So no Cancel
 * stands beside a change that goes on.
 */
export function Dialog(props: DialogProps) {
  const {
    open,
    busy,
    onClose,
    heading,
    children,
    footer,
    className,
    headerActions,
    goesOn = false,
    lateLoss,
  } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  // A dialog is a workflow from its opening to its close: a draft, a file, a one-time code or a login.
  useHold(open);

  const [wait, setWait] = useState<Wait | null>(null);
  const [sending, setSending] = useState(0);
  const works = (Boolean(busy) || sending > 0) && !wait;
  const [late, setLate] = useState(false);
  const held = works && !late;
  const asking = useRef<AskingDialog>(undefined);
  useEffect(() => {
    if (!works) return;
    if (asking.current) asking.current.late = false;
    const look = () => {
      // Whoever confirms a passkey or reads a question takes their time.
      if (loginWaits() || questionWaits()) return void (timer = setTimeout(look, LATE_MS));
      if (asking.current) asking.current.late = true;
      setLate(true);
    };
    let timer = setTimeout(look, LATE_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [works, busy, sending]);
  const close = useRef(onClose);
  close.current = onClose;
  const next = useRef<() => void>(undefined);
  next.current = typeof goesOn === "function" ? goesOn : undefined;
  const steps = goesOn !== false;
  useEffect(() => {
    if (!open) return;
    asking.current = {
      goesOn: steps,
      went: next.current && (() => next.current?.()),
      late: false,
      show: setWait,
      close: () => close.current(),
      // The map sends in a transition, and React shows what a transition sets only once it ends.
      sends: (more) => queueMicrotask(() => setSending((count) => count + more)),
    };
    const leave = dialogOpens(asking.current);
    return () => {
      leave();
      setWait(null);
    };
  }, [open, steps]);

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
      // oxlint-disable-next-line no-restricted-properties -- this is the shared one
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
    // oxlint-disable-next-line react/forbid-elements -- The one component of all dialogs.
    <dialog
      ref={ref}
      className={cx("dialog", className)}
      aria-labelledby={headingId}
      tabIndex={-1}
      aria-busy={works}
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
            (footer || late) && (
              <footer className="panel-foot">
                {late && (
                  <p className="dialog-late" role="status">
                    kitshn has not answered yet. The change may still go through. {lateLoss}
                  </p>
                )}
                {footer && (
                  <fieldset className="dialog-actions" disabled={works}>
                    {footer}
                  </fieldset>
                )}
                {late && <Button onClick={onClose}>Close</Button>}
              </footer>
            )
          )}
        </>
      )}
    </dialog>
  );
}
