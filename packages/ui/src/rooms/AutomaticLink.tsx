import type { DropOps, DropResult } from "./drop/types.ts";
import { AUTOMATIC_SITE_HOST } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";

export function checkSiteLink(ops: Pick<DropOps, "plugin">, route: NonNullable<DropResult["route"]>) {
  return verifiedLink(route, async (observed) => {
    const { cardId, revision } = route;
    const result = await ops.plugin("release.activate", { cardId, revision, observed });
    return result.ok && (result.data as { state: string }).state === "confirmed";
  });
}

async function verifiedLink(
  route: {
    confirmed: boolean;
    automatic: string | null;
    revision: string;
  },
  confirm?: (receipt: string) => Promise<boolean>,
) {
  if ((!route.confirmed && !confirm) || !route.automatic || !AUTOMATIC_SITE_HOST.test(route.automatic))
    return null;
  const url = "https://" + route.automatic + "/";
  const reply = await fetch(url, {
    method: "HEAD",
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (reply?.status !== 200 || reply.headers.get("x-kitshn-release") !== route.revision) return null;
  if (route.confirmed) return url;
  const receipt = reply.headers.get("x-kitshn-observed");
  return receipt && (await confirm?.(receipt)) ? url : null;
}

export function AddressText({ value }: { value: string }) {
  const dot = value.indexOf(".");
  return (
    <span className="mono">
      {value.slice(0, dot + 1)}
      <wbr />
      {value.slice(dot + 1)}
    </span>
  );
}

export function AutomaticLink({ automatic, revision }: { automatic: string; revision: string }) {
  const [state, setState] = useState<"idle" | "checking" | "failed" | { url: string }>("idle");
  return (
    <div className="card-panel-row">
      {typeof state === "object" ? (
        <>
          <a href={state.url} target="_blank" rel="noreferrer">
            <AddressText value={automatic} />
          </a>
          <CopyButton text={state.url} label="Copy link" idle="Copy link" />
        </>
      ) : (
        <>
          <Button
            size="sm"
            disabled={state === "checking"}
            onClick={async () => {
              setState("checking");
              const url = await verifiedLink({ confirmed: true, automatic, revision });
              setState(url ? { url } : "failed");
            }}
          >
            {state === "checking" ? "Checking…" : "Check automatic address"}
          </Button>
          {state === "failed" && (
            <span role="status">This browser could not confirm the current revision.</span>
          )}
        </>
      )}
    </div>
  );
}
