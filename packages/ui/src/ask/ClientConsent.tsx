import { useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import {
  changeAccess,
  durations,
  previewAccess,
  reviewAccess,
  takeIntent,
  type Action,
  type Preview,
  type Review,
  type RevokeCard,
  type Selection,
} from "./client-access.ts";
import "../styles/controls.css";
import "./client-consent.css";
import { useDraftHold, useHold } from "../lib/reload.ts";
import { whenVisible } from "../lib/visible.ts";

const durationOptions = (Object.keys(durations) as Selection["duration"][]).map((value) => ({
  value,
  label: durations[value],
}));
const titles = {
  pending: "Review app access",
  waiting: "Waiting for approval",
  approved: "Access approved",
  denied: "Request denied",
  expired: "Access request expired",
  revoked: "Access revoked",
};
const message = (error: unknown) => (error instanceof Error ? error.message : "Could not check access.");
const date = (time: number) => new Date(time).toLocaleString();

function returnAddress(review: Review) {
  if (review.state !== "approved" || !review.returnUrl || review.paused) return null;
  const url = URL.parse(review.returnUrl, location.origin);
  return url && (url.protocol === "https:" || (url.protocol === "http:" && url.origin === location.origin))
    ? url.href
    : null;
}

function returnToEntry(review: Review) {
  const url = returnAddress(review);
  if (url) location.assign(url);
}

function cardName(review: Review, id: string) {
  const name = review.targets.find((t) => t.cardId === id)?.name;
  if (!name) return id;
  return review.targets.some((t) => t.name === name && t.cardId !== id) ? name + " (" + id + ")" : name;
}

export default function ClientConsent({ connectionId }: { connectionId: string }) {
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState<Selection>();
  useHold(busy);

  async function submit(current: Review, action: Action, resumed = false) {
    setBusy(true);
    setError("");
    try {
      if (!(await changeAccess(current, action, resumed))) return;
      const next = await reviewAccess(connectionId);
      setReview(next);
      if (action.kind === "grant") {
        if (next.state === "pending") setError("Kitshn has not confirmed the grant. Check access again.");
        else returnToEntry(next);
      }
    } catch (e) {
      setError("Could not confirm the change. " + message(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    reviewAccess(connectionId, signal)
      .then((current) => {
        if (signal.aborted) return;
        setReview(current);
        const action = takeIntent(current);
        if (action?.kind === "grant") setRestored(action.selection);
        if (action) void submit(current, action, true);
      })
      .catch((e) => {
        if (!signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [connectionId]);

  // Only an active wait or the user's grant can continue to the app. A later visit stays on management.
  useEffect(() => {
    if (!review || busy || error || (review.state !== "waiting" && review.state !== "pending")) return;
    const controller = new AbortController();
    const { signal } = controller;
    const delay =
      review.state === "waiting" || review.paused
        ? 3000
        : Math.min(2_147_483_647, Math.max(3000, review.expiresAt - Date.now()));
    const read = whenVisible(async () => {
      try {
        const next = await reviewAccess(connectionId, signal);
        if (signal.aborted) return;
        setReview(next);
        if (review.state === "waiting") returnToEntry(next);
      } catch (e) {
        if (!signal.aborted) setError(message(e));
      }
    });
    const timer = setTimeout(read.run, delay);
    return () => {
      clearTimeout(timer);
      read.cancel();
      controller.abort();
    };
  }, [review, connectionId, busy, error]);

  const revoke = (cardId: RevokeCard) => {
    if (review) void submit(review, { kind: "revoke", cardId });
  };
  const disabled = busy || !!error;
  return (
    <main className="client-page dots">
      <article className="client-panel">
        <header className="client-head">
          <img src="/favicon.svg" width="32" height="32" alt="" />
          <strong>kitshn</strong>
          <Tag tone="violet">App access</Tag>
        </header>
        {!review && !error && <p role="status">Loading app access…</p>}
        {review && (
          <>
            <section className="client-intro">
              <h1 aria-live="polite">{titles[review.state]}</h1>
              <p>
                <span className="muted">Name supplied by app</span>{" "}
                <strong>
                  <bdi>{review.clientName}</bdi>
                </strong>
              </p>
              <p>
                <span className="muted">Return domain</span> <bdi className="mono">{review.redirectHost}</bdi>
              </p>
              <p>
                <span className="muted">Entry Card</span> <strong>{review.entryName}</strong>
              </p>
            </section>
            {review.paused && (
              <p className="ask-empty">Kitshn is paused. You can still deny a request or revoke access.</p>
            )}
            {review.state === "pending" ? (
              <Request
                review={review}
                disabled={disabled}
                restored={restored}
                onSubmit={(action) => void submit(review, action)}
                onDeny={() => revoke(null)}
              />
            ) : (
              <Outcome review={review} disabled={disabled} revoke={revoke} />
            )}
          </>
        )}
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

function Request({
  review,
  disabled,
  restored,
  onSubmit,
  onDeny,
}: {
  review: Review;
  disabled: boolean;
  restored: Selection | undefined;
  onSubmit: (action: Action) => void;
  onDeny: () => void;
}) {
  const [selection, setSelection] = useState<Selection>(
    () =>
      restored ?? {
        cardIds: [],
        op: review.modes.find((m) => m.level === "view")?.op ?? "",
        duration: "1d",
      },
  );
  useDraftHold(selection);
  const [check, setCheck] = useState<{ selection: Selection; preview?: Preview; error?: string }>();
  const { cardIds, op, duration } = selection;
  const mode = review.modes.find((m) => m.op === op);
  const cards = review.targets.filter((t) => cardIds.includes(t.cardId));
  const ready = !disabled && !review.paused && !!mode && !!cards.length && cards.length === cardIds.length;
  const current = ready && check?.selection === selection ? check : null;
  const preview = current?.preview;
  const allowed = preview?.decision === "run" || preview?.decision === "ask";
  const action = preview?.decision === "ask" ? "Send request" : "Approve access";

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const preview = await previewAccess(review.connectionId, selection, signal);
        if (!signal.aborted) setCheck({ selection, preview });
      } catch (error) {
        if (!signal.aborted) setCheck({ selection, error: message(error) });
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [selection, review, ready]);

  return (
    <>
      <section className="client-section">
        <h2 className="label">App Cards</h2>
        <p className="muted">
          Select the Cards this app can use. The entry Card can route requests without sharing its own data.
          Machine links can further limit access.
        </p>
        <div role="group" aria-label="App Cards" className="client-cards">
          {review.targets.map(({ cardId, local }) => (
            <Checkbox
              key={cardId}
              checked={cardIds.includes(cardId)}
              disabled={disabled}
              label={
                <>
                  {cardName(review, cardId)} {local && <Tag>Entry</Tag>}
                </>
              }
              onChange={(event) =>
                setSelection({
                  ...selection,
                  cardIds: event.target.checked
                    ? [...cardIds, cardId]
                    : cardIds.filter((id) => id !== cardId),
                })
              }
            />
          ))}
          {!review.targets.length && <p>No app Cards are available.</p>}
        </div>
      </section>
      <section className="client-section">
        <h2 className="label">Access mode</h2>
        <Segmented
          label="Access mode"
          options={review.modes.map((m) => ({ value: m.op, label: m.label }))}
          value={op}
          disabled={disabled}
          onChange={(op) => setSelection({ ...selection, op })}
        />
        <p className="ask-effects" aria-live="polite">
          {mode ? (
            <>
              <Tag tone={mode.level === "control" ? "coral" : "violet"}>{mode.level}</Tag> {mode.description}
            </>
          ) : review.modes.length ? (
            "Choose a mode to review its effects."
          ) : (
            "No access modes are available."
          )}
        </p>
      </section>
      <section className="client-section">
        <h2 className="label">Duration</h2>
        <Segmented
          label="Duration"
          options={durationOptions}
          value={duration}
          disabled={disabled}
          onChange={(duration) => setSelection({ ...selection, duration })}
        />
      </section>
      <section className="client-section" aria-live="polite">
        {mode && cards.length > 0 && (
          <strong>
            {mode.label} · {cards.map((t) => cardName(review, t.cardId)).join(", ")} · {durations[duration]}
          </strong>
        )}
        {!disabled &&
          !review.paused &&
          (!cards.length ? (
            <p>Choose at least one Card.</p>
          ) : current?.error ? (
            <div role="alert">
              {current.error} <Button onClick={() => setSelection({ ...selection })}>Retry</Button>
            </div>
          ) : preview ? (
            <p>
              {preview.decision === "ask" && <strong>Ask {preview.approver ?? "an approver"}. </strong>}
              {(preview.decision !== "ask" || preview.needsPasskey) && preview.reason}
            </p>
          ) : (
            ready && <p>Checking permissions…</p>
          ))}
      </section>
      <footer className="client-actions">
        <Button variant="danger" disabled={disabled} onClick={onDeny}>
          Deny
        </Button>
        <Button
          variant="primary"
          disabled={!allowed}
          onClick={() => {
            if (allowed) onSubmit({ kind: "grant", selection, preview });
          }}
        >
          {preview?.decision === "refuse"
            ? "Access unavailable"
            : preview?.needsPasskey
              ? preview.decision === "ask"
                ? "Send with passkey"
                : "Approve with passkey"
              : action}
        </Button>
      </footer>
    </>
  );
}

function Outcome({
  review,
  disabled,
  revoke,
}: {
  review: Review;
  disabled: boolean;
  revoke: (id: RevokeCard) => void;
}) {
  const { state, op, cardIds, endsAt, expiresAt } = review;
  if (state === "denied" || state === "expired") return <p>Start a new request in the app to try again.</p>;
  if (state === "revoked") return <p>Kitshn withdrew this grant. Work that already started can continue.</p>;
  const mode = review.modes.find((m) => m.op === op);
  return (
    <>
      {state === "waiting" ? (
        <p>Another approver must answer. You can reopen this page until {date(expiresAt)}.</p>
      ) : (
        <p>Kitshn approved the grant. The app must confirm the connection and check each link.</p>
      )}
      <section className="client-section">
        <h2 className="label">App access</h2>
        <strong>
          {mode?.label ?? op} · {endsAt === null ? "Until revoked" : "Until " + date(endsAt)}
        </strong>
        {mode && <p>{mode.description}</p>}
        {cardIds.map((id) => {
          const name = cardName(review, id);
          return (
            <div key={id} className="client-target">
              <strong>{name}</strong>
              {state === "approved" && (
                <Button
                  aria-label={"Revoke access to " + name}
                  disabled={disabled}
                  onClick={() => revoke(id)}
                >
                  Revoke
                </Button>
              )}
            </div>
          );
        })}
      </section>
      <footer className="client-actions">
        <Button variant="danger" disabled={disabled} onClick={() => revoke(null)}>
          {state === "waiting" ? "Cancel request" : "Revoke all access"}
        </Button>
        {returnAddress(review) && (
          <Button variant="primary" disabled={disabled} onClick={() => returnToEntry(review)}>
            Return to app
          </Button>
        )}
      </footer>
    </>
  );
}
