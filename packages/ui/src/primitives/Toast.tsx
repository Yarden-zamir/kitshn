import type { ReactNode } from "react";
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

/** The fixed, polite live region that holds the toasts. */
export function ToastRegion({ children }: { readonly children: ReactNode }) {
  return createPortal(
    <div className="toasts" aria-live="polite">
      {children}
    </div>,
    document.body,
  );
}
