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

interface Place {
  seen: boolean;
  readonly run: (on: boolean) => void;
}
/** Those that run, and those that somebody sees and that wait for one of them to go. */
const running: Place[] = [];
const waiting: Place[] = [];
const without = (all: Place[], place: Place) => {
  const at = all.indexOf(place);
  if (at !== -1) all.splice(at, 1);
};
function fill(): void {
  if (document.visibilityState === "hidden") return;
  while (waiting.length > 0) {
    if (running.length >= MOST_LIVE) {
      // One that nobody sees stays only while no other one needs its place, so scrolling back shows it at once.
      const gone = running.find(({ seen }) => !seen);
      if (gone === undefined) return;
      without(running, gone);
      gone.run(false);
    }
    const next = waiting.shift()!;
    running.push(next);
    next.run(true);
  }
}

/** Whether the page of this element may run now. */
function useTurn(live: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!live) return;
    const place: Place = { seen: false, run: setOn };
    let settle: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver((entries) => {
      const seen = entries.at(-1)!.isIntersecting;
      if (seen === place.seen) return;
      place.seen = seen;
      clearTimeout(settle);
      if (!seen) without(waiting, place);
      else if (!running.includes(place))
        settle = setTimeout(() => {
          waiting.push(place);
          fill();
        }, SETTLE_MS);
      fill();
    });
    observer.observe(box.current!);
    document.addEventListener("visibilitychange", fill);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", fill);
      clearTimeout(settle);
      without(waiting, place);
      without(running, place);
      setOn(false);
      fill();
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
  return (
    <div ref={box} className={cx("card-preview", className)} inert>
      {on && src !== null ? (
        <div className="site-frame tile">
          <SitePage src={src} title={title} />
        </div>
      ) : (
        about?.ogImage != null && <OgImage className="card-preview-image" src={about.ogImage} />
      )}
    </div>
  );
}
