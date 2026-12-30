// The one decision screen: the request page, the Inbox and a pending move on the map all show a request through it.
// Top to bottom: who asks, one sentence, pills, what must be read, and Details. The bar with the buttons never scrolls.
import { compareLink, type Verifier } from "@kitshn/core/client";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { FINAL, WHOLE, merged, type Must, type Row } from "./consequences.ts";
import "./decision.css";

/** Buttons that just appeared rest this long, so the second of two quick taps never lands on something new. */
export const SETTLE_MS = 500;
/** Several decisions stand below each other, and the box around them scrolls. */
export const Listed = createContext(false);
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
  view: "eye",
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
    /** One more line under the name, such as where an app is. */
    readonly about?: ReactNode;
    readonly open?: (() => void) | null;
  };
  /** Goes back to where the person came from, without a decision. */
  readonly onClose?: (() => void) | undefined;
  readonly title: ReactNode;
  /** What is true for all that it is about. */
  readonly lead?: string | null;
  /** Why the caller asks, in its own words. */
  readonly why?: string | null;
  /** Says who wrote `why`, where that can surprise. */
  readonly whyFrom?: string | null;
  readonly pills: ReactNode;
  readonly musts?: readonly Must[];
  readonly changes?: readonly string[];
  readonly children?: ReactNode;
  readonly details?: ReactNode;
  readonly detailsLabel?: string;
  /** How long the approval counts: text, or the strip that picks it. null: nothing to approve here, or the button says it. */
  readonly counts: ReactNode;
  readonly countsLabel?: string;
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
  /** Another way to answer, below the buttons. */
  readonly below?: ReactNode;
  /** Takes the place of the buttons: sent, decided, expired or changed. `key` names the state. */
  readonly outcome?: {
    readonly key: string;
    readonly content: ReactNode;
    readonly actions?: ReactNode;
  } | null;
}

/** A line in pieces that fit on any screen, also a small one at 200 % zoom, so nothing counts as read at its first word. */
/** Only in a line of kitshn. A command is whatever the caller sends. */
const linkOf = ({ mono }: Must, line: string) => (mono ? null : compareLink(line));
const piecesOf = (must: Must, line: string): string[] => {
  if (must.render) return [line];
  const button = must.buttons ? /^[^:]{1,20}:/.exec(line)?.[0] : undefined;
  if (button) return [button, ...piecesOf({ ...must, buttons: false }, line.slice(button.length))];
  const link = linkOf(must, line);
  return [...((link?.words ?? line).match(/[^\n]{1,20}\n?|\n/gu) ?? []), ...(link ? [link.url] : [])];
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
      ) : must.buttons && at === 0 ? (
        <strong>{piece}</strong>
      ) : (
        piece
      )}
    </span>
  ));
}

/** A text that Approve waits for, as a part of the title. */
export const TitleMust = ({ must }: { readonly must: Must }) => (
  <>
    <MustLine must={must} index={0} />
    <span data-must={endOf(must)} />
  </>
);

/** What a request is about, one short row for each thing. Approve waits for the rows, and not for what they open. */
const rowId = (must: Must, index: number, what: "name" | "news" | "command" | "cut" | "full", at = 0) =>
  JSON.stringify([must.title, index, what, at]);
/** The title of the rows says that nobody is asked again, so it counts as read too. */
const titleId = (must: Must) => JSON.stringify([must.title, "title"]);
/** Short enough for the smallest screen, as `piecesOf`. */
const cutUp = (text: string) => text.match(/[^\n]{1,20}\n?|\n/gu) ?? [];
/** A text of a row that Approve waits for, each piece on its own. */
const RowPieces = (props: {
  readonly must: Must;
  readonly index: number;
  readonly what: "name" | "news" | "full";
  readonly text: string;
}) =>
  cutUp(props.text).map((piece, at) => (
    <span key={at} data-must={rowId(props.must, props.index, props.what, at)}>
      {piece}
    </span>
  ));
/** The rows whose command does not fit into its three lines, by `rowId`. */
type Cuts = ReadonlySet<string>;
/** What a row runs, on three lines at most. It says so when that is not all of it, and Approve then waits for the rest. */
function CommandStart(props: {
  readonly text: string;
  readonly id: string;
  /** Its first lines, when that is not all of it. Who saw those did not see the whole command, also on a wider screen. */
  readonly cutId: string;
  readonly onCut: (id: string, cut: boolean) => void;
}) {
  const { text, id, cutId, onCut } = props;
  const lines = useRef<HTMLElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const element = lines.current!;
    const measure = () => {
      const now = element.scrollHeight > element.clientHeight + 1;
      setCut(now);
      onCut(id, now);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, id]);
  return (
    <span className="ask-row-command" data-must={cut ? cutId : id}>
      <code ref={lines}>{text}</code>
      {cut && <small>more</small>}
    </span>
  );
}

function RowText(props: {
  readonly must: Must;
  readonly index: number;
  readonly row: Row;
  readonly onCut: (id: string, cut: boolean) => void;
}) {
  const { must, index, onCut } = props;
  const { icon, name, kind, news, command } = props.row;
  return (
    <>
      <span className="ask-row-icon">
        <Icon name={icon} />
      </span>
      <span className="ask-row-text">
        <span className="ask-row-name">
          <bdi>
            <RowPieces must={must} index={index} what="name" text={name} />
          </bdi>
          {kind && <small>{kind}</small>}
          {news && (
            <Tag tone="info">
              <span>
                <RowPieces must={must} index={index} what="news" text={news} />
              </span>
            </Tag>
          )}
        </span>
        <span className="ask-row-short">
          <MustLine must={must} index={index} />
        </span>
        {command !== null && (
          <CommandStart
            text={command}
            id={rowId(must, index, "command")}
            cutId={rowId(must, index, "cut")}
            onCut={onCut}
          />
        )}
      </span>
    </>
  );
}

function Rows(props: {
  readonly must: Must;
  readonly rows: readonly Row[];
  readonly cuts: Cuts;
  readonly onCut: (id: string, cut: boolean) => void;
}) {
  const { must, rows, cuts, onCut } = props;
  return (
    <section className="ask-rows" aria-label={must.title}>
      <h3 data-must={titleId(must)}>
        {must.title}
        {must.note && <small className="muted">{must.note}</small>}
      </h3>
      <ul>
        {rows.map((row, index) => (
          <li key={index}>
            {row.more.length === 0 && !cuts.has(rowId(must, index, "command")) ? (
              <div className="ask-row">
                <RowText must={must} index={index} row={row} onCut={onCut} />
              </div>
            ) : (
              <details>
                <summary className="ask-row">
                  <RowText must={must} index={index} row={row} onCut={onCut} />
                  <Icon name="down" />
                </summary>
                {row.command !== null && cuts.has(rowId(must, index, "command")) && (
                  <pre className="mono">
                    <RowPieces must={must} index={index} what="full" text={row.command} />
                  </pre>
                )}
                <ul>
                  {row.more.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
      <span className="must-end" data-must={endOf(must)} />
    </section>
  );
}

/**
 * Whether all of `musts` was on screen, in whatever box scrolls. Nothing else counts as read: not what a hidden tab
 * holds, nor what a jump to the end skips.
 */
function useReading(body: RefObject<HTMLElement | null>, musts: readonly Must[], cuts: Cuts) {
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  /** The first report tells whether it fits. Until then Approve is off, and the bar does not say that it does not fit. */
  const [measured, setMeasured] = useState(false);
  const all = musts.flatMap((must) => [
    ...(must.rows ? [titleId(must)] : []),
    ...(must.rows ?? []).flatMap(({ name, news, command }, index) => {
      const ids = (what: "name" | "news" | "full", text: string | null) =>
        cutUp(text ?? "").map((_, at) => rowId(must, index, what, at));
      const start = rowId(must, index, "command");
      return [
        ...ids("name", name),
        ...ids("news", news),
        ...(command === null
          ? []
          : cuts.has(start)
            ? [rowId(must, index, "cut"), ...ids("full", command)]
            : [start]),
      ];
    }),
    ...must.lines.flatMap((line, index) =>
      piecesOf(must, line).map((piece, at) => pieceId(must, index, at, piece)),
    ),
    endOf(must),
  ]);
  const idOf = (target: Element) => (target as HTMLElement).dataset["must"]!;
  const waits = new Set(all.filter((id) => !seen.has(id)));
  const targets = () => [...(body.current?.querySelectorAll("[data-must]") ?? [])];
  useLayoutEffect(() => {
    if (all.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const shown = entries
          .filter((entry) => entry.intersectionRatio >= WHOLE)
          .map((entry) => entry.target);
        // It does not fit, so the bar grows now and covers what stands lowest. Only what still shows then counts.
        if (!measured && shown.length < entries.length) return setMeasured(true);
        shown.forEach((target) => observer.unobserve(target));
        setSeen((before) => new Set([...before, ...shown.map(idOf)]));
        setMeasured(true);
      },
      { threshold: WHOLE },
    );
    targets().forEach((target) => observer.observe(target));
    return () => observer.disconnect();
  }, [all.join(), measured]);
  return {
    unread: waits.size > 0,
    unreadFinal: musts
      .filter(({ title }) => title === FINAL)
      .flatMap((must) =>
        must.lines.filter((line, index) =>
          piecesOf(must, line).some((piece, at) => !seen.has(pieceId(must, index, at, piece))),
        ),
      ).length,
    measured,
    /** The next thing to read is the rest of a command, behind a tap. */
    folded: () => {
      // A command that is not cut any more is still on the page while this draws the next one.
      const next = targets().find((target) => waits.has(idOf(target)));
      return next?.closest(".ask-rows details:not([open])") != null && next.closest("summary") === null;
    },
    readOn: () => {
      const next = targets().find((target) => waits.has(idOf(target)));
      const row = next?.closest("summary") ? null : next?.closest<HTMLDetailsElement>(".ask-rows details");
      if (row) row.open = true;
      next?.scrollIntoView();
    },
  };
}

/** Whether the buttons are on screen for a while, although something above them was never. */
function useSkipped(bar: RefObject<HTMLElement | null>, unread: boolean) {
  const [skipped, setSkipped] = useState(false);
  useEffect(() => {
    if (!unread) return setSkipped(false);
    let timer: ReturnType<typeof setTimeout>;
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(timer);
      if (entry?.isIntersecting) timer = setTimeout(() => setSkipped(true), SETTLE_MS);
    });
    observer.observe(bar.current!);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [unread]);
  return skipped;
}

/** False for a moment after `offer` changes, so a tap meant for the last one does nothing. */
export function useSettled(offer: string, arriving: boolean) {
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
  const [cuts, setCuts] = useState<Cuts>(new Set());
  const onCut = (id: string, cut: boolean) =>
    setCuts((before) => {
      if (before.has(id) === cut) return before;
      const next = new Set(before);
      if (cut) next.add(id);
      else next.delete(id);
      return next;
    });
  const { unread, unreadFinal, measured, folded, readOn } = useReading(body, musts, cuts);
  const listed = use(Listed);
  const bar = useRef<HTMLDivElement>(null);
  // In a list, scrolling to the buttons shows the rest too. Only what somebody skipped, or what is behind a tap, needs a word.
  const skipped = useSkipped(bar, listed && unread);
  const showUnread = unread && measured && !cannotApprove && (!listed || skipped);

  const offer = outcome?.key ?? "decide";
  const rested = useSettled(offer, arriving);
  // Approve turns on once all is read. Deny never waits for that.
  const readRested = useSettled(showUnread ? "read" : "decide", false);
  const shown = useRef(offer);
  useEffect(() => {
    // In a list, several come at once, and nobody went there from another screen.
    if (arriving && !listed) heading.current?.focus({ preventScroll: true });
  }, [arriving]);
  useEffect(() => {
    // The pressed button is gone, so focus follows what replaced it.
    if (outcome && shown.current !== offer) result.current?.focus({ preventScroll: true });
    // The buttons came back, because the answer did not go out. The focus was on what they replaced.
    if (!outcome && shown.current !== offer && document.activeElement === document.body)
      heading.current?.focus({ preventScroll: true });
    shown.current = offer;
  }, [offer]);
  useEffect(() => {
    if (blocked) setDetailsOpen(true);
  }, [Boolean(blocked)]);

  const actions = cannotApprove ? props.actions.filter((action) => !action.needsReading) : props.actions;
  // It stays after your own approval, while the request waits for the others.
  const shared = progress && progress.total > 1 ? progress : null;
  const block = (must: Must) =>
    must.rows ? (
      <Rows key={must.title} must={must} rows={must.rows} cuts={cuts} onCut={onCut} />
    ) : (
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
    );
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
            {who.about}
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
        {props.lead && <p className="decision-lead">{props.lead}</p>}
        {props.why && (
          <blockquote className="decision-why" aria-label="Reason of the caller">
            {props.whyFrom && <span className="why-from">{props.whyFrom} wrote:</span>}
            <bdi>{props.why}</bdi>
          </blockquote>
        )}
        <div className="decision-pills">{pills}</div>
        {musts.filter(({ inTitle }) => !inTitle).map(block)}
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
      <div ref={bar} className="decision-bar" role="group" aria-label="Your decision">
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
                  {unreadFinal > 1
                    ? `${unreadFinal} lines that you cannot take back do not fit here. Read them all to approve.`
                    : folded()
                      ? "A command is longer than its row. Read all of it to approve."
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
            {(props.counts !== null || props.proof || shared) && (
              <div className="decision-counts">
                {props.counts !== null && (
                  <>
                    <span>{props.countsLabel ?? "Approval counts"}</span>
                    {props.counts}
                  </>
                )}
                {props.proof}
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
            {props.below}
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
