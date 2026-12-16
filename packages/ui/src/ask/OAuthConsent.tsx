import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import "../styles/controls.css";
import "./client-consent.css";
import "./oauth-consent.css";

const durations = [
  { value: "1h", label: "1 hour" },
  { value: "1d", label: "1 day" },
  { value: "7d", label: "7 days" },
] as const;
type Duration = (typeof durations)[number]["value"];
const limit = 100;

type Card = { cardId: string; name: string; roomName: string; unavailableReason?: string };

export interface OAuthConsentProps {
  requestId: string;
  clientName: string;
  returnOrigin: string;
  allowsRefresh: boolean;
  cards: readonly Card[];
  busy: boolean;
  /** A user-facing explanation supplied by the caller. */
  error?: string;
  onApprove(selection: { cardIds: string[]; duration: Duration }): void;
  onDeny(): void;
}

export default function OAuthConsent(props: OAuthConsentProps) {
  return <Request key={props.requestId} {...props} />;
}

function Request({
  clientName,
  returnOrigin,
  allowsRefresh,
  cards,
  busy,
  error,
  onApprove,
  onDeny,
}: OAuthConsentProps) {
  const [duration, setDuration] = useState<Duration>("1h");
  const [selected, setSelected] = useState<string[]>([]);
  const choices = new Map<string, Card>();
  for (const card of cards) {
    if (!card.cardId.trim()) continue;
    choices.set(
      card.cardId,
      choices.has(card.cardId) ? { ...card, unavailableReason: "Duplicate Card ID" } : card,
    );
  }
  // Forget withdrawn choices even if they become available again in this request.
  const cardIds = selected.filter(
    (id) => choices.has(id) && choices.get(id)?.unavailableReason === undefined,
  );
  if (cardIds.length !== selected.length) setSelected(cardIds);
  const full = cardIds.length >= limit;

  return (
    <main className="client-page dots oauth-consent">
      <article className="client-panel">
        <header className="client-head">
          <img src="/favicon.svg" width="32" height="32" alt="" />
          <strong>kitshn</strong>
          <Tag tone="info">Read only</Tag>
        </header>
        <section className="client-section">
          <h1>Share Card details?</h1>
          <p className="muted">
            Unverified app name · <bdi>{clientName}</bdi>
          </p>
          <div className="oauth-origin">
            <span className="label">Return to</span>
            <bdi dir="ltr" className="mono">
              {returnOrigin}
            </bdi>
          </div>
          <p>
            The app can read only the ID, name and placement of each selected Card. It cannot read contents or
            make changes.
          </p>
        </section>
        <section className="client-section">
          <h2 className="label" aria-live="polite">
            Cards · {cardIds.length} selected
          </h2>
          <div className="oauth-choices" role="group" aria-label="Cards">
            {Array.from(choices.values(), ({ cardId, name, roomName, unavailableReason }) => {
              const checked = cardIds.includes(cardId);
              const unavailable = unavailableReason !== undefined;
              return (
                <Checkbox
                  key={cardId}
                  checked={checked}
                  disabled={busy || unavailable || (full && !checked)}
                  label={
                    <>
                      <strong>
                        <bdi>{name}</bdi>
                      </strong>{" "}
                      · <bdi>{roomName}</bdi>
                      <bdi className="mono muted">{cardId}</bdi>
                      {unavailable && <span>{unavailableReason || "Unavailable"}</span>}
                    </>
                  }
                  onChange={(event) =>
                    setSelected(
                      event.target.checked ? [...cardIds, cardId] : cardIds.filter((id) => id !== cardId),
                    )
                  }
                />
              );
            })}
          </div>
          {!choices.size && <p>No Cards are available to share.</p>}
          {full && <p role="status">To choose another Card, deselect one of the {limit} first.</p>}
        </section>
        <section className="client-section">
          <h2 className="label">Access duration</h2>
          <Segmented
            label="Access duration"
            value={duration}
            options={durations}
            disabled={busy}
            onChange={setDuration}
          />
          <p className="muted">
            {allowsRefresh
              ? "The app can renew access only within this period."
              : "The app cannot renew access and may lose it sooner."}{" "}
            Disconnect the app in kitshn to stop sharing early.
          </p>
        </section>
        {error && (
          <p className="client-problem" role="alert">
            {error}
          </p>
        )}
        {busy && <p role="status">Waiting for confirmation…</p>}
        <footer className="client-actions">
          <Button onClick={onDeny} disabled={busy}>
            Deny
          </Button>
          <Button
            variant="primary"
            disabled={busy || !cardIds.length}
            onClick={() => onApprove({ cardIds, duration })}
          >
            Share selected Cards
          </Button>
        </footer>
      </article>
    </main>
  );
}
