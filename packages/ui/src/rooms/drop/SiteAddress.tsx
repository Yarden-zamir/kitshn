import { AddressText, checkSiteLink } from "../AutomaticLink.tsx";
import type { BuiltinOutput, RoomId } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Checkbox } from "../../primitives/Toggle.tsx";
import { CopyButton } from "../../primitives/CopyButton.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { pluginData } from "../../lib/plugin-op.ts";
import type { DropOps, DropResult } from "./types.ts";

type Review = BuiltinOutput<"release.address">;
type Mode = "automatic" | "custom" | "save";
type Choice = { mode: Mode; host: string; confirmed: boolean };

export function useSiteAddress(
  ops: DropOps,
  room: RoomId | null,
  preferred: string | undefined,
  disabled: boolean,
  noIndex = false,
) {
  const [request, setRequest] = useState(0);
  const [answer, setAnswer] = useState<{ room: RoomId; request: number; review: Review | null }>();
  const [choice, setChoice] = useState<Choice & { review: Review }>();
  useEffect(() => {
    setAnswer(undefined);
    if (!room) return;
    let current = true;
    void ops
      .plugin("release.address", { roomId: room })
      .then(pluginData)
      .then((data) => {
        if (current) setAnswer({ room, request, review: data as Review });
      })
      .catch(() => {
        if (current) setAnswer({ room, request, review: null });
      });
    return () => {
      current = false;
    };
  }, [ops, room, request]);
  const review = room && answer?.room === room && answer.request === request ? answer.review : undefined;
  if (!review)
    return {
      ready: !room,
      controls: room && (
        <div className="drop-section" role="status">
          {review === null ? (
            <>
              <p className="drop-note">Could not verify Room access. Your files are still here.</p>
              <Button onClick={() => setRequest(request + 1)}>Check again</Button>
            </>
          ) : (
            "Checking Room access…"
          )}
        </div>
      ),
    };
  const value: Choice =
    choice?.review === review
      ? choice
      : {
          mode: preferred ? "custom" : !noIndex && review.automatic ? "automatic" : "save",
          host: preferred ?? "",
          confirmed: false,
        };
  const update = (next: Partial<Choice>) => setChoice({ ...value, ...next, review });
  const { mode, confirmed, host } = value;
  const automatic = mode === "automatic" ? review.automatic : null;
  const hostname = mode === "custom" ? host.trim() : null;
  const controls = (
    <section className="drop-section site-address">
      <span className="label">Address</span>
      <div role="group" aria-label="Address" className="site-address-options">
        {(["automatic", "custom", "save"] as const).map((id) => (
          <Button
            key={id}
            size="sm"
            pressed={mode === id}
            disabled={disabled || (id === "automatic" && (noIndex || !review.automatic))}
            onClick={() => update({ mode: id, confirmed: false })}
          >
            {id === "automatic" ? "Automatic" : id === "custom" ? "Custom domain" : "Save without a link"}
          </Button>
        ))}
      </div>
      {automatic && (
        <>
          <strong>
            <AddressText value={automatic} />
          </strong>
          <p className="drop-description">
            Uses one Cloudflare Worker · {review.remaining} automatic addresses left in this installation.
          </p>
        </>
      )}
      {noIndex && <p className="drop-description">An automatic address needs index.html at the root.</p>}
      {review.reason && <p className="drop-description">{review.reason}</p>}
      {!noIndex && review.public && !review.automatic && review.canPublish && (
        <Button size="sm" disabled={disabled} onClick={() => setRequest(request + 1)}>
          Check automatic address again
        </Button>
      )}
      <span className="label">Who can open it</span>
      {review.public ? (
        <>
          <strong>Anyone can open this</strong>
          {review.canPublish ? (
            <Checkbox
              disabled={disabled}
              checked={confirmed}
              onChange={(e) => update({ confirmed: e.target.checked })}
              label={mode === "save" ? "Save in this public Room" : "Publish for everyone"}
            />
          ) : (
            <p className="drop-note">Choose another Room or ask the owner to publish.</p>
          )}
        </>
      ) : (
        <p className="drop-description">
          Only people with access through this Room. Saving keeps its current permissions.
        </p>
      )}
    </section>
  );
  return {
    controls,
    refresh: () => setRequest(request + 1),
    ready: review.canPublish && (!review.public || confirmed) && hostname !== "",
    mode,
    hostname,
    setHost: (host: string) => update({ host, confirmed: false }),
    review: {
      audience: review.audience,
      confirmedPublic: confirmed,
      automatic,
      ...(automatic && review.proposal ? { proposal: review.proposal } : {}),
    },
  };
}

type Route = NonNullable<DropResult["route"]>;
export function SiteOutcome({
  route,
  initialLink,
  ops,
  onClose,
}: {
  route: Route;
  initialLink: string | null;
  ops: DropOps;
  onClose: () => void;
}) {
  const [link, setLink] = useState(initialLink);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();

  const retry = async () => {
    setChecking(true);
    setError(undefined);
    try {
      const { cardId, revision } = route;
      const data = pluginData(await ops.plugin("release.activate", { cardId, revision })) as {
        state: string;
      };
      setLink(await checkSiteLink(ops, { ...route, confirmed: data.state === "confirmed" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check Activity for the current release.");
    } finally {
      setChecking(false);
    }
  };
  return (
    <Dialog
      open
      heading={link ? "Site published" : "Routing unconfirmed"}
      onClose={onClose}
      className="drop-dialog"
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {link ? (
            <CopyButton text={link} label="Copy link" idle="Copy link" />
          ) : (
            <Button variant="primary" disabled={checking} onClick={() => void retry()}>
              {checking ? "Checking…" : "Check routing"}
            </Button>
          )}
        </>
      }
    >
      <div className="drop-section site-address" role="status">
        {link ? (
          <>
            <strong>Anyone can open this</strong>
            <a className="mono" href={link} target="_blank" rel="noreferrer">
              <AddressText value={link} />
            </a>
            <p className="drop-description">This browser reached the published revision.</p>
          </>
        ) : (
          <>
            <p>
              The upload finished. This browser could not verify the current revision. Check the address again
              without uploading another copy.
            </p>
            {error && <p className="drop-note">{error}</p>}
          </>
        )}
      </div>
    </Dialog>
  );
}
