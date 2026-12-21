import type { RequestAction, RequestResponse, RequestView } from "@kitshn/core/client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Portrait } from "../primitives/Portrait.tsx";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { countdown } from "./model.ts";
import "./request.css";

export interface RequestPromptProps {
  readonly request: RequestView;
  readonly tray?: boolean;
  readonly verification?: { field: ReactNode; ready: boolean } | undefined;
  /** The authenticated host revalidates the review and handles challenges, including device code matching. */
  readonly onRespond: (response: RequestResponse) => Promise<void>;
  readonly onClose: () => void;
}

const labels = { approve: "Approve once", deny: "Deny request", verify: "Verify", attest: "Sign check" };
const outcomes = {
  ready: "Requirements met. Waiting for the caller.",
  consumed: "Request used. Check the result on the original device.",
  expired: "Request expired.",
  stale: "The request changed. Start a new request.",
  cancelled: "Request cancelled.",
  denied: "Request denied.",
};
const actions: Record<RequestView["rows"][number]["kind"], readonly RequestAction[]> = {
  approval: ["deny", "approve"],
  verification: ["verify"],
  "signed-check": ["attest"],
};

// Keep direction changes and invisible controls out of identifiers and caller-supplied copy.
export function RequestText({ value }: { readonly value: string }) {
  return <bdi>{value.replace(/[\p{Bidi_Control}\p{Cc}]/gu, (c) => (c === "\n" ? c : "�"))}</bdi>;
}

export function validThrough(request: RequestView) {
  return request.rows.reduce((end, row) => Math.min(end, row.validUntil ?? end), request.expiresAt);
}

export function useRequestClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, []);
  return now;
}

/** The host displays its authenticated account and HTTPS origin outside this untrusted review. */
export function RequestPrompt(props: RequestPromptProps) {
  return <Review key={JSON.stringify(props.request)} {...props} />;
}

function Review({ request, tray, verification, onRespond, onClose }: RequestPromptProps) {
  const now = useRequestClock();
  const [submission, setSubmission] = useState<"idle" | "busy" | "sent" | "failed">("idle");
  const locked = useRef(false);
  const outcome =
    request.state !== "pending"
      ? outcomes[request.state]
      : now >= request.expiresAt
        ? outcomes.expired
        : !(now < validThrough(request))
          ? "Verification expired. Refresh the request."
          : null;

  async function respond(response: RequestResponse) {
    if (locked.current || !(Date.now() < validThrough(request))) return;
    locked.current = true;
    setSubmission("busy");
    try {
      await onRespond(response);
      setSubmission("sent");
    } catch {
      locked.current = false;
      setSubmission("failed");
    }
  }

  return (
    <article className="request-review" aria-label="Request details">
      <header>
        <span className="label">Installation</span>
        <Button size="sm" onClick={onClose}>
          Close
        </Button>
        <strong className="mono">
          <RequestText value={request.installation} />
        </strong>
      </header>
      <div>
        {tray ? <Portrait id={request.caller} size={34} /> : <span className="label">Requested by</span>}
        <div>
          <strong>
            <RequestText value={request.caller} />
          </strong>
          {request.originDevice && (
            <>
              {" "}
              from <RequestText value={request.originDevice} />
            </>
          )}
        </div>
      </div>
      <section>
        <h2>
          <RequestText value={request.op} /> on <RequestText value={request.target} />
          {tray && "?"}
        </h2>
        {request.effects.length > 0 && (
          <ul>
            {request.effects.map((effect, i) => (
              <li key={i}>
                <RequestText value={effect} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <div>
        <span className="label">Caller’s command</span>
        <div className="request-command mono">
          <RequestText value={request.text} />
        </div>
      </div>
      {outcome ? (
        <strong role="status">{outcome}</strong>
      ) : (
        <div className="request-line">
          <strong>Requirements</strong>
          <span className="mono">Expires in {countdown(request.expiresAt - now)}</span>
        </div>
      )}
      {request.rows.map((row) => {
        const nonce = row.nonce;
        const choices =
          !outcome && request.state === "pending" && !row.answered && nonce
            ? actions[row.kind].filter((action) => row.actions.includes(action))
            : [];
        const expired = row.validUntil !== null && row.validUntil <= now;
        return (
          <section key={row.id} className="request-row">
            <div className="request-line">
              <span className="label">{row.kind === "signed-check" ? "Signed check" : row.kind}</span>
              <Tag tone={expired ? "stone" : row.answered ? "green" : "plain"}>
                {expired
                  ? "Expired"
                  : row.answered
                    ? "Met"
                    : outcome
                      ? "Unmet"
                      : choices.length
                        ? "Your turn"
                        : "Waiting"}
              </Tag>
            </div>
            <div>
              <RequestText value={row.label} />
            </div>
            {row.answered && !expired && row.validUntil !== null && !outcome && (
              <small>Valid for {countdown(row.validUntil - now)}</small>
            )}
            {choices.includes("verify") && (
              <small>
                Only verify a request you started. Check the code on the originating device when prompted.
              </small>
            )}
            {choices.includes("verify") && submission !== "sent" && verification?.field}
            {nonce && choices.length > 0 && submission !== "sent" && (
              <div className="request-actions">
                {choices.map((action) => (
                  <Button
                    key={action}
                    variant={action === "deny" ? "default" : "primary"}
                    disabled={submission === "busy" || (action === "verify" && verification?.ready === false)}
                    onClick={() => void respond({ requestId: request.id, rowId: row.id, nonce, action })}
                  >
                    {labels[action]}
                  </Button>
                ))}
              </div>
            )}
          </section>
        );
      })}
      {!outcome && submission === "busy" && <div role="status">Checking your response…</div>}
      {!outcome && submission === "sent" && <div role="status">Response sent. Waiting for an update.</div>}
      {!outcome && submission === "failed" && (
        <div role="alert">Response unconfirmed. Check the details before trying again.</div>
      )}
    </article>
  );
}
