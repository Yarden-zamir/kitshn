import { MapSharing } from "./MapSharing.tsx";
import { RecoveryUnavailable } from "./sharing-client.ts";
import { canonicalJson } from "@kitshn/core/client";
import { useContext, useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import type { IdentityEdit, IdentityReview, IdentitySharing, Proposal } from "./identity-sharing.ts";
import { reasonFor, Refusal } from "../ask/identity.ts";
import { ASK_HOLD_MS, useHold } from "../lib/reload.ts";

type Stage =
  | { kind: "editing" }
  | { kind: "checking" }
  | { kind: "failed"; message: string }
  | { kind: "review"; review: IdentityReview }
  | { kind: "saving" | "pending" | "checking receipt"; proposal: Proposal };

export function useIdentityReview(
  identity: IdentitySharing | undefined,
  onCommitted: (proposal: Proposal) => void,
  canConfirm: (proposal: Proposal) => boolean = () => true,
) {
  const runtime = useContext(MapSharing);
  const [stage, setStage] = useState<Stage>({ kind: "editing" });
  const lock = useRef(false);
  const busy = stage.kind === "saving" || stage.kind === "checking" || stage.kind === "checking receipt";
  const active = stage.kind !== "editing";
  const uncertain = stage.kind === "pending" || stage.kind === "checking receipt";
  // The browser keeps a change that was sent, and the Inbox continues it, so another view loses nothing.
  useHold(active, ASK_HOLD_MS);
  useHold(active && !uncertain);
  const back = () => {
    if (!busy && !uncertain) setStage({ kind: "editing" });
  };
  const failed = (message: string) => setStage({ kind: "failed", message });
  const allowed = (proposal: Proposal) =>
    identity?.extendedWrites &&
    canConfirm(proposal) &&
    identity.viewer === proposal.viewer &&
    identity.revision === proposal.revision &&
    (!("trust" in proposal) || identity.manageTrust);
  const start = async (edit: IdentityEdit, atOnce = false) => {
    if (!identity || lock.current || active) return;
    const proposal = {
      ...edit,
      revision: identity.revision,
      viewer: identity.viewer,
      requestId: crypto.randomUUID(),
    };
    if (!allowed(proposal)) return failed("Changes are unavailable. Reload access.");
    lock.current = true;
    setStage({ kind: "checking" });
    try {
      const expected = canonicalJson(proposal);
      const review = await identity.review(proposal);
      if (
        !review.reviewKey?.trim() ||
        canonicalJson(review.proposal) !== expected ||
        !review.effects.some((effect) => effect.trim())
      )
        return failed("The review did not match this change. Check access again.");
      if (atOnce && review.blocked === undefined) {
        lock.current = false;
        return await finish(review.proposal, review);
      }
      setStage({ kind: "review", review });
    } catch (error) {
      failed(reasonFor(error, "Could not review this change. Check your connection and try again."));
    } finally {
      lock.current = false;
    }
  };
  const finish = async (proposal: Proposal, review?: IdentityReview) => {
    if (!identity || lock.current || identity.viewer !== proposal.viewer) return;
    if (review && (!allowed(proposal) || review.blocked !== undefined)) return;
    lock.current = true;
    setStage({ kind: review ? "saving" : "checking receipt", proposal });
    try {
      const result = review ? await identity.commit(review) : await identity.status(proposal.requestId);
      if (result === "committed") {
        setStage({ kind: "editing" });
        onCommitted(proposal);
      } else if (result === "stale") failed("Access changed. Review the current settings again.");
      else setStage({ kind: "pending", proposal });
    } catch (error) {
      if (error instanceof RecoveryUnavailable)
        failed("Nothing sent. Allow browser storage to recover this change.");
      else if (error instanceof Refusal) failed(reasonFor(error, "Access changed. Review it again."));
      else setStage({ kind: "pending", proposal });
    } finally {
      lock.current = false;
    }
  };
  const review = stage.kind === "review" ? stage.review : null;
  const stale = review && !allowed(review.proposal);
  const controls = active && (
    <div className="identity-stack" aria-live="polite">
      {busy && (
        <p role="status">
          {stage.kind === "checking"
            ? "Checking this change…"
            : stage.kind === "saving"
              ? "Saving…"
              : "Checking the result…"}
        </p>
      )}
      {stage.kind === "failed" && <p role="alert">{stage.message}</p>}
      {stage.kind === "pending" && (
        <>
          <p role="status">Change unconfirmed. Check the result before trying again.</p>
          {runtime && (
            <Button variant="primary" onClick={runtime.openInbox}>
              Continue in Inbox
            </Button>
          )}
          <Button
            disabled={!identity || identity.viewer !== stage.proposal.viewer}
            onClick={() => void finish(stage.proposal)}
          >
            Check result
          </Button>
        </>
      )}
      {review && (
        <>
          <h3>Review changes</h3>
          {review.effects.map((effect, i) => (
            <p className="share-note" key={i}>
              {effect}
            </p>
          ))}
          {stale || review.blocked !== undefined ? (
            <p role="alert">{stale ? "Access changed. Check access again." : review.blocked}</p>
          ) : (
            <Button variant="primary" onClick={() => void finish(review.proposal, review)}>
              Confirm changes
            </Button>
          )}
        </>
      )}
      {!busy && !uncertain && <Button onClick={back}>Edit draft</Button>}
    </div>
  );
  return { active, busy, uncertain, controls, back, start };
}
