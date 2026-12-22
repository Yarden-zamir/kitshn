import {
  MAX_SHARED_CARDS as limit,
  SHARE_DURATIONS,
  type ShareDuration as Duration,
  type ConsentCard as Card,
  type ConsentSelection,
} from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import "../styles/controls.css";
import "./client-consent.css";
import "./oauth-consent.css";
import { useDraftHold } from "../lib/reload.ts";

const labels: Record<Duration, string> = { "1h": "1 hour", "1d": "1 day", "7d": "7 days" };
const durations = SHARE_DURATIONS.map((value) => ({ value, label: labels[value] }));

export interface OAuthConsentProps {
  requestId: string;
  clientName: string;
  returnOrigin: string;
  allowsRefresh: boolean;
  cards: readonly Card[];
  busy: boolean;
  /** A user-facing explanation supplied by the caller. */
  error?: string;
  onApprove: (selection: ConsentSelection) => void;
  onDeny: () => void;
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
  useDraftHold([duration, selected]);
  const choices = new Map<string, Card>();
  for (const card of cards) {
    if (!card.cardId.trim()) continue;
    choices.set(
      card.cardId,
      choices.has(card.cardId)
        ? { ...card, unavailableReason: "Duplicate Card ID" }
        : card.unavailableReason !== undefined || card.durations.length
          ? card
          : { ...card, unavailableReason: "No sharing time available" },
    );
  }
  // Forget withdrawn choices even if they become available again in this request.
  const cardIds = selected.filter(
    (id) => choices.has(id) && choices.get(id)?.unavailableReason === undefined,
  );
  if (cardIds.length !== selected.length) setSelected(cardIds);
  const available = durations.filter(({ value }) =>
    cardIds.every((id) => choices.get(id)?.durations.includes(value)),
  );
  const validDuration = available.some((option) => option.value === duration);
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
          <p>Share only the ID, name and placement of selected Cards. No contents or editing.</p>
        </section>
        <section className="client-section">
          <h2 className="label" aria-live="polite">
            Cards · {cardIds.length} selected
          </h2>
          <div className="oauth-choices" role="group" aria-label="Cards">
            {Array.from(
              choices.values(),
              ({ cardId, name, roomName, durations: times, unavailableReason }) => {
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
                        </strong>
                        {roomName.trim() && (
                          <>
                            {" "}
                            · <bdi>{roomName}</bdi>
                          </>
                        )}
                        <span className="mono muted">
                          <bdi>{cardId}</bdi>
                          {!unavailable && times.length < durations.length && (
                            <> · {times.map((time) => labels[time]).join(" or ")}</>
                          )}
                        </span>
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
              },
            )}
          </div>
          {!choices.size && <p>No Cards are available to share.</p>}
          {full && <p role="status">To choose another Card, deselect one of the {limit} first.</p>}
        </section>
        <section className="client-section">
          <h2 className="label">Access duration</h2>
          {available.length > 0 && (
            <Segmented
              label="Access duration"
              value={duration}
              options={available}
              disabled={busy}
              onChange={(next) => {
                if (!busy) setDuration(next);
              }}
            />
          )}
          {!validDuration && (
            <p role="alert" className="client-problem">
              {available.length
                ? "Choose a shorter duration for these Cards."
                : "These Cards have no sharing duration in common."}
            </p>
          )}
          <p className="muted">
            {allowsRefresh
              ? "The app can renew access only within this period."
              : "The app cannot renew access and may lose it sooner."}{" "}
            Disconnect the app in kitshn to stop sharing.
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
            disabled={busy || !cardIds.length || !validDuration}
            onClick={() => onApprove({ cardIds, duration })}
          >
            Share selected Cards
          </Button>
        </footer>
      </article>
    </main>
  );
}
