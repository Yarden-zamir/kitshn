// The website of a card as a picture, for every view: nobody can press, focus or download anything in it. The page itself
// runs only while somebody can see it, and only a few run at once.
import type { ViewCard, ViewPage } from "@kitshn/core/client";
import { useEffect, useRef, useState } from "react";
import { cx } from "../primitives/cx.ts";
import { frameSrc } from "./display.ts";
import { OgImage, SitePage } from "./SitePreview.tsx";

/** More pages than this at once make a phone slow. */
export const MOST_LIVE = 6;
/** Whoever scrolls past sees it for less than this, so nothing loads for them. */
const SETTLE_MS = 300;

/** One that is out of sight for this long gives its memory back. Before that, scrolling back shows it at once. */
const AWAY_MS = 10_000;

/** A website that starts can hold up a slow phone for a moment, so none does while something scrolls. */
const REST_MS = 200;
let scrolled = -REST_MS;
document.addEventListener("scroll", () => (scrolled = performance.now()), { capture: true, passive: true });

interface Place {
  seen: boolean;
  readonly run: (on: boolean) => void;
}
/** Those that run, and those that somebody sees and that wait for one of them to go. */
const running = new Set<Place>();
const waiting = new Set<Place>();
let soon: ReturnType<typeof setTimeout> | undefined;
const stop = (place: Place) => {
  if (running.delete(place)) place.run(false);
};
/** Once for all that came and went in one scroll. */
const share = (after = 0) => {
  soon ??= setTimeout(() => {
    soon = undefined;
    if (document.visibilityState === "hidden" || waiting.size === 0) return;
    const rest = scrolled + REST_MS - performance.now();
    if (rest > 0) return share(rest);
    for (const next of waiting) {
      if (running.size >= MOST_LIVE) {
        const gone = [...running].find(({ seen }) => !seen);
        if (gone === undefined) return;
        stop(gone);
      }
      waiting.delete(next);
      running.add(next);
      next.run(true);
    }
  }, after);
};
const onVisible = () => share();

/** Whether the page of this element may run now. */
function useTurn(live: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!live) return;
    const place: Place = { seen: false, run: setOn };
    let next: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver((entries) => {
      const seen = entries.at(-1)!.isIntersecting;
      if (seen === place.seen) return;
      place.seen = seen;
      clearTimeout(next);
      waiting.delete(place);
      next = setTimeout(
        () => {
          if (!seen) stop(place);
          else if (!running.has(place)) waiting.add(place);
          share();
        },
        seen ? SETTLE_MS : AWAY_MS,
      );
      share();
    });
    observer.observe(box.current!);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(next);
      waiting.delete(place);
      stop(place);
      share();
    };
  }, [live]);
  return { box, on: on && live };
}

export interface CardPreviewProps {
  /** `preview` of the card. */
  readonly shows: NonNullable<ViewCard["preview"]>;
  readonly page: ViewPage;
  readonly title: string;
  readonly className?: string;
}
export function CardPreview({ shows, page: { address, about }, title, className }: CardPreviewProps) {
  const src = shows === "live" ? frameSrc(address, about) : null;
  const { box, on } = useTurn(src !== null);
  const [loaded, setLoaded] = useState(false);
  if (loaded && !on) setLoaded(false);
  const picture = about?.ogImage ?? null;
  return (
    <div ref={box} className={cx("card-preview", className)} aria-hidden="true">
      {!loaded &&
        (picture === null ? (
          <span className="card-preview-wait">Loading…</span>
        ) : (
          <OgImage
            className="card-preview-image"
            src={picture}
            instead={<span className="card-preview-wait">The picture did not load.</span>}
          />
        ))}
      {on && src !== null && (
        <div className={cx("site-frame tile", !loaded && "waits")}>
          <SitePage src={src} title={title} onLoad={() => setLoaded(true)} onStop={() => setLoaded(true)} />
        </div>
      )}
    </div>
  );
}
