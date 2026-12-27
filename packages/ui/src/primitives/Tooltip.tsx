import { cloneElement, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import "./tooltip.css";

export const TOOLTIP_DELAY_MS = 300;
const GAP = 6;
/** The `.tip` max width (16rem) and the gutter that keeps it inside the viewport. */
const TIP_MAX = 256;
const EDGE = 8;

type Place = { readonly x: number; readonly y: number; readonly below: boolean };

export interface TooltipProps {
  /** One short sentence. Never the only place for required information. */
  readonly content: string;
  readonly children: ReactElement<{ "aria-describedby"?: string }>;
}

/**
 * A portal tooltip, so overflow never clips it: 300 ms after hover, at once on keyboard focus. The text stays
 * in the DOM (hidden) so `aria-describedby` always resolves.
 */
export function Tooltip({ content, children }: TooltipProps) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [place, setPlace] = useState<Place | null>(null);

  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = () => {
    cancel();
    // The wrapped element, not the wrapper: an absolute child (a resize knob) sits outside the wrapper box.
    const element = anchor.current?.firstElementChild ?? anchor.current;
    const rect = element?.getBoundingClientRect();
    if (!rect) return;
    const below = rect.top < 48;
    // Known limit: it clamps for the widest tip, so a short tip near an edge sits a little off its anchor.
    const half = Math.min(TIP_MAX, window.innerWidth - 2 * EDGE) / 2;
    const x = Math.min(Math.max(rect.left + rect.width / 2, EDGE + half), window.innerWidth - EDGE - half);
    setPlace({ x, y: below ? rect.bottom + GAP : rect.top - GAP, below });
  };
  const hide = () => {
    cancel();
    setPlace(null);
  };
  useEffect(() => cancel, []);

  return (
    <>
      <span
        ref={anchor}
        className="tip-anchor"
        onPointerEnter={() => {
          cancel();
          timer.current = setTimeout(show, TOOLTIP_DELAY_MS);
        }}
        onPointerLeave={hide}
        onFocus={show}
        onBlur={hide}
        onKeyDown={(event) => {
          if (event.key === "Escape") hide();
        }}
      >
        {cloneElement(children, { "aria-describedby": id })}
      </span>
      {place === null ? (
        <span id={id} role="tooltip" hidden>
          {content}
        </span>
      ) : (
        createPortal(
          <div
            id={id}
            role="tooltip"
            className="tip"
            style={{
              left: place.x,
              top: place.y,
              transform: `translate(-50%, ${place.below ? "0" : "-100%"})`,
            }}
          >
            {content}
          </div>,
          // A modal dialog lies above everything outside it.
          anchor.current?.closest("dialog") ?? document.body,
        )
      )}
    </>
  );
}
