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
const OFFLINE = "offline-machines";

type Step =
  | { readonly status: "idle" | "confirm" | "sending" }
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

  const set = async (enabled: boolean, acceptOffline: readonly string[] = []) => {
    setStep({ status: "sending" });
    try {
      await source.identity.set(enabled, acceptOffline);
      setStep({ status: "idle" });
      read.reload();
    } catch (error) {
      setStep({ status: "failed", message: messageOf(error) });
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
    const { state, blockers, readyAt, suspendedWires, offEnds, moves, movesAt } = data;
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
              <ul>
                {offEnds.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              <div className="ops-row">
                <Button size="sm" variant="danger" onClick={() => void set(false)}>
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
    if (moves) {
      // An offline machine stops nothing: its rules end while kitshn waits.
      const missing = blockers.filter(({ code }) => code !== OFFLINE);
      return (
        <>
          <p role="status">
            {missing.length > 0
              ? "kitshn turns this on by itself once this is done:"
              : movesAt === null
                ? "kitshn turns this on by itself, about a day after an update. You have nothing to do."
                : `kitshn turns this on by itself about ${when(movesAt)}. You have nothing to do.`}
          </p>
          {missing.map(({ message }) => (
            <p className="panel-note" key={message}>
              {message}
            </p>
          ))}
          {missing.length > 0 && movesAt !== null && (
            <p className="muted">It looks again about {when(movesAt)}.</p>
          )}
          <div className="ops-row">
            <Button size="sm" disabled={sending} onClick={() => void set(false)}>
              Not now, I turn it on myself
            </Button>
          </div>
        </>
      );
    }
    const offline = blockers.find(({ code }) => code === OFFLINE)?.machines ?? [];
    const blocked = blockers.some(({ code }) => code !== OFFLINE);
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
          <>
            <p>
              This takes about two minutes. Afterwards you can turn it off again, but this kitshn can no
              longer go back to a release from before it.
            </p>
            <p>{COMBINED_LIMIT}</p>
            <div className="ops-row">
              <Button size="sm" variant="primary" onClick={() => void set(true, offline)}>
                {offline.length > 0 ? "Turn on without the offline machines" : "Yes, turn on"}
              </Button>
              <Button size="sm" onClick={idle}>
                Cancel
              </Button>
            </div>
          </>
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
