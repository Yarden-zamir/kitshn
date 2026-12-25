// The one decision screen: the request page, the Inbox and a pending move on the map all show a request through it.
// Top to bottom: who asks, one sentence, pills, what must be read, and Details. The bar with the buttons never scrolls.
import { compareLink, type Verifier } from "@kitshn/core/client";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { WHOLE, merged, type Must } from "./consequences.ts";
import "./decision.css";

/** Buttons that just appeared rest this long, so the second of two quick taps never lands on something new. */
export const SETTLE_MS = 500;
/** The changes that show before the rest folds into Details. */
const SHOWN = 3;

export type PillTone = "plain" | "green" | "coral" | "warning" | "info" | "violet";

export function Pill(props: {
  readonly icon: IconName;
  readonly tone?: PillTone;
  readonly children: ReactNode;
  /** Opens what the pill names. */
  readonly open?: (() => void) | null;
}) {
  const { icon, tone, children, open } = props;
  const inner = (
    <>
      <Icon name={icon} />
      <span>{children}</span>
    </>
  );
  const className = cx("pill", tone ?? "plain");
  return open ? (
    <button type="button" className={cx(className, "ask-entity-link")} onClick={open}>
      {inner}
    </button>
  ) : (
    <span className={className}>{inner}</span>
  );
}

const WHO_KIND: Record<Verifier, IconName> = {
  everyone: "globe",
  oauth: "bot",
  person: "person",
  proxy_token: "key",
  place: "machine",
  repo: "branch",
  token: "key",
};

export interface DecisionAction {
  readonly label: ReactNode;
  readonly variant?: "default" | "primary" | "danger";
  readonly run: () => void;
  readonly disabled?: boolean;
  /** Waits until everything in `musts` was on screen. */
  readonly needsReading?: boolean;
}

export interface DecisionProps {
  /** A screen that follows another one: its buttons rest first, and focus moves to its sentence. */
  readonly arriving?: boolean;
  readonly who: {
    readonly id: string;
    readonly name: ReactNode;
    readonly verifier?: Verifier | null;
    readonly from?: ReactNode;
    readonly open?: (() => void) | null;
  };
  /** Goes back to where the person came from, without a decision. */
  readonly onClose?: (() => void) | undefined;
  readonly title: ReactNode;
  /** Why the caller asks, in its own words. */
  readonly why?: string | null;
  readonly pills: ReactNode;
  readonly musts?: readonly Must[];
  readonly changes?: readonly string[];
  readonly children?: ReactNode;
  readonly details?: ReactNode;
  readonly detailsLabel?: string;
  /** How long the approval counts: text, or the strip that picks it. null: nothing to approve here. */
  readonly counts: ReactNode;
  /** What Approve asks for on top, such as a passkey. */
  readonly proof?: ReactNode;
  /** Of the people whose approval the request needs. */
  readonly progress?: { readonly done: number; readonly total: number };
  /** Why Approve cannot work yet. Details open on it. */
  readonly blocked?: string | null;
  /** Why this person can never approve it. The bar then has no Approve, and nothing to read first. */
  readonly cannotApprove?: string | undefined;
  readonly notice?: ReactNode;
  readonly actions: readonly DecisionAction[];
  /** Takes the place of the buttons: sent, decided, expired or changed. `key` names the state. */
  readonly outcome?: {
    readonly key: string;
    readonly content: ReactNode;
    readonly actions?: ReactNode;
  } | null;
}

/** A line in pieces that fit on any screen, so a long command is not read at its first word. */
/** Only in a line of kitshn. A command is whatever the caller sends. */
const linkOf = ({ mono }: Must, line: string) => (mono ? null : compareLink(line));
const piecesOf = (must: Must, line: string) => {
  if (must.render) return [line];
  const link = linkOf(must, line);
  return [...((link?.words ?? line).match(/[^\n]{1,80}\n?|\n/gu) ?? []), ...(link ? [link.url] : [])];
};
const pieceId = (must: Must, line: number, at: number, piece: string) =>
  JSON.stringify([must.title, line, at, piece]);
/** The lower edge of the box, so nobody approves while a box seems to go on below. */
const endOf = (must: Must) => JSON.stringify([must.title, "end"]);
function MustLine({ must, index }: { readonly must: Must; readonly index: number }) {
  const line = must.lines[index]!;
  const url = linkOf(must, line)?.url;
  return piecesOf(must, line).map((piece, at) => (
    <span key={at} data-must={pieceId(must, index, at, piece)}>
      {must.render ? (
        must.render(piece)
      ) : piece === url ? (
        <a href={url} target="_blank" rel="noreferrer">
          Compare on GitHub
        </a>
      ) : (
        piece
      )}
    </span>
  ));
}

/** What shows of the box that scrolls. */
const visibleRoom = (box: HTMLElement | null) => {
  const rect = box?.getBoundingClientRect();
  const top = Math.max(rect?.top ?? 0, 0);
  const bottom = Math.min(rect?.bottom ?? 0, window.innerHeight);
  return { top, bottom, height: bottom - top };
};

/**
 * Whether all of `musts` was on screen, in whatever box scrolls. Nothing else counts as read: not what a hidden tab
 * holds, nor what a jump to the end skips.
 */
function useReading(body: RefObject<HTMLElement | null>, musts: readonly Must[]) {
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  /** The first report tells whether it fits. Until then Approve is off, and the bar does not say that it does not fit. */
  const [measured, setMeasured] = useState(false);
  /** The pieces that are taller than the screen and filled it once. */
  const filled = useRef(new Set<string>());
  const all = musts.flatMap((must) => [
    ...must.lines.flatMap((line, index) =>
      piecesOf(must, line).map((piece, at) => pieceId(must, index, at, piece)),
    ),
    endOf(must),
  ]);
  const idOf = (target: Element) => (target as HTMLElement).dataset["must"]!;
  const targets = () => [...(body.current?.querySelectorAll("[data-must]") ?? [])];
  useLayoutEffect(() => {
    if (all.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const shown = entries
          .filter((entry) => entry.intersectionRatio >= WHOLE)
          .map((entry) => entry.target);
        shown.forEach((target) => observer.unobserve(target));
        setSeen((before) => new Set([...before, ...shown.map(idOf)]));
        setMeasured(true);
      },
      { threshold: WHOLE },
    );
    targets().forEach((target) => observer.observe(target));
    // On a small or enlarged screen a piece can be taller than what shows, so it is never whole on it. It is read once
    // it filled the screen and its end was on it.
    const scrolled = () => {
      const room = visibleRoom(body.current);
      const read = targets().filter((target) => {
        const { top, bottom } = target.getBoundingClientRect();
        if (room.height <= 0 || bottom - top <= room.height) return false;
        const shows = Math.min(bottom, room.bottom) - Math.max(top, room.top);
        if (shows >= WHOLE * room.height) filled.current.add(idOf(target));
        return filled.current.has(idOf(target)) && bottom > room.top && bottom <= room.bottom + 1;
      });
      if (read.length > 0) setSeen((before) => new Set([...before, ...read.map(idOf)]));
    };
    const quiet = { capture: true, passive: true } as const;
    document.addEventListener("scroll", scrolled, quiet);
    window.addEventListener("resize", scrolled);
    return () => {
      observer.disconnect();
      document.removeEventListener("scroll", scrolled, quiet);
      window.removeEventListener("resize", scrolled);
    };
  }, [all.join()]);
  return {
    unread: all.some((id) => !seen.has(id)),
    measured,
    readOn: () => {
      const next = targets().find((target) => !seen.has(idOf(target)));
      if (!next) return;
      // An edge is one pixel high. At the rim of the screen, rounding would hide it.
      const edge = next.classList.contains("must-end");
      next.scrollIntoView({ block: edge ? "center" : filled.current.has(idOf(next)) ? "end" : "start" });
    },
  };
}

/** False for a moment after `offer` changes, so a tap meant for the last one does nothing. */
function useSettled(offer: string, arriving: boolean) {
  const [last, setLast] = useState({ offer, settled: !arriving });
  // An offer that comes back is new too.
  if (last.offer !== offer) setLast({ offer, settled: false });
  const settled = last.offer === offer && last.settled;
  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(() => setLast({ offer, settled: true }), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [offer, settled]);
  return settled;
}

export function Decision(props: DecisionProps) {
  const { arriving = false, who, title, pills, details, blocked, cannotApprove, outcome, progress } = props;
  const musts = merged(props.musts ?? []);
  const changes = props.changes ?? [];
  const body = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(Boolean(blocked));
  const { unread, measured, readOn } = useReading(body, musts);
  const showUnread = unread && measured && !cannotApprove;

  const offer = outcome?.key ?? "decide";
  const rested = useSettled(offer, arriving);
  // Approve turns on once all is read. Deny never waits for that.
  const readRested = useSettled(showUnread ? "read" : "decide", false);
  const shown = useRef(offer);
  useEffect(() => {
    if (arriving) heading.current?.focus({ preventScroll: true });
  }, [arriving]);
  useEffect(() => {
    // The pressed button is gone, so focus follows what replaced it.
    if (outcome && shown.current !== offer) result.current?.focus({ preventScroll: true });
    shown.current = offer;
  }, [offer]);
  useEffect(() => {
    if (blocked) setDetailsOpen(true);
  }, [Boolean(blocked)]);

  const actions = cannotApprove ? props.actions.filter((action) => !action.needsReading) : props.actions;
  // It stays after your own approval, while the request waits for the others.
  const shared = progress && progress.total > 1 ? progress : null;
  const lines = musts
    .filter((must) => must.tone === "coral")
    .reduce((sum, must) => sum + must.lines.length, 0);
  return (
    <section className="decision" aria-label="Request">
      <div
        ref={body}
        className="decision-body"
        // Keyboards scroll it.
        tabIndex={0}
        role="region"
        aria-label="What you decide"
      >
        <div className="decision-who">
          <Portrait id={who.id} kind={who.verifier ? WHO_KIND[who.verifier] : "person"} size={40} />
          <div>
            {who.open ? (
              <button type="button" className="ask-entity-link" onClick={who.open}>
                {who.name}
              </button>
            ) : (
              <strong>{who.name}</strong>
            )}
            <small className="muted">{who.from ?? "asks"}</small>
          </div>
          {props.onClose && (
            <button type="button" className="decision-close" aria-label="Close" onClick={props.onClose}>
              <Icon name="x" />
            </button>
          )}
        </div>
        <h2 ref={heading} tabIndex={-1} className="decision-title">
          {title}
        </h2>
        {props.why && (
          <blockquote className="decision-why" aria-label="Reason of the caller">
            <bdi>{props.why}</bdi>
          </blockquote>
        )}
        <div className="decision-pills">{pills}</div>
        {musts.map((must) => (
          <section key={must.title} className={cx("must", must.tone)} aria-label={must.title}>
            <h3>
              <Icon name={must.icon} />
              {must.title}
            </h3>
            {must.mono ? (
              <pre className="mono">
                {must.lines.map((_, index) => (
                  <MustLine key={index} must={must} index={index} />
                ))}
              </pre>
            ) : (
              <ul className={cx(must.render && "whole")}>
                {must.lines.map((line, index) => (
                  <li key={line}>
                    <MustLine must={must} index={index} />
                  </li>
                ))}
              </ul>
            )}
            <span className="must-end" data-must={endOf(must)} />
          </section>
        ))}
        {props.children}
        {changes.length > 0 && (
          <ul className="decision-changes" aria-label="What changes">
            {changes.slice(0, SHOWN).map((line) => (
              <li key={line}>{line}</li>
            ))}
            {changes.length > SHOWN && (
              <li>
                <button type="button" className="decision-more" onClick={() => setDetailsOpen(true)}>
                  {changes.length - SHOWN} more in Details
                </button>
              </li>
            )}
          </ul>
        )}
        {details && (
          <details
            className="decision-details"
            open={detailsOpen}
            onToggle={(event) => {
              if (event.target === event.currentTarget) setDetailsOpen(event.currentTarget.open);
            }}
          >
            <summary>{props.detailsLabel ?? "Details"}</summary>
            <div className="decision-more-body">
              {changes.length > SHOWN && (
                <ul className="decision-changes" aria-label="All changes">
                  {changes.slice(SHOWN).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
              {details}
            </div>
          </details>
        )}
      </div>
      <div className="decision-bar" role="group" aria-label="Your decision">
        <div className="decision-notices" aria-live="polite">
          {props.notice}
        </div>
        {outcome ? (
          <>
            <div ref={result} className="decision-outcome" role="status" tabIndex={-1}>
              {outcome.content}
            </div>
            {outcome.actions && (
              <fieldset className="decision-actions" disabled={!rested}>
                {outcome.actions}
              </fieldset>
            )}
          </>
        ) : (
          <>
            {showUnread && (
              <div className="decision-unread" role="note">
                <span>
                  {lines > 1
                    ? `${lines} lines that you cannot take back do not fit here. Read them all to approve.`
                    : "This does not fit here. Read it all to approve."}
                </span>
                <Button size="sm" onClick={readOn}>
                  Read on
                  <Icon name="down" />
                </Button>
              </div>
            )}
            {(cannotApprove ?? blocked) && (
              <p className="decision-unread" role="note">
                {cannotApprove ?? blocked}
              </p>
            )}
            {(props.counts !== null || shared) && (
              <div className="decision-counts">
                {props.counts !== null && (
                  <>
                    <span>Approval counts</span>
                    {props.counts}
                    {props.proof}
                  </>
                )}
                {shared && (
                  <Tag tone="info">
                    {shared.done} of {shared.total} approved
                  </Tag>
                )}
              </div>
            )}
            <div className="decision-actions">
              {actions.map((action, index) => (
                <Button
                  key={index}
                  variant={action.variant ?? "default"}
                  disabled={
                    !rested ||
                    action.disabled === true ||
                    (action.needsReading === true && (unread || !readRested))
                  }
                  onClick={action.run}
                >
                  {action.label}
                </Button>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/** The request that this screen was for is gone. The next one waits for a tap of its own. */
export function Gone({ text, actions }: { readonly text: string; readonly actions?: ReactNode }) {
  return (
    <div className="decision-gone">
      <p role="status">{text}</p>
      {actions && <div className="decision-actions">{actions}</div>}
    </div>
  );
}
