import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";

export interface OverlayPanelProps {
  readonly heading: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** A non-modal panel that floats over the map, with Enlarge and Close. Escape closes it. */
export function OverlayPanel({ heading, onClose, children }: OverlayPanelProps) {
  const [enlarged, setEnlarged] = useState(false);
  const headingId = useId();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <section
      ref={ref}
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      tabIndex={-1}
      className={cx("overlay", enlarged && "enlarged")}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <header className="panel-head">
        <h2 id={headingId}>{heading}</h2>
        <Button size="sm" pressed={enlarged} onClick={() => setEnlarged(!enlarged)}>
          Enlarge
        </Button>
        <Button size="sm" icon aria-label="Close" onClick={onClose}>
          ✕
        </Button>
      </header>
      <div className="panel-body">{children}</div>
    </section>
  );
}
