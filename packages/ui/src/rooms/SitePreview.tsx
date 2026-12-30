// A card's site, live in a frame or as its social preview. The frame sits under a click shield, so a click opens the
// card, a drag moves the tile and a pinch zooms the map; a double-click (or Interact) hands the pointer to the site.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag } from "../primitives/Tag.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { refusesFrame } from "./display.ts";
import type { SiteMeta } from "./site-meta.ts";
import { useHold } from "../lib/reload.ts";

/** What a framed site may do: run, keep its own login and open new tabs, but never navigate the kitshn window. */
const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox";
/**
 * A locked frame never downloads: a file address or a script must not start a download that the viewer did not ask
 * for. Limit: a browser reads `sandbox` when the frame navigates, so a page that was loaded locked downloads only
 * after its next navigation. Revisit (reload the frame on unlock) when a framed app needs downloads at once.
 */
const SANDBOX_UNLOCKED = `${SANDBOX} allow-downloads`;
export const UNLOCK_TIP = "Double-click to use the site here";

const LOOK_MS = 200;
/**
 * Whether this website runs. Its page can call `focus()` by itself, in Firefox at any time and in Chromium while somebody
 * drags. Then what they type goes to the website, and neither `inert` nor a permissions policy stops that. So a locked one
 * that takes the focus ends, and the focus goes back. Whoever unlocks it starts it again.
 */
function useKeepsOff(root: ShadowRoot | null, unlocked: boolean): boolean {
  const [took, setTook] = useState(false);
  if (took && unlocked) setTook(false);
  useEffect(() => {
    if (root === null || unlocked || took) return;
    // Somebody just worked in it.
    if (document.activeElement === root.host) (root.activeElement as HTMLElement | null)?.blur();
    let before = document.activeElement;
    const look = () => {
      if (document.activeElement !== root.host) {
        before = document.activeElement;
        return;
      }
      flushSync(() => setTook(true));
      if (before instanceof HTMLElement) before.focus({ preventScroll: true });
    };
    window.addEventListener("focusin", look);
    window.addEventListener("blur", look);
    // No event says so where the focus was in another frame, such as the page of a view.
    const timer = setInterval(look, LOOK_MS);
    return () => {
      window.removeEventListener("focusin", look);
      window.removeEventListener("blur", look);
      clearInterval(timer);
    };
  }, [root, unlocked, took]);
  return !took;
}

/**
 * The website itself. Locked, nobody can press anything in it, it does not keep the focus, and it downloads nothing.
 *
 * It stands in a shadow tree, because the page of a view that a card brings can reach each other frame of the tab
 * (`top.frames`). This person is signed in to this website, and a view must not send it anything.
 */
export function SitePage({
  src,
  title,
  unlocked = false,
  onLoad,
  onStop,
}: {
  readonly src: string;
  readonly title: string;
  readonly unlocked?: boolean;
  readonly onLoad?: (() => void) | undefined;
  /** It took the keyboard and says so, perhaps before it loaded. */
  readonly onStop?: () => void;
}) {
  const [root, setRoot] = useState<ShadowRoot | null>(null);
  const host = useCallback((element: HTMLElement | null) => {
    if (element) setRoot(element.shadowRoot ?? element.attachShadow({ mode: "open" }));
  }, []);
  const runs = useKeepsOff(root, unlocked);
  useEffect(() => {
    if (!runs) onStop?.();
  }, [runs]);
  const page = runs ? (
    <iframe
      src={src}
      style={{ display: "block", width: "100%", height: "100%", border: 0 }}
      onLoad={onLoad}
      // `aria-label`, not `title`: a native title shows as a browser tooltip (kitshn-ui skill).
      aria-label={`Live preview of ${title}`}
      sandbox={unlocked ? SANDBOX_UNLOCKED : SANDBOX}
      loading="lazy"
      referrerPolicy="strict-origin-when-cross-origin"
      tabIndex={unlocked ? 0 : -1}
    />
  ) : (
    <p style={{ margin: 0, padding: 24, font: "600 1.5rem sans-serif", color: "#19191b" }}>
      This website took the keyboard, so its preview stopped.
    </p>
  );
  return (
    // Not `inert`: then Firefox does not say that the focus is in here.
    <div ref={host} className="site-page">
      {root && createPortal(page, root)}
    </div>
  );
}

/** The social image of a site, or nothing when it fails to load. */
export function OgImage({
  src,
  className,
  instead = null,
}: {
  readonly src: string;
  readonly className: string;
  readonly instead?: ReactNode;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  if (broken === src) return instead;
  return (
    <img
      className={className}
      src={src}
      alt=""
      draggable={false}
      loading="lazy"
      decoding="async"
      // The image lives on another site: it must not learn which kitshn page shows it.
      referrerPolicy="no-referrer"
      onError={() => setBroken(src)}
    />
  );
}

export interface SiteSummaryProps {
  readonly meta: SiteMeta | null;
  readonly title: string;
  /** null: the address is no http(s) URL, so no `Open site ↗` link. */
  readonly openHref: string | null;
  /** Extra actions, such as `Try live` in the card panel. */
  readonly actions?: ReactNode;
}

/** The social preview card: image, title, description, why the site does not frame, and `Open site ↗`. */
export function SiteSummary({ meta, title, openHref, actions }: SiteSummaryProps) {
  const reason = meta !== null && !meta.frameable ? meta.frameReason : null;
  const refused = meta !== null && refusesFrame(meta);
  return (
    <div className="site-summary">
      {meta?.ogImage != null && <OgImage className="site-og" src={meta.ogImage} />}
      <div className="site-summary-text">
        <strong className="clip">{meta?.title ?? title}</strong>
        {meta?.description != null && <p className="site-desc">{meta.description}</p>}
        <div className="card-panel-row">
          {reason !== null && (
            <Tooltip content={reason}>
              <span tabIndex={0}>
                <Tag tone={refused ? "warning" : "stone"}>{refused ? "No frames" : "No preview"}</Tag>
              </span>
            </Tooltip>
          )}
          {openHref !== null && (
            <a className="btn sm" href={openHref} target="_blank" rel="noreferrer">
              Open site ↗
            </a>
          )}
          {actions}
        </div>
        {reason !== null && <p className="muted site-reason">{reason}</p>}
      </div>
    </div>
  );
}

export interface SiteFrameProps {
  readonly onAttempt?: (() => void) | undefined;
  readonly src: string;
  readonly title: string;
  /** `tile`: no toolbar, scaled to the tile body. `detail`: a toolbar with Interact. */
  readonly variant: "tile" | "detail";
  /** Toolbar actions after Interact (the card panel puts Refresh, Open and `Show summary` here). */
  readonly actions?: ReactNode;
}

/** The live frame with its click shield, the double-click unlock, and the `Esc · Done` pill that locks it again. */
export function SiteFrame({ src, title, variant, actions, onAttempt }: SiteFrameProps) {
  const [unlocked, setUnlocked] = useState(false);
  // The person works inside the framed site, where this page sees no touch and no draft.
  useHold(unlocked);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!unlocked) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setUnlocked(false);
    };
    // A press outside the preview locks it. A press inside the frame never reaches this document.
    const onDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) setUnlocked(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [unlocked]);

  const frame = (
    <div
      ref={variant === "tile" ? root : undefined}
      className={cx("site-frame", variant, unlocked && "unlocked")}
    >
      <SitePage src={src} title={title} unlocked={unlocked} onLoad={onAttempt} />
      {unlocked ? (
        <button
          type="button"
          className="site-done"
          aria-keyshortcuts="Escape"
          // The tile under the pill must not start a drag or open the card.
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            setUnlocked(false);
          }}
        >
          Esc · Done
        </button>
      ) : (
        <Tooltip content={UNLOCK_TIP}>
          <span
            className="site-shield"
            data-testid="site-shield"
            onDoubleClick={(event) => {
              // The map zooms on a double-click on empty canvas; this one belongs to the preview.
              event.stopPropagation();
              setUnlocked(true);
            }}
          />
        </Tooltip>
      )}
    </div>
  );
  if (variant === "tile") return frame;
  return (
    <div ref={root} className="site-preview">
      <div className="card-panel-row">
        <Button size="sm" pressed={unlocked} onClick={() => setUnlocked(!unlocked)}>
          {unlocked ? "Done" : "Interact"}
        </Button>
        {actions}
      </div>
      {frame}
    </div>
  );
}
