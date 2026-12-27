// The parts of both consent pages: an app that connects to kitshn itself (AppConsent), and one that signs in through a
// card (ClientConsent).
import { useEffect, useEffectEvent, type ReactNode } from "react";
import { whenVisible } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { cx } from "../primitives/cx.ts";
import { Segmented, type SegmentedProps } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import "../styles/controls.css";
import "./decision.css";
import "./client-consent.css";

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "Could not check access.";

export function AppPage(props: {
  readonly title: string | null;
  /** Who is signed in, where they decide. */
  readonly person?: { readonly name: string; readonly address: string } | undefined;
  readonly busy: boolean;
  readonly error: string;
  readonly children: ReactNode;
}) {
  const { title, person, busy, error } = props;
  return (
    <main className="client-page dots">
      <article className="client-panel">
        <header className="client-head">
          <img src="/favicon.svg" width="32" height="32" alt="" />
          <strong>kitshn</strong>
          <Tag tone="violet">App access</Tag>
        </header>
        {title === null && !error && <p role="status">Loading app access…</p>}
        {title !== null && (
          <div className="client-title">
            <h1 aria-live="polite">{title}</h1>
            {person && (
              <small className="muted">
                Signed in as <bdi>{person.name}</bdi>
                {person.address !== person.name && (
                  <>
                    {" "}
                    (<bdi>{person.address}</bdi>)
                  </>
                )}
              </small>
            )}
          </div>
        )}
        {props.children}
        {busy && <p role="status">Checking the decision…</p>}
        {error && (
          <div role="alert" className="client-problem">
            <p>{error}</p>
            <Button onClick={() => location.reload()}>Reload access</Button>
          </div>
        )}
      </article>
    </main>
  );
}

/** One short row for each thing that the person has to know about the app. */
export interface AppFact {
  readonly icon: IconName;
  readonly name: string;
  readonly text: string;
  /** An address that kitshn checked. It wraps, and nothing of it is ever cut. */
  readonly mono?: boolean;
  /** Words of the app itself: two lines at most. */
  readonly short?: boolean;
}
export const AppFacts = ({ facts }: { readonly facts: readonly AppFact[] }) => (
  <section className="ask-rows" aria-label="The app">
    <ul>
      {facts.map(({ icon, name, text, mono, short }) => (
        <li key={text} className="ask-row">
          <span className="ask-row-icon">
            <Icon name={icon} />
          </span>
          <span className="ask-row-text">
            <span className="ask-row-name">
              <bdi className={cx(mono && "mono", short && "client-given")}>{name}</bdi>
            </span>
            <span className="ask-row-short">{text}</span>
          </span>
        </li>
      ))}
    </ul>
  </section>
);

/** A choice of a few, with its title. */
export const Choice = <T extends string>({
  children,
  inline = false,
  ...rest
}: SegmentedProps<T> & {
  readonly children?: ReactNode;
  /** The title stands beside short options, in one row. */
  readonly inline?: boolean;
}) => (
  <section className={cx("client-section", inline && "client-inline")}>
    <h2 className="label">{rest.label}</h2>
    <Segmented {...rest} />
    {children}
  </section>
);

/** Reads once more after `delay`, and not while the tab is hidden. null: there is nothing to wait for. */
export function useReadAgain(
  /** Each new answer starts a new wait. */
  answer: object | undefined,
  delay: number | null,
  read: (signal: AbortSignal) => Promise<void>,
) {
  const run = useEffectEvent(read);
  useEffect(() => {
    if (answer === undefined || delay === null) return;
    const controller = new AbortController();
    const again = whenVisible(() => void run(controller.signal));
    const timer = setTimeout(again.run, delay);
    return () => {
      clearTimeout(timer);
      again.cancel();
      controller.abort();
    };
  }, [answer, delay]);
}
/** Until the request ends, at most as long as a timer can wait. A pause can end at any time. */
export const untilOver = ({ paused, expiresAt }: { readonly paused: boolean; readonly expiresAt: number }) =>
  paused ? 3000 : Math.min(2_147_483_647, Math.max(3000, expiresAt - Date.now()));
