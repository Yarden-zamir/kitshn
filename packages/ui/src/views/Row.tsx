// One line of a view: an icon in the color of the state, the name, what happened in words, when, and at most one
// button. The whole row opens its details. A phone puts the words below the name.
import { useId, type ReactNode } from "react";
import { ago } from "../panels/history.ts";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import type { TagTone } from "../primitives/Tag.tsx";
import "./rows.css";

export interface RowProps {
  readonly icon: IconName;
  readonly tone: TagTone;
  readonly name: ReactNode;
  readonly text: ReactNode;
  /** Only for what is not normal. */
  readonly pill?: ReactNode;
  readonly at?: number | null;
  readonly now: number;
  /** The one button of the row. */
  readonly action?: ReactNode;
  /** What the button answered. */
  readonly status?: ReactNode;
  readonly open?: boolean;
  /** Missing: the row has no details. */
  readonly onToggle?: () => void;
  /** The details. */
  readonly children?: ReactNode;
}

export function Row(props: RowProps) {
  const { icon, tone, name, text, pill, at, now, action, status, open = false, onToggle, children } = props;
  const details = useId();
  const words = (
    <>
      <span className={cx("row-tile", `tone-${tone}`)} aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="row-words">
        <strong className="row-name">{name}</strong> <span className="row-text">{text}</span> {pill}
        {typeof at === "number" && (
          <time className="row-time" dateTime={new Date(at).toISOString()}>
            {ago(at, now)}
          </time>
        )}
      </span>
    </>
  );
  return (
    <li className={cx("row", open && "open")}>
      <div className="row-line">
        {onToggle === undefined ? (
          <div className="row-hit">{words}</div>
        ) : (
          <button
            type="button"
            className="row-hit"
            aria-expanded={open}
            aria-controls={open ? details : undefined}
            onClick={onToggle}
          >
            {words}
          </button>
        )}
        {action !== undefined && <span className="row-action">{action}</span>}
      </div>
      {status !== undefined && status !== null && (
        <div className="row-status" role="status">
          {status}
        </div>
      )}
      {open && (
        <div id={details} className="row-details">
          {children}
        </div>
      )}
    </li>
  );
}

/** Raw names and messages in the details of a row, each with Copy. */
export function Facts({ facts }: { readonly facts: readonly (readonly [string, string])[] }) {
  return facts.length === 0 ? null : (
    <dl className="row-facts">
      {facts.map(([label, value], index) => (
        <div key={`${index} ${label}`}>
          <dt>{label}</dt>
          <dd className="mono">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
