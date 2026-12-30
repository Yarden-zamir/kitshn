import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button.tsx";

export interface ToastProps {
  readonly children: ReactNode;
  readonly action?: { readonly label: string; readonly onClick: () => void } | undefined;
  readonly onDismiss?: (() => void) | undefined;
  /**
   * The message leaves by itself after a while, but never under the pointer or the focus, and not while `held`. Give each
   * message its own `key`, so its time starts new.
   */
  readonly fades?: boolean;
  readonly held?: boolean;
}

/** Long enough to read a message and to reach its button. */
const SHOWN_MS = 10_000;

export function Toast({ children, action, onDismiss, fades = false, held = false }: ToastProps) {
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const leave = useEffectEvent(() => onDismiss?.());
  const runs = fades && !held && !pointed && !focused;
  useEffect(() => {
    if (!runs) return;
    const timer = setTimeout(leave, SHOWN_MS);
    return () => clearTimeout(timer);
  }, [runs]);
  return (
    <div
      className="toast"
      onPointerEnter={() => setPointed(true)}
      onPointerLeave={() => setPointed(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <span>{children}</span>
      {action && (
        <Button size="sm" variant="primary" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
      {onDismiss && (
        <Button size="sm" icon aria-label="Dismiss" onClick={onDismiss}>
          ✕
        </Button>
      )}
    </div>
  );
}

/** The one fixed, polite live region of the page, so two toasts stand above each other and none covers another. */
function region(): HTMLElement {
  const found = document.querySelector<HTMLElement>("body > .toasts");
  if (found) return found;
  const made = document.createElement("div");
  made.className = "toasts";
  made.setAttribute("aria-live", "polite");
  return document.body.appendChild(made);
}

export function ToastRegion({ children }: { readonly children: ReactNode }) {
  const [host] = useState(region);
  return createPortal(children, host);
}
