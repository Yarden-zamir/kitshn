// K-1601: a device invite that `device.invite` made: its link, a QR code of the link and the time left. The code works
// once and kitshn cannot show it again after the New Member wizard closes.
import { useEffect, useState } from "react";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { QrCode } from "../primitives/QrCode.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { DeviceInvite } from "./devices.ts";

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

export function InviteShown({ invite }: { readonly invite: DeviceInvite }) {
  const now = useClock(true);
  const left = timeLeft(invite.expiresAt, now);
  const until = new Date(invite.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const text = invite.link ?? invite.code;
  return (
    <div className="device-invite">
      <div className="device-invite-meta">
        <Tag tone="accent">One use</Tag>
        {(
          [
            ["identity", invite.identityName],
            ["set", invite.memberSetName],
          ] as const
        ).map(
          ([kind, home]) =>
            home !== null && (
              <Tag key={`${kind}:${home}`} tone="plain">
                {home}
              </Tag>
            ),
        )}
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
