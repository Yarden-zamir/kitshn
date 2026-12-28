import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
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
  readonly headingIcon?: ReactNode;
  readonly heading: ReactNode;
  /** Buttons of the panel itself, left of Enlarge and Close. */
  readonly headerActions?: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
  /** A wider default width (44rem) for a panel with tables, such as an app or store card. A width that the viewer
   * dragged still wins. */
  readonly wide?: boolean;
  /** An extra class on the panel, for a panel that styles its own width or layout. */
  readonly className?: string;
  /** false hides the resize edge, for a panel that holds a fixed width for a while. Default true. */
  readonly resizable?: boolean;
  /** Hears each press of Enlarge, for a panel whose layout changes when it is enlarged. */
  readonly onEnlarge?: (enlarged: boolean) => void;
  /** false: the focus stays where it is, so somebody can go on to pick cards. Default true. */
  readonly takesFocus?: boolean;
  /** Where the focus goes when the panel closes. Default: to what opened it. */
  readonly returnTo?: () => HTMLElement | null;
}

const STORAGE_KEY = "kitshn.panel.width";
const MIN_WIDTH = 320;
/** The panel keeps a 12px gap on each side of its container. */
const GUTTER = 24;
const STEP = 24;
const BIG_STEP = 80;

function readWidth(): number | null {
  try {
    const stored = Number(localStorage.getItem(STORAGE_KEY) ?? Number.NaN);
    return Number.isFinite(stored) && stored > 0 ? Math.max(MIN_WIDTH, Math.round(stored)) : null;
  } catch {
    return null;
  }
}

function writeWidth(width: number | null) {
  try {
    if (width === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, String(width));
  } catch {
    // Private mode or blocked storage: the width lasts until the panel closes.
  }
}

function maxWidthOf(panel: HTMLElement | null) {
  // Fall back to `window.innerWidth` in test DOMs (happy-dom) where `clientWidth` is 0.
  const container = panel?.parentElement?.clientWidth || window.innerWidth;
  return Math.max(MIN_WIDTH, container - GUTTER);
}

function renderedWidthOf(panel: HTMLElement | null): number | null {
  const measured = panel?.getBoundingClientRect().width ?? 0;
  return measured > 0 ? Math.round(measured) : null;
}

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
  readonly previousWidth: number | null;
}

/**
 * A non-modal panel that floats over the map, with Enlarge and Close. Escape closes it. The left edge resizes it
 * (drag, or the arrow keys on the focused edge), and the width persists in `localStorage`.
 */
export function OverlayPanel({
  heading,
  headingIcon,
  headerActions,
  onClose,
  children,
  wide = false,
  className,
  resizable = true,
  onEnlarge,
  takesFocus = true,
  returnTo,
}: OverlayPanelProps) {
  const [enlarged, setEnlarged] = useState(false);
  const [width, setWidth] = useState<number | null>(() => readWidth());
  const [maxWidth, setMaxWidth] = useState(MIN_WIDTH);
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const headingId = useId();
  const ref = useRef<HTMLElement>(null);
  const nextFocus = useEffectEvent((opener: Element | null) => returnTo?.() ?? opener);
  // Before the first focus of the panel, and before its elements leave the page.
  useLayoutEffect(() => {
    const panel = ref.current;
    const opener = document.activeElement;
    return () => {
      if (!panel?.contains(document.activeElement)) return;
      const next = nextFocus(opener);
      if (next instanceof HTMLElement && next !== document.body) next.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (takesFocus) ref.current?.focus();
  }, [takesFocus]);
  useLayoutEffect(() => {
    const measure = () => {
      setMaxWidth(maxWidthOf(ref.current));
      setMeasuredWidth(renderedWidthOf(ref.current));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [width, enlarged]);

  const clamp = (next: number) => Math.round(Math.min(maxWidthOf(ref.current), Math.max(MIN_WIDTH, next)));
  const commit = (next: number) => {
    setWidth(next);
    writeWidth(next);
  };
  const reset = () => {
    setWidth(null);
    writeWidth(null);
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
      previousWidth: width,
    });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointerId !== event.pointerId) return;
    const next = dragWidth(drag, event.clientX);
    if (next !== Math.round(drag.startWidth) || width !== drag.previousWidth) setWidth(next);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointerId !== event.pointerId) return;
    const next = dragWidth(drag, event.clientX);
    if (next !== Math.round(drag.startWidth)) commit(next);
    else setWidth(drag.previousWidth);
    setDrag(null);
  };
  const onPointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointerId !== event.pointerId) return;
    setWidth(drag.previousWidth);
    setDrag(null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? BIG_STEP : STEP;
    const max = maxWidthOf(ref.current);
    const rendered = renderedWidthOf(ref.current);
    const current =
      rendered !== null ? Math.min(rendered, max) : width !== null ? Math.min(width, max) : MIN_WIDTH;
    if (event.key === "ArrowLeft") commit(clamp(current + step));
    else if (event.key === "ArrowRight") commit(clamp(current - step));
    else if (event.key === "Home") reset();
    else return;
    event.preventDefault();
  };

  const valueNow =
    width !== null
      ? Math.min(width, maxWidth)
      : measuredWidth !== null
        ? Math.min(measuredWidth, maxWidth)
        : undefined;

  return (
    <section
      ref={ref}
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      tabIndex={-1}
      className={cx("overlay", enlarged && "enlarged", wide && "wide", className)}
      style={width !== null ? ({ "--overlay-width": `${width}px` } as CSSProperties) : undefined}
      data-resizing={drag ? "true" : undefined}
      onKeyDown={(event) => {
        // Escape in a dialog, menu or portal over the panel closes that layer only.
        const inside =
          event.target instanceof Node &&
          event.currentTarget.contains(event.target) &&
          !(event.target instanceof Element && event.target.closest("dialog") !== null);
        if (event.key === "Escape" && inside && !event.defaultPrevented) onClose();
      }}
    >
      <header className="panel-head">
        {headingIcon}
        <h2 id={headingId}>{heading}</h2>
        {headerActions}
        <Button
          size="sm"
          pressed={enlarged}
          onClick={() => {
            setEnlarged(!enlarged);
            onEnlarge?.(!enlarged);
          }}
        >
          Enlarge
        </Button>
        <Button size="sm" icon aria-label="Close" onClick={onClose}>
          ✕
        </Button>
      </header>
      <div className="panel-body">{children}</div>
      {!enlarged && resizable && (
        <div
          className="overlay-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={maxWidth}
          aria-valuenow={valueNow}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onDoubleClick={reset}
          onKeyDown={onKeyDown}
        />
      )}
    </section>
  );
}
