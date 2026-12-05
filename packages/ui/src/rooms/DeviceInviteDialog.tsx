// K-1601: the invite of a phone or desktop app. `device.invite` makes a one-time code; the dialog shows its link, a QR
// code of the link and the time left. The code works once and kitshn cannot show it again after this dialog.
import type { Graph, MemberId } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { QrCode } from "../primitives/QrCode.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { DeviceInvite, DevicesSource } from "./devices.ts";

/** `DeviceName` of the Worker. */
const MAX_NAME = 60;
/** The set picker value of "the set that holds me": the Worker picks it when the input names no set. */
const OWN_SET = "";

type Step =
  | { readonly status: "form"; readonly error: string | null }
  | { readonly status: "sending" }
  | { readonly status: "shown"; readonly invite: DeviceInvite };

/** `m:ss` of the time left, or null after the end. */
export function timeLeft(expiresAt: number, now: number): string | null {
  const seconds = Math.ceil((expiresAt - now) / 1000);
  if (seconds <= 0) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The current time, once a second while `on`. */
function useClock(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

function InviteShown({ invite }: { readonly invite: DeviceInvite }) {
  const now = useClock(true);
  const left = timeLeft(invite.expiresAt, now);
  const until = new Date(invite.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const text = invite.link ?? invite.code;
  return (
    <div className="device-invite">
      <div className="device-invite-meta">
        <Tag tone="accent">One use</Tag>
        <Tag tone="plain">{invite.memberSetName}</Tag>
        {left !== null && <span className="muted">{`Expires in ${left} (${until})`}</span>}
        {/* Only the end is spoken: a live region on the ticking count would speak every second. */}
        <span aria-live="polite">
          {left === null && <span className="device-invite-ended">{`Expired at ${until}`}</span>}
        </span>
      </div>
      <p className="muted device-invite-help">
        {invite.link === null
          ? "kitshn does not know its address here, so only the code works. Type it into the app."
          : "Scan the QR code with the phone, or paste the link into the add server field of the app."}{" "}
        kitshn cannot show this code again after you close this dialog.
      </p>
      <div className="qr-frame">
        <QrCode text={text} label={`QR code of the invite of ${invite.name}`} />
      </div>
      {invite.link !== null && (
        <div className="device-invite-row">
          <code className="device-invite-text" aria-label="Invite link">
            {invite.link}
          </code>
          <CopyButton text={invite.link} label="Copy the invite link" />
        </div>
      )}
      <div className="device-invite-row">
        <code className="device-invite-text" aria-label="Invite code">
          {invite.code}
        </code>
        <CopyButton text={invite.code} label="Copy the invite code" />
      </div>
    </div>
  );
}

export interface DeviceInviteDialogProps {
  readonly graph: Graph;
  readonly devices: DevicesSource;
  readonly onClose: () => void;
}

export function DeviceInviteDialog({ graph, devices, onClose }: DeviceInviteDialogProps) {
  const [name, setName] = useState("");
  const [setId, setSetId] = useState<string>(OWN_SET);
  const [step, setStep] = useState<Step>({ status: "form", error: null });
  const sets = [...graph.members.values()]
    .filter((member) => member.kind === "set")
    .sort((a, b) => a.name.localeCompare(b.name));
  const options = [
    { value: OWN_SET, label: "My set" },
    ...sets.map((set) => ({ value: set.id as string, label: set.name })),
  ];
  const ready = name.trim() !== "" && step.status === "form";

  const send = async () => {
    if (!ready) return;
    setStep({ status: "sending" });
    try {
      const invite = await devices.invite(name.trim(), setId === OWN_SET ? null : (setId as MemberId));
      setStep({ status: "shown", invite });
    } catch (error) {
      setStep({ status: "form", error: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      heading={step.status === "shown" ? `Invite of ${step.invite.name}` : "Invite a device"}
      footer={
        step.status === "shown" ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!ready} onClick={() => void send()}>
              {step.status === "sending" ? "Making…" : "Make invite"}
            </Button>
          </>
        )
      }
    >
      {step.status === "shown" ? (
        <InviteShown invite={step.invite} />
      ) : (
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <p className="muted device-invite-help">
            Pair a phone or desktop app. It gets its own token in the Member set that you pick, so the Wires
            of that set reach it.
          </p>
          <Field
            label="Device name"
            value={name}
            maxLength={MAX_NAME}
            placeholder="Pixel 9"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <span className="label">Member set</span>
          <Segmented
            label="Member set"
            className="device-sets"
            options={options}
            value={setId}
            onChange={setSetId}
          />
          {step.status === "form" && step.error !== null && (
            <p className="matrix-alert" role="alert">
              {step.error}
            </p>
          )}
        </form>
      )}
    </Dialog>
  );
}
