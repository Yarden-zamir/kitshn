// The Big Red Button (K-1504): Pause stops changes and new requests, Lockdown also closes public cards behind Access, and
// Resume opens again. The banner says which mode holds for as long as it holds.
import { ASKED } from "../lib/op.ts";
import type { OpInput, OpResult, PauseMode } from "@kitshn/core/client";
import { useState, useEffect } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { messageOf } from "./load.tsx";

/** Sends `pause.set`; `passkey` routes it through the passkey Access app (K-1723). */
export type SetPause = (input: OpInput<"pause.set">, passkey: boolean) => Promise<OpResult<"pause.set">>;

type Paused = Exclude<PauseMode, "off">;

const MODES: Record<
  Paused,
  { readonly name: string; readonly what: string; readonly input: OpInput<"pause.set"> }
> = {
  pause: {
    name: "Pause",
    what: "Until somebody resumes, kitshn refuses changes and new requests. Open requests end. Public sites stay up.",
    input: { paused: true, lockdown: false },
  },
  lockdown: {
    name: "Lockdown",
    what: "Pause, and public sites close behind an Access login too.",
    input: { paused: true, lockdown: true },
  },
};
const RESUME: OpInput<"pause.set"> = { paused: false };

/** Progress remains visible after the dialog closes, until the refreshed snapshot lands. */
export const PAUSE_PROGRESS: Record<PauseMode, string> = {
  off: "Resuming…",
  pause: "Pausing…",
  lockdown: "Locking down…",
};

export function PageStop({
  stop,
  paused,
  setPause,
}: {
  stop: { id: string; canRestart: boolean; closesAt: number };
  paused: boolean;
  setPause: SetPause;
}) {
  const [sent, setSent] = useState<Sent>({ status: "idle" });
  const [closing, setClosing] = useState(() => stop.closesAt > Date.now());
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setClosing(false), Math.max(0, stop.closesAt - Date.now()));
    return () => clearTimeout(timer);
  }, [closing, stop.closesAt]);
  const restart = async () => {
    setSent({ status: "sending" });
    try {
      const input = { paused: false, restartPages: stop.id };
      let result = await setPause(input, false);
      if (!result.ok && "error" in result && result.error.code === "passkey")
        result = await setPause(input, true);
      setSent(
        result.ok
          ? { status: "idle" }
          : {
              status: "failed",
              message: "error" in result ? result.error.message : "Waiting for approval.",
            },
      );
    } catch (error) {
      setSent({ status: "failed", message: messageOf(error) });
    }
  };
  return (
    <div className="pause-banner lockdown" role="status">
      <Tag tone="coral">{closing ? "Closing" : "Stopped"}</Tag>
      <span className="pause-banner-text">
        {sent.status === "failed"
          ? sent.message
          : paused
            ? "Resume kitshn before restarting public pages."
            : closing
              ? "Public pages and files are closing."
              : "Public pages and files are stopped."}
      </span>
      {stop.canRestart && !paused && (
        <Button size="sm" disabled={sent.status === "sending"} onClick={() => void restart()}>
          {sent.status === "sending" ? "Restarting…" : "Restart public pages"}
        </Button>
      )}
    </div>
  );
}

export function PageClosures({ pages }: { pages: readonly { host: string; closed: boolean }[] }) {
  const pending = pages.filter((page) => !page.closed);
  const shown = pending.length ? pending : pages;
  if (!shown.length) return null;
  return (
    <div className="pause-banner page-closures" role="status">
      <Tag tone={pending.length ? "warning" : "green"}>{pending.length ? "Closing" : "Closed"}</Tag>
      <span className="pause-banner-text">
        {shown.length === 1 ? shown[0]!.host : shown.length + " public pages"}
      </span>
    </div>
  );
}

/** The full-width strip under the topbar while kitshn is paused. */
export function PauseBanner({
  mode,
  returned = false,
  mayResume,
  onOpen,
}: {
  readonly mode: Paused;
  /** kitshn came back from a copy, and waits for the first Resume. */
  readonly returned?: boolean;
  /** Who controls all of kitshn, also behind a passkey or an approval. */
  readonly mayResume: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <div className={`pause-banner ${mode}`} role="status">
      <Tag tone={mode === "lockdown" ? "coral" : "warning"}>
        {mode === "lockdown" ? "LOCKDOWN" : "PAUSED"}
      </Tag>
      <span className="pause-banner-text">
        {returned ? "kitshn came back from a copy. Nothing changes until you resume." : MODES[mode].what}
      </span>
      {mayResume && (
        <Button size="sm" onClick={onOpen}>
          Resume…
        </Button>
      )}
    </div>
  );
}

type Sent =
  | { readonly status: "idle" }
  | { readonly status: "sending" }
  | { readonly status: "failed"; readonly message: string };

export function PauseDialog({
  mode,
  setPause,
  onClose,
}: {
  readonly mode: PauseMode;
  readonly setPause: SetPause;
  readonly onClose: () => void;
}) {
  const [sent, setSent] = useState<Sent>({ status: "idle" });

  const send = async (input: OpInput<"pause.set">) => {
    setSent({ status: "sending" });
    let result: Awaited<ReturnType<SetPause>>;
    try {
      result = await setPause(input, false);
      if (!result.ok && "error" in result && result.error.code === "passkey")
        result = await setPause(input, true);
    } catch (error) {
      setSent({ status: "failed", message: messageOf(error) });
      return;
    }
    if (result.ok) {
      onClose();
      return;
    }
    if ("askId" in result) {
      setSent({
        status: "failed",
        message: `${ASKED} After it, select it here again.`,
      });
      return;
    }
    setSent({ status: "failed", message: result.error.message });
  };
  const busy = sent.status === "sending";

  const choice = (next: Paused, danger: boolean) => (
    <div className="pause-choice">
      <Button
        variant={danger ? "danger" : "default"}
        disabled={busy}
        onClick={() => void send(MODES[next].input)}
      >
        {MODES[next].name}
      </Button>
      <span className="muted">{MODES[next].what}</span>
    </div>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      heading={
        mode === "off" ? "Pause kitshn" : mode === "lockdown" ? "kitshn is in lockdown" : "kitshn is paused"
      }
      footer={<Button onClick={onClose}>Cancel</Button>}
    >
      <div className="pause-dialog">
        {mode === "off" ? (
          <>
            {choice("pause", true)}
            {choice("lockdown", true)}
          </>
        ) : (
          <>
            <div className="pause-choice">
              <Button variant="primary" disabled={busy} onClick={() => void send(RESUME)}>
                Resume
              </Button>
              <span className="muted">Changes, new requests and public sites work again.</span>
            </div>
            {choice(mode === "pause" ? "lockdown" : "pause", mode === "pause")}
          </>
        )}
        {sent.status === "sending" && <p className="label">Sending…</p>}
        {sent.status === "failed" && (
          <p className="panel-note" role="alert">
            {sent.message}
          </p>
        )}
      </div>
    </Dialog>
  );
}
