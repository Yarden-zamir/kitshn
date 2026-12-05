// K-1601: the page of a device invite link, `https://<host>/join/device#code=<code>`. The code stays in the fragment,
// so it never reaches a server or its logs. The page shows the link, the code and a QR code of the link for the app.
import { CopyButton } from "../primitives/CopyButton.tsx";
import { QrCode } from "../primitives/QrCode.tsx";
import { Tag } from "../primitives/Tag.tsx";

/** The code shape of the Worker (`CODE_PATTERN` of packages/edge/src/v3/kernel/devices.ts): 32 hex digits. */
const CODE_LENGTH = 32;
const HEX = "0123456789abcdef";

/** The invite code of a fragment such as `#code=<code>`, or null when it has none. */
export function inviteCode(hash: string): string | null {
  const code = (new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash).get("code") ?? "")
    .trim()
    .toLowerCase();
  return code.length === CODE_LENGTH && [...code].every((char) => HEX.includes(char)) ? code : null;
}

export function JoinPage({ origin, hash }: { readonly origin: string; readonly hash: string }) {
  const code = inviteCode(hash);
  const link = code === null ? null : `${origin}/join/device#code=${code}`;
  return (
    <main className="join">
      <header className="join-head">
        <Tag tone="accent">kitshn</Tag>
        <Tag tone="plain">One use</Tag>
      </header>
      <section className="join-body" aria-labelledby="join-title">
        <h1 id="join-title">Add this device to kitshn</h1>
        {link === null || code === null ? (
          <p className="join-missing" role="alert">
            This link has no invite code. Ask the owner for a new invite.
          </p>
        ) : (
          <>
            <ol className="join-steps">
              <li>Open the app that joins kitshn on this device.</li>
              <li>Scan this QR code, or paste the link into the add server field of the app.</li>
            </ol>
            <div className="qr-frame">
              <QrCode text={link} label="QR code of the invite link" />
            </div>
            <span className="label">Invite link</span>
            <div className="join-row">
              <code className="join-text" aria-label="Invite link">
                {link}
              </code>
              <CopyButton text={link} label="Copy the invite link" />
            </div>
            <span className="label">Invite code</span>
            <div className="join-row">
              <code className="join-text" aria-label="Invite code">
                {code}
              </code>
              <CopyButton text={code} label="Copy the invite code" />
            </div>
            <p className="muted join-note">
              The invite works once and ends 15 minutes after the owner made it. Keep this link private.
            </p>
          </>
        )}
      </section>
    </main>
  );
}
