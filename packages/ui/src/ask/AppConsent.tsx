// `/ask/oauth-<requestId>`: a person connects an app to kitshn, picks what it gets, and goes back to it.
import {
  APP_DAYS,
  APP_MODES,
  type AppDays,
  type AppGrant,
  type AppKeeps,
  type AppMode,
  type AppReview,
  type OfferedCard,
} from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { useDraftHold, useHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { httpApps, takeChoice, type AppAccessSource } from "./app-access.ts";
import { AppFacts, AppPage, Choice, messageOf, untilOver, useReadAgain, type AppFact } from "./app-parts.tsx";

const TITLES: Record<AppReview["state"], string> = {
  pending: "Connect this app?",
  approved: "App connected",
  denied: "App not connected",
  expired: "This request is over",
};
const ENDS: Record<Exclude<AppReview["state"], "pending">, string> = {
  approved:
    "Go back to the app. In Settings on the map you see it under Connected apps, and can disconnect it.",
  denied: "The app got no access. Start again in the app if you want to connect it.",
  expired: "Nothing changed. Start again in the app.",
};
const MODES: Record<AppMode, string> = { see: "See them", ask: "See and ask to share" };
const dayText = (at: number) =>
  new Date(at).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" });
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
/** From here on, a long list gets a filter. */
const MANY = 8;
/** So many names of what it keeps stand on the page at once. */
const KEEPS_SHOWN = 3;

const factsOf = ({ clientName, returnHost, thisComputer, namesake }: AppReview): AppFact[] => [
  thisComputer
    ? {
        icon: "machine",
        name: "This computer",
        text: "A program on it gets access. Continue only if you just started it.",
      }
    : { icon: "globe", name: returnHost, mono: true, text: "Gets access to what you pick." },
  {
    icon: "plug",
    name: `“${clientName}”`,
    short: true,
    text:
      namesake === null
        ? "Name chosen by the app."
        : `Name chosen by the app. You have another app with this name, on ${namesake}.`,
  },
];

/** The address of the app. The Worker made it, and only these two kinds can be one. */
function addressOf(url: string): string {
  const to = URL.parse(url);
  if (to?.protocol !== "https:" && to?.protocol !== "http:")
    throw new Error("The address of the app is not valid. Start again in the app.");
  return to.href;
}

export default function AppConsent(props: { readonly requestId: string; readonly source?: AppAccessSource }) {
  const { requestId, source = httpApps } = props;
  const [review, setReview] = useState<AppReview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** The app gets its answer at this address, which works once. */
  const [back, setBack] = useState<{ readonly to: string; readonly connected: boolean } | null>(null);
  const [restored, setRestored] = useState<AppGrant>();
  useHold(busy);

  async function send(work: () => Promise<string | null>, connected: boolean) {
    setBusy(true);
    setError("");
    try {
      const url = await work();
      if (url === null) return;
      const to = addressOf(url);
      setBack({ to, connected });
      // After a no, the person decides whether they still go to a place that they may not know.
      if (connected) location.assign(to);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    source
      .review(requestId, signal)
      .then((current) => {
        if (signal.aborted) return;
        setReview(current);
        const choice = takeChoice(current);
        if (!choice) return;
        setRestored(choice);
        void send(() => source.grant(current, choice, true), true);
      })
      .catch((e) => {
        if (!signal.aborted) setError(messageOf(e));
      });
    return () => controller.abort();
  }, [requestId, source]);

  const waits = review?.state === "pending" && !busy && !error && back === null;
  useReadAgain(review, waits ? untilOver(review) : null, async (signal) => {
    try {
      const next = await source.review(requestId, signal);
      if (!signal.aborted) setReview(next);
    } catch (e) {
      if (!signal.aborted) setError(messageOf(e));
    }
  });

  if (back !== null)
    return (
      <AppPage title={back.connected ? "Going back to the app" : TITLES.denied} busy={false} error={error}>
        <p>{back.connected ? "If nothing happens, open it yourself." : ENDS.denied}</p>
        <footer className="client-actions">
          <a className={back.connected ? "btn primary" : "btn"} href={back.to} referrerPolicy="no-referrer">
            Back to the app
          </a>
        </footer>
      </AppPage>
    );
  const deny = () => void send(() => source.deny(requestId), false);
  const givesNothing = review?.cards.every(({ days }) => days.see.length === 0);
  return (
    <AppPage
      title={review ? TITLES[review.state] : null}
      person={review?.state === "pending" ? review.person : undefined}
      busy={busy}
      error={error}
    >
      {review?.state === "pending" && (
        <>
          {review.keeps !== null && <Keeps keeps={review.keeps} />}
          <AppFacts facts={factsOf(review)} />
          {review.paused && <p className="ask-empty">kitshn is paused, so no app connects now.</p>}
          {givesNothing ? (
            <>
              <p>You have no card that you can share here.</p>
              <footer className="client-actions">
                <Button disabled={busy || !!error} onClick={deny}>
                  Do not connect it
                </Button>
              </footer>
            </>
          ) : (
            <Request
              // A choice that comes back from the login has to show.
              key={restored ? "restored" : "new"}
              review={review}
              restored={restored}
              disabled={busy || !!error}
              onGrant={(choice) => void send(() => source.grant(review, choice, false), true)}
              onDeny={deny}
            />
          )}
        </>
      )}
      {review && review.state !== "pending" && (
        <>
          <p>{ENDS[review.state]}</p>
          <footer className="client-actions">
            <a className="btn" href="/">
              Open kitshn
            </a>
          </footer>
        </>
      )}
    </AppPage>
  );
}

/** It stands below the choices, so these stay on the first screen. */
const AlsoTrue = ({ open }: { readonly open: number }) => (
  <p className="muted">
    {open > 0 && `It also sees ${plural(open, "open card")} that everyone sees. `}
    What it read before stays with it, also after you disconnect it.
  </p>
);

/** The app is on the map already, and this only adds to it. */
function Keeps({ keeps }: { readonly keeps: AppKeeps }) {
  const { names, more, until, asks, ended } = keeps;
  const all = names.length + more;
  const folds = names.length > KEEPS_SHOWN;
  const hidden = more === 0 ? "" : `${more} more that you do not see`;
  const list = [...names, ...(hidden ? [hidden] : [])];
  const what = folds || names.length === 0 ? plural(all, "card") : null;
  const rest = `${until === null ? ", without an end" : ` until ${dayText(until)}`}${asks ? `, and may ask to share ${all === 1 ? "it" : "them"}` : ""}. This comes on top.`;
  const line = (
    <>
      {ended === null ? "Connected already. It keeps " : "Connected before. With a yes, it gets back "}
      {what ?? <bdi>{new Intl.ListFormat("en").format(list)}</bdi>}
      {rest}
    </>
  );
  return (
    <>
      {ended === "twice" && (
        <p className="client-keeps" role="alert">
          Its last connection ended because one of its tokens came twice, so somebody else may have it.
          Continue only if you just started this yourself.
        </p>
      )}
      {all === 0 ? (
        <p className="client-keeps">
          {ended === null
            ? "Connected already. It has no card now."
            : "Connected before. It has no card now."}
        </p>
      ) : folds ? (
        <details className="client-keeps">
          <summary>{line}</summary>
          <bdi>{new Intl.ListFormat("en").format(list)}</bdi>
        </details>
      ) : (
        <p className="client-keeps">{line}</p>
      )}
    </>
  );
}

/** Why this card cannot be chosen now, or what limits it. */
function noteOf({ days, others }: OfferedCard, mode: AppMode): string {
  if (others) return "Needs other approvers. Share it on the map later.";
  const longest = days[mode].at(-1);
  if (longest === undefined) return "The app can only see this one.";
  return longest === APP_DAYS.at(-1) ? "" : `${plural(longest, "day")} at most`;
}

function Request(props: {
  readonly review: AppReview;
  readonly restored: AppGrant | undefined;
  readonly disabled: boolean;
  readonly onGrant: (choice: AppGrant) => void;
  readonly onDeny: () => void;
}) {
  const { review, restored, disabled, onGrant, onDeny } = props;
  const { requestId, cards, clientName, returnHost, thisComputer, paused } = review;
  const [selected, setSelected] = useState(restored?.cardIds ?? []);
  const [mode, setMode] = useState<AppMode>(restored?.mode ?? "see");
  const [wanted, setWanted] = useState<AppDays>(restored?.days ?? 1);
  const [filter, setFilter] = useState("");
  useDraftHold([selected, mode, wanted]);

  const chosen = cards.filter((card) => selected.includes(card.cardId) && card.days[mode].length > 0);
  const possible = APP_DAYS.filter((days) => chosen.every((card) => card.days[mode].includes(days)));
  // Never longer than what the person picked.
  const days = possible.findLast((each) => each <= wanted) ?? APP_DAYS[0];
  const modes = APP_MODES.filter((each) => cards.some((card) => card.days[each].length > 0));
  const words = filter.trim().toLowerCase();
  const shown = cards
    .filter(({ name, roomName }) => `${name} ${roomName}`.toLowerCase().includes(words))
    .toSorted((a, b) => Number(a.others) - Number(b.others));
  const names =
    chosen
      .slice(0, 3)
      .map(({ name }) => name)
      .join(", ") + (chosen.length > 3 ? ` and ${chosen.length - 3} more` : "");
  const long = cards.length > MANY;

  return (
    <>
      <section className="client-section">
        <div className="client-count">
          <h2 className="label" aria-live="polite">
            {long ? `Cards · ${chosen.length} of ${cards.length} chosen` : `Cards · ${chosen.length} chosen`}
          </h2>
          {chosen.length > 0 && (
            <button
              type="button"
              className="client-clear"
              disabled={disabled}
              onClick={() => setSelected([])}
            >
              Clear
            </button>
          )}
        </div>
        {long && (
          <input
            className="field"
            type="search"
            aria-label="Find a card"
            placeholder="Find a card"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        )}
        <div className={long ? "client-list long" : "client-list"} role="group" aria-label="Cards">
          {shown.map((card) => {
            const { cardId, name, roomName } = card;
            const checked = chosen.includes(card);
            const note = noteOf(card, mode);
            return (
              <Checkbox
                key={cardId}
                checked={checked}
                disabled={disabled || card.days[mode].length === 0}
                label={
                  <>
                    <bdi>{name}</bdi>
                    <small className="muted">{[roomName, note].filter(Boolean).join(" · ")}</small>
                  </>
                }
                onChange={() =>
                  setSelected(checked ? selected.filter((id) => id !== cardId) : [...selected, cardId])
                }
              />
            );
          })}
          {shown.length === 0 && <p>No card has this name.</p>}
        </div>
      </section>
      <Choice
        label="The app may"
        options={modes.map((value) => ({ value, label: MODES[value] }))}
        value={mode}
        disabled={disabled}
        onChange={setMode}
      />
      <Choice
        label="For"
        inline
        options={possible.map((value) => ({ value: String(value), label: plural(value, "day") }))}
        value={String(days)}
        disabled={disabled}
        onChange={(value) => setWanted(Number(value) as AppDays)}
      />
      <AlsoTrue open={review.everyoneSees} />
      <details className="client-more">
        <summary>Details</summary>
        <ul>
          <li>
            The app reads what kitshn shows about these cards, such as their name, Room, notes and state.
          </li>
          {mode === "ask" && (
            <li>
              When it wants to share one of them, you get a request, and nobody gets access before you approve
              it. If it names an email address, an owner approves, as when you share with one yourself.
            </li>
          )}
          <li>After {plural(days, "day")} it has to connect again.</li>
          <li>You can disconnect it at any time, in Settings on the map.</li>
        </ul>
      </details>
      <footer className="client-actions">
        <p aria-live="polite">
          {chosen.length === 0 ? (
            "Choose at least one card."
          ) : (
            <strong>
              {thisComputer ? "A program on this computer" : <bdi>{returnHost}</bdi>} (“
              <bdi>{clientName}</bdi>”) can see <bdi>{names}</bdi>
              {mode === "ask" && ` and ask to share ${chosen.length === 1 ? "it" : "them"}`} for{" "}
              {plural(days, "day")}.
            </strong>
          )}
        </p>
        <Button variant="danger" disabled={disabled} onClick={onDeny}>
          Deny
        </Button>
        <Button
          variant="primary"
          disabled={disabled || paused || chosen.length === 0}
          onClick={() => onGrant({ requestId, cardIds: chosen.map(({ cardId }) => cardId), mode, days })}
        >
          Connect with passkey
        </Button>
      </footer>
    </>
  );
}
