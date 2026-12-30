// Turns combined approvals and trusted devices on or off (`identity.status`, `identity.set`), for an owner in Settings.
import { COMBINED_LIMIT } from "@kitshn/core/client";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { identityEnabled } from "../lib/identity-enabled.ts";
import { whenVisible } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import type { IdentityRead, IdentityStatus, PanelsSource } from "./source.ts";

/** How often an open panel looks for the end of a start. */
const POLL_MS = 5000;

const UNREAD = "It could not be turned off, and this page could not read why. Open Settings again.";

type Step =
  | { readonly status: "idle" | "sending" }
  /** `changed`: something else would end by now, so the person reads the new list. */
  | { readonly status: "confirm"; readonly changed?: true }
  | { readonly status: "failed"; readonly message: string };

export function IdentitySwitch({
  source,
  marked = identityEnabled(),
}: {
  readonly source: PanelsSource;
  /** Whether this page runs with combined approvals on. */
  readonly marked?: boolean;
}) {
  // Opening Settings must not ask for a passkey, so a status that needs one waits for a click.
  const access = useRef<IdentityRead>("plain");
  const read = useLoad(async () => {
    const now = access.current;
    if (now === "confirm") access.current = "confirmed";
    const status = await source.identity.status(now);
    if (status === null) access.current = "plain";
    return status;
  });
  const [step, setStep] = useState<Step>({ status: "idle" });
  const starting = read.state.status === "ready" && read.state.data?.state === "starting";
  const poll = useEffectEvent(read.reload);
  useEffect(() => {
    if (!starting) return;
    const unseen = whenVisible(() => poll());
    const timer = setInterval(unseen.run, POLL_MS);
    return () => {
      clearInterval(timer);
      unseen.cancel();
    };
  }, [starting]);

  const set = async (enabled: boolean, offConfirm: string | null = null) => {
    setStep({ status: "sending" });
    try {
      await source.identity.set(enabled, offConfirm);
      setStep({ status: "idle" });
      read.reload();
    } catch (error) {
      const message = messageOf(error);
      if (offConfirm === null) return setStep({ status: "failed", message });
      // The answer is for a terminal. Here the list on the page has to be the current one.
      const now = await source.identity.status(access.current).catch(() => null);
      read.reload();
      setStep(
        now?.state === "on" && now.offConfirm !== offConfirm
          ? { status: "confirm", changed: true }
          : { status: "failed", message: now === null ? UNREAD : message },
      );
    }
  };
  const idle = () => setStep({ status: "idle" });
  const confirm = () => setStep({ status: "confirm" });
  const sending = step.status === "sending";

  const controls = (data: IdentityStatus | null) => {
    if (data === null)
      return (
        <>
          <p>Your share needs a passkey before you can see or change this.</p>
          <div className="ops-row">
            <Button
              size="sm"
              onClick={() => {
                access.current = "confirm";
                read.reload();
              }}
            >
              Confirm passkey
            </Button>
          </div>
        </>
      );
    const { state, blockers, readyAt, suspendedWires, startNotes, offEnds, offConfirm, moves, movesAt } =
      data;
    if (state === "starting")
      return (
        <>
          <p role="status">
            Turning on. Your machines switch to the new rules first. Ready about {when(readyAt!)}.
          </p>
          <div className="ops-row">
            <Button size="sm" disabled={sending} onClick={() => void set(false)}>
              Cancel
            </Button>
          </div>
        </>
      );
    if (state === "on")
      return (
        <>
          <p role="status">{marked ? "On." : "On. Reload this page to use it."}</p>
          {blockers.map(({ message }) => (
            <p className="panel-note" role="alert" key={message}>
              {message}
            </p>
          ))}
          {step.status === "confirm" ? (
            <>
              {step.changed && (
                <p className="panel-note" role="alert">
                  Nothing changed. Other shares end by now, so read the list again.
                </p>
              )}
              <ul>
                {offEnds.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              <div className="ops-row">
                <Button size="sm" variant="danger" onClick={() => void set(false, offConfirm)}>
                  Yes, turn off
                </Button>
                <Button size="sm" onClick={idle}>
                  Cancel
                </Button>
              </div>
            </>
          ) : (
            <div className="ops-row">
              <Button size="sm" disabled={sending} onClick={confirm}>
                Turn off…
              </Button>
            </div>
          )}
        </>
      );
    const blocked = blockers.length > 0;
    /** The last word before the one-way step, whoever starts it. */
    const last = (
      <>
        <p>
          This takes about two minutes. Afterwards you can turn it off again, but this kitshn can no longer go
          back to a release from before it.
        </p>
        <p>{COMBINED_LIMIT}</p>
        {startNotes.map((text) => (
          <p className="panel-note" key={text}>
            {text}
          </p>
        ))}
        <div className="ops-row">
          <Button size="sm" variant="primary" onClick={() => void set(true)}>
            Yes, turn on
          </Button>
          <Button size="sm" onClick={idle}>
            Cancel
          </Button>
        </div>
      </>
    );
    if (moves)
      return (
        <>
          <p role="status">
            {blocked
              ? "kitshn turns this on by itself once this is done:"
              : movesAt === null
                ? "kitshn turns this on by itself, about a day after an update. The day gives you time to say no."
                : `kitshn turns this on by itself about ${when(movesAt)}. The day gives you time to say no.`}
          </p>
          {blockers.map(({ message }) => (
            <p className="panel-note" key={message}>
              {message}
            </p>
          ))}
          {blocked && movesAt !== null && <p className="muted">It looks again about {when(movesAt)}.</p>}
          {step.status === "confirm" && !blocked ? (
            last
          ) : (
            <div className="ops-row">
              <Button size="sm" disabled={sending || blocked} onClick={confirm}>
                Turn on now…
              </Button>
              <Button size="sm" disabled={sending} onClick={() => void set(false)}>
                Not now, I turn it on myself
              </Button>
            </div>
          )}
        </>
      );
    return (
      <>
        {suspendedWires > 0 && (
          <p className="panel-note" role="status">
            {suspendedWires === 1 ? "1 share gives" : `${suspendedWires} shares give`} no access while this is
            off.
          </p>
        )}
        {blockers.map(({ message }) => (
          <p className="panel-note" key={message}>
            {message}
          </p>
        ))}
        {step.status === "confirm" && !blocked ? (
          last
        ) : (
          <div className="ops-row">
            <Button size="sm" variant="primary" disabled={sending || blocked} onClick={confirm}>
              Turn on…
            </Button>
            {blockers.length > 0 && (
              <Button size="sm" disabled={sending} onClick={read.reload}>
                Check again
              </Button>
            )}
          </div>
        )}
      </>
    );
  };

  return (
    <section className="ops-group" aria-label="Combined approvals and trusted devices">
      <h3>Combined approvals & trusted devices</h3>
      <p className="muted">
        A share can need several approvals, a recent passkey check, or both. People can approve from a device
        that they trust.
      </p>
      <Loaded state={read.state} what="the status" onRetry={read.reload}>
        {controls}
      </Loaded>
      {step.status === "failed" && (
        <p className="panel-note" role="alert">
          {step.message}
        </p>
      )}
    </section>
  );
}
