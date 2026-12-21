// The one decision screen: the request page, the Inbox and a pending move on the map all show a request through it.
// Top to bottom: who asks, one sentence, pills, what must be read, and Details. The bar with the buttons never scrolls.
import type { Verifier } from "@kitshn/core/client";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { Must } from "./consequences.ts";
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
  readonly notice?: ReactNode;
  /** What the person must enter before an action works. */
  readonly field?: ReactNode;
  readonly actions: readonly DecisionAction[];
  /** Takes the place of the buttons: sent, decided, expired or changed. `key` names the state. */
  readonly outcome?: {
    readonly key: string;
    readonly content: ReactNode;
    readonly actions?: ReactNode;
  } | null;
}

export function Decision(props: DecisionProps) {
  const { arriving = false, who, title, pills, details, blocked, outcome, progress } = props;
  const musts = props.musts ?? [];
  const changes = props.changes ?? [];
  const body = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLDivElement>(null);
  const mustEnd = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const [read, setRead] = useState(musts.length === 0);
  const [scrolls, setScrolls] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(Boolean(blocked));
  const unread = musts.length > 0 && !read;

  const measure = () => {
    const box = body.current;
    if (!box) return;
    setScrolls(box.scrollHeight > box.clientHeight + 1);
    const end = mustEnd.current?.getBoundingClientRect().bottom ?? 0;
    // The notice goes once all is read, and the text gets its place.
    const room = note.current?.offsetHeight ?? 0;
    const all = end <= Math.min(box.getBoundingClientRect().bottom, window.innerHeight) + room + 1;
    if (all) setRead(true);
    return all;
  };
  // Another pick, such as a machine with less protection, can add lines: they must be read too.
  const mustKey = JSON.stringify(musts);
  useLayoutEffect(() => {
    if (read && musts.length > 0) {
      setRead(false);
      body.current?.scrollTo({ top: 0 });
    }
    // It fits from the first paint, so these buttons replace nothing.
    if (measure()) setSettled((now) => (now === "read" ? "decide" : now));
    // On a very small screen the page around the text scrolls too.
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (body.current) for (const box of [body.current, ...body.current.children]) observer?.observe(box);
    return () => {
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [mustKey]);

  // What the bar offers. Each new offer rests, so a tap meant for the last one does nothing.
  const offer = outcome?.key ?? (unread ? "read" : "decide");
  const [settled, setSettled] = useState(arriving ? "" : offer);
  const shown = useRef(offer);
  useEffect(() => {
    if (settled === offer) return;
    const timer = setTimeout(() => setSettled(offer), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [offer, settled]);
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
  const resting = settled !== offer;

  const lines = musts
    .filter((must) => must.tone === "coral")
    .reduce((sum, must) => sum + must.lines.length, 0);
  return (
    <section className="decision" aria-label="Request">
      <div
        ref={body}
        className="decision-body"
        {...(scrolls && { tabIndex: 0, role: "region", "aria-label": "What you decide" })}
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
        <div className="decision-pills">{pills}</div>
        {musts.map((must, index) => (
          <section
            key={must.title}
            ref={index === musts.length - 1 ? mustEnd : undefined}
            className={cx("must", must.tone)}
            aria-label={must.title}
          >
            <h3>
              <Icon name={must.icon} />
              {must.title}
            </h3>
            {must.mono ? (
              <pre className="mono">{must.lines.join("\n")}</pre>
            ) : (
              <ul>
                {must.lines.map((line) => (
                  <li key={line} data-must>
                    {line}
                  </li>
                ))}
              </ul>
            )}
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
              <fieldset className="decision-actions" disabled={resting}>
                {outcome.actions}
              </fieldset>
            )}
          </>
        ) : (
          <>
            {unread && (
              <div ref={note} className="decision-unread" role="note">
                <span>
                  {lines > 1
                    ? `${lines} lines that you cannot take back do not fit here. Read them all to approve.`
                    : "This does not fit here. Read it all to approve."}
                </span>
                <Button
                  size="sm"
                  onClick={() => {
                    body.current?.scrollIntoView({ block: "nearest" });
                    body.current?.scrollBy({ top: body.current.clientHeight * 0.8 });
                  }}
                >
                  Read on
                  <Icon name="down" />
                </Button>
              </div>
            )}
            {blocked && (
              <p className="decision-unread" role="note">
                {blocked}
              </p>
            )}
            {props.counts !== null && (
              <div className="decision-counts">
                <span>Approval counts</span>
                {props.counts}
                {props.proof}
                {progress && progress.total > 1 && (
                  <Tag tone="info">
                    {progress.done} of {progress.total} approved
                  </Tag>
                )}
              </div>
            )}
            {props.field}
            <div className="decision-actions">
              {props.actions.map((action, index) => (
                <Button
                  key={index}
                  variant={action.variant ?? "default"}
                  disabled={resting || action.disabled === true || (action.needsReading === true && unread)}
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
