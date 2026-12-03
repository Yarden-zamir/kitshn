import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dot, type DotState } from "../primitives/Dot.tsx";

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/**
 * The URL that a link or frame of `address` may load: a bare hostname opens over https, and a full URL stays as it is.
 * null for a malformed address or any scheme but http and https (such as `data:` or `javascript:`), so that address
 * shows as plain text only.
 */
export function addressUrl(address: string): string | null {
  const text = address.includes("://") ? address : `https://${address}`;
  if (!URL.canParse(text)) return null;
  return WEB_PROTOCOLS.has(new URL(text).protocol) ? text : null;
}

/** A hostname or URL with its status LED and a one-click copy of the full URL. */
export function AddressPill({ address, status }: { readonly address: string; readonly status: DotState }) {
  const url = addressUrl(address);
  const copied = url ?? address;
  return (
    <span className="address">
      <Dot state={status} label={`${address} is ${status}`} />
      {url === null ? (
        <span className="mono clip">{address}</span>
      ) : (
        <a className="mono clip" href={url} target="_blank" rel="noreferrer">
          {address}
        </a>
      )}
      <CopyButton text={copied} label={`Copy ${copied}`} />
    </span>
  );
}
