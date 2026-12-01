import { useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dot, type DotState } from "../primitives/Dot.tsx";

type Copy = "idle" | "copied" | "failed";
const COPY_TEXT: Record<Copy, string> = { idle: "Copy", copied: "Copied", failed: "Copy failed" };
export const COPY_RESET_MS = 1500;

/** A bare hostname opens over https; a full URL stays as it is. */
export const addressUrl = (address: string) => (address.includes("://") ? address : `https://${address}`);

/** A hostname or URL with its status LED and a one-click copy of the full URL. */
export function AddressPill({ address, status }: { readonly address: string; readonly status: DotState }) {
  const [copy, setCopy] = useState<Copy>("idle");
  const url = addressUrl(address);

  useEffect(() => {
    if (copy === "idle") return;
    const timer = setTimeout(() => setCopy("idle"), COPY_RESET_MS);
    return () => clearTimeout(timer);
  }, [copy]);

  return (
    <span className="address">
      <Dot state={status} label={`${address} is ${status}`} />
      <a className="mono clip" href={url} target="_blank" rel="noreferrer">
        {address}
      </a>
      <Button
        size="sm"
        aria-label={`Copy ${url}`}
        onClick={() =>
          navigator.clipboard.writeText(url).then(
            () => setCopy("copied"),
            () => setCopy("failed"),
          )
        }
      >
        <span aria-live="polite">{COPY_TEXT[copy]}</span>
      </Button>
    </span>
  );
}
