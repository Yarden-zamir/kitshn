import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button.tsx";

export interface ToastProps {
  readonly children: ReactNode;
  readonly action?: { readonly label: string; readonly onClick: () => void } | undefined;
  readonly onDismiss?: (() => void) | undefined;
}

export function Toast({ children, action, onDismiss }: ToastProps) {
  return (
    <div className="toast">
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
