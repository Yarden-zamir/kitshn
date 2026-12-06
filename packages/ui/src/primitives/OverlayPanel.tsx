import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";
import "./overlay-panel.css";

export interface OverlayPanelProps {
  readonly heading: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
  /** Extra buttons in the header, left of Enlarge and Close. */
  readonly headerActions?: ReactNode;
  readonly className?: string;
  /** The `localStorage` key of the width that the viewer chose. Panels that share a key share a width. */
  readonly storageKey?: string;
  readonly minWidth?: number;
  /** The width in px before a resize. Without it, the CSS width (`26rem`) applies. */
  readonly defaultWidth?: number;
}

const DEFAULT_STORAGE_KEY = "kitshn.panel.width";
const DEFAULT_MIN_WIDTH = 320;
/** The CSS default `26rem` at a 16px root font size. Only `aria-valuenow` uses it, before the first resize. */
const CSS_DEFAULT_WIDTH = 416;
/** The panel keeps a 12px gap on each side of its container. */
const GUTTER = 24;
const STEP = 24;
const BIG_STEP = 80;

function readWidth(key: string, minWidth: number): number | null {
  try {
    const stored = Number(localStorage.getItem(key) ?? Number.NaN);
    return Number.isFinite(stored) && stored > 0 ? Math.max(minWidth, stored) : null;
  } catch {
    return null;
  }
}

function writeWidth(key: string, width: number | null) {
  try {
    if (width === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(width));
  } catch {
    // Private mode or blocked storage: the width lasts until the panel closes.
  }
}

function maxWidthOf(panel: HTMLElement | null, minWidth: number) {
  const container = panel?.parentElement?.clientWidth || window.innerWidth;
  return Math.max(minWidth, container - GUTTER);
}

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
}

/**
 * A non-modal panel that floats over the map, with Enlarge and Close. Escape closes it. The left edge resizes it
 * (drag, or the arrow keys on the focused edge), and the width persists in `localStorage`.
 */
export function OverlayPanel({
  heading,
  onClose,
  children,
  headerActions,
  className,
  storageKey = DEFAULT_STORAGE_KEY,
  minWidth = DEFAULT_MIN_WIDTH,
  defaultWidth,
}: OverlayPanelProps) {
  const [enlarged, setEnlarged] = useState(false);
  const [width, setWidth] = useState(() => readWidth(storageKey, minWidth) ?? defaultWidth ?? null);
  const [maxWidth, setMaxWidth] = useState(minWidth);
  const [drag, setDrag] = useState<Drag | null>(null);
  const headingId = useId();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => ref.current?.focus(), []);
  useEffect(() => {
    const measure = () => setMaxWidth(maxWidthOf(ref.current, minWidth));
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [minWidth]);

  const clamp = (next: number) =>
    Math.round(Math.min(maxWidthOf(ref.current, minWidth), Math.max(minWidth, next)));
  const commit = (next: number) => {
    setWidth(next);
    writeWidth(storageKey, next);
  };
  const reset = () => {
    setWidth(defaultWidth ?? null);
    writeWidth(storageKey, null);
  };
  // The panel is anchored on the right, so a move to the left widens it.
  const dragWidth = (current: Drag, clientX: number) => clamp(current.startWidth + current.startX - clientX);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !ref.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: ref.current.getBoundingClientRect().width,
    });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointerId === event.pointerId) setWidth(dragWidth(drag, event.clientX));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointerId !== event.pointerId) return;
    commit(dragWidth(drag, event.clientX));
    setDrag(null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? BIG_STEP : STEP;
    const current = width ?? ref.current?.getBoundingClientRect().width ?? CSS_DEFAULT_WIDTH;
    if (event.key === "ArrowLeft") commit(clamp(current + step));
    else if (event.key === "ArrowRight") commit(clamp(current - step));
    else if (event.key === "Home") reset();
    else return;
    event.preventDefault();
  };

  return (
    <section
      ref={ref}
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      tabIndex={-1}
      className={cx("overlay", enlarged && "enlarged", className)}
      style={width !== null ? ({ "--overlay-width": `${width}px` } as CSSProperties) : undefined}
      data-resizing={drag ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      {!enlarged && (
        <div
          className="overlay-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          aria-valuenow={width ?? CSS_DEFAULT_WIDTH}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={reset}
          onKeyDown={onKeyDown}
        />
      )}
      <header className="panel-head">
        <h2 id={headingId}>{heading}</h2>
        {headerActions}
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
