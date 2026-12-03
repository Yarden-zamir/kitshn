import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dot, type DotState } from "../primitives/Dot.tsx";

/** A bare hostname opens over https; a full URL stays as it is. */
export const addressUrl = (address: string) => (address.includes("://") ? address : `https://${address}`);

/** A hostname or URL with its status LED and a one-click copy of the full URL. */
export function AddressPill({ address, status }: { readonly address: string; readonly status: DotState }) {
  const url = addressUrl(address);
  return (
    <span className="address">
      <Dot state={status} label={`${address} is ${status}`} />
      <a className="mono clip" href={url} target="_blank" rel="noreferrer">
        {address}
      </a>
      <CopyButton text={url} label={`Copy ${url}`} />
    </span>
  );
}
