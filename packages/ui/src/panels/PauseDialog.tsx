// The Big Red Button (K-1504): Pause stops changes and new Asks, Lockdown also closes public cards behind Access, and
// Resume opens again. The banner says which mode holds for as long as it holds.
import type { OpInput, OpResult, PauseMode } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Icon } from "../primitives/Icons.tsx";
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
    what: "Changes and new Asks wait until you resume. Public sites stay up.",
    input: { paused: true, lockdown: false },
  },
  lockdown: {
    name: "Lockdown",
    what: "Pause, and public sites close behind an Access login too.",
    input: { paused: true, lockdown: true },
  },
};
const RESUME: OpInput<"pause.set"> = { paused: false };

/** The topbar control: red while kitshn runs, yellow while it is paused. */
/** `Pausing…`: what the topbar button says while a change to `mode` waits for the Worker. */
const PENDING_WORDS: Record<PauseMode, string> = {
  off: "Resuming…",
  pause: "Pausing…",
  lockdown: "Locking down…",
};

export function BigRedButton({
  mode,
  pending,
  disabled,
  onOpen,
  "aria-describedby": describedBy,
}: {
  readonly mode: PauseMode;
  /** A change of the pause mode under way: the button names it and shows a key while it waits for the passkey. */
  readonly pending?: { readonly mode: PauseMode; readonly passkey: boolean } | null;
  readonly disabled: boolean;
  readonly onOpen: () => void;
  /** Set by a wrapping `Tooltip`. */
  readonly "aria-describedby"?: string;
}) {
  return (
    <Button
      size="sm"
      icon
      aria-describedby={describedBy}
      variant={mode === "off" ? "danger" : "primary"}
      className="big-red"
      aria-label={pending ? PENDING_WORDS[pending.mode] : mode === "off" ? "Pause…" : "Resume kitshn…"}
      aria-haspopup="dialog"
      aria-busy={Boolean(pending)}
      disabled={disabled}
      onClick={onOpen}
    >
      <Icon name={pending ? (pending.passkey ? "key" : "clock") : mode === "off" ? "pause" : "play"} />
    </Button>
  );
}

/** The full-width strip under the topbar while kitshn is paused. */
export function PauseBanner({ mode, onOpen }: { readonly mode: Paused; readonly onOpen: () => void }) {
  return (
    <div className={`pause-banner ${mode}`} role="status">
      <Tag tone={mode === "lockdown" ? "coral" : "warning"}>
        {mode === "lockdown" ? "LOCKDOWN" : "PAUSED"}
      </Tag>
      <span className="pause-banner-text">{MODES[mode].what}</span>
      <Button size="sm" onClick={onOpen}>
        Resume…
      </Button>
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
        message: "This waits for an approval. It runs once someone approves.",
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
      footer={
        <Button disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      }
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
              <span className="muted">Changes, new Asks and public sites work again.</span>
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
