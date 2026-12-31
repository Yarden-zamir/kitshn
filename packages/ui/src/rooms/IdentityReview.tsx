import { MapSharing } from "./MapSharing.tsx";
import { RecoveryUnavailable } from "../ask/sharing-client.ts";
import { canonicalJson, CHANGED_SINCE_READ } from "@kitshn/core/client";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { IdentityEdit, IdentityReview, IdentitySharing, Proposal } from "../ask/identity-sharing.ts";
import type { AskId, OpName, OpResult } from "@kitshn/core/client";
import { reasonFor, Refusal } from "../ask/identity.ts";
import { ASK_HOLD_MS, useHold } from "../lib/reload.ts";

type Stage =
  | { kind: "editing" }
  | { kind: "checking" }
  | { kind: "failed"; message: string }
  /** `seen`: the lines that the person read before. `added`: those that are new. `changed`: also when only one went. */
  | {
      kind: "review";
      review: IdentityReview;
      seen: readonly string[];
      added: readonly string[];
      changed: boolean;
      /** kitshn has a newer state of access, which this page may not have yet. */
      refused?: true;
    }
  | { kind: "pending" | "checking receipt"; proposal: Proposal }
  | { kind: "saving" };

const IN_INBOX =
  "Nothing changed yet. It happens by itself once everybody approved. If it needs your passkey, give it in the Inbox.";
const ENDED = "This change did not go ahead. Look at who has access before you share again.";

/** What somebody read: each line with what stands behind it, because a number can stay while its names change. */
const linesOf = ({ effects, details }: IdentityReview) =>
  effects.map((effect, i) => (details?.[i] === undefined ? effect : effect + "\n" + details[i]));

export function useIdentityReview(
  identity: IdentitySharing | undefined,
  /** `asked`: the request of a change that waits for an approval or a passkey first, so nothing changed yet. */
  onCommitted: (edit: IdentityEdit, asked?: AskId) => void,
  canConfirm: (proposal: Proposal) => boolean = () => true,
  /**
   * Sends the change as an ordinary call, which asks for a passkey or an approval by itself. null: it cannot say this
   * one. It runs on the stack of the click, so that the window of the passkey can open.
   */
  ordinary: (edit: IdentityEdit, review?: IdentityReview) => Promise<OpResult<OpName>> | null = () => null,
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
  /** Why the review that is read now does not count any more, so its answer opens none. */
  const over = useRef<string | null>(null);
  /** Ends a review that nobody can confirm any more, also one that is only read now. What was sent goes on. */
  const interrupt = (message: string) => {
    if (stage.kind !== "review" && stage.kind !== "checking") return;
    over.current = message;
    failed(message);
  };
  const allowed = (proposal: Proposal) =>
    identity?.extendedWrites &&
    canConfirm(proposal) &&
    identity.viewer === proposal.viewer &&
    identity.revision === proposal.revision &&
    (!("trust" in proposal) || identity.manageTrust);
  /** Reads what the change does now. `seen`: the lines that the person read before somebody else changed access. */
  const check = async (edit: IdentityEdit, seen: readonly string[] | null, atOnce = false) => {
    if (!identity || lock.current) return;
    const proposal: Proposal = {
      ...("trust" in edit ? { trust: edit.trust } : { wires: edit.wires }),
      revision: identity.revision,
      viewer: identity.viewer,
      requestId: crypto.randomUUID(),
    };
    if (!allowed(proposal)) return failed("You cannot make this change now. Look at who has access.");
    lock.current = true;
    over.current = null;
    if (seen === null) setStage({ kind: "checking" });
    try {
      const expected = canonicalJson(proposal);
      const review = await identity.review(proposal);
      if (over.current !== null) return failed(over.current);
      if (
        !review.reviewKey?.trim() ||
        canonicalJson(review.proposal) !== expected ||
        !review.effects.some((effect) => effect.trim())
      )
        return failed("The review did not match this change. Try it again.");
      if (atOnce && review.blocked === undefined) {
        lock.current = false;
        return await finish(review.proposal, review);
      }
      const read = linesOf(review);
      const added = seen === null ? [] : read.filter((each) => !seen.includes(each));
      const changed = seen !== null && (added.length > 0 || read.length !== seen.length);
      setStage({ kind: "review", review, seen: seen ?? read, added, changed });
    } catch (error) {
      failed(
        over.current ??
          reasonFor(error, "Could not review this change. Check your connection and try again."),
      );
    } finally {
      lock.current = false;
    }
  };
  const start = async (edit: IdentityEdit, atOnce = false) => {
    if (!active && !(atOnce && (await send(edit)))) await check(edit, null, atOnce);
  };
  /** false: the ordinary call cannot say this change, and nothing is sent. */
  const send = async (edit: IdentityEdit, review?: IdentityReview) => {
    if (lock.current) return true;
    const sent = ordinary(edit, review);
    if (sent === null) return false;
    lock.current = true;
    setStage({ kind: "saving" });
    try {
      const result = await sent;
      if (result.ok || "askId" in result) {
        setStage({ kind: "editing" });
        onCommitted(edit, result.ok ? undefined : result.askId);
      } else if (review && result.error.message === CHANGED_SINCE_READ)
        setStage({ kind: "review", review, seen: linesOf(review), added: [], changed: false, refused: true });
      else failed(result.error.message);
    } finally {
      lock.current = false;
    }
    return true;
  };
  const finish = async (proposal: Proposal, review?: IdentityReview) => {
    if (!identity || lock.current || identity.viewer !== proposal.viewer) return;
    if (review && (!allowed(proposal) || review.blocked !== undefined || (await send(proposal, review))))
      return;
    lock.current = true;
    setStage(review ? { kind: "saving" } : { kind: "checking receipt", proposal });
    try {
      const result = review ? await identity.commit(review) : await identity.status(proposal.requestId);
      if (result === "committed") {
        setStage({ kind: "editing" });
        onCommitted(proposal);
      } else if (result === "stale") {
        lock.current = false;
        await check(proposal, review ? linesOf(review) : null);
      } else setStage({ kind: "pending", proposal });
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
  const receipt =
    stage.kind === "pending"
      ? runtime?.receipts.find(({ id }) => id === stage.proposal.requestId)
      : undefined;
  const ended = receipt?.state === "committed" || receipt?.state === "stale" ? receipt.state : null;
  const end = useEffectEvent((how: "committed" | "stale") => {
    if (stage.kind !== "pending") return;
    if (how === "stale") return failed(ENDED);
    setStage({ kind: "editing" });
    onCommitted(stage.proposal);
  });
  useEffect(() => {
    if (ended !== null) end(ended);
  }, [ended]);
  const stale = review !== null && !allowed(review.proposal);
  // New lines came in under the finger, so the button rests for a moment.
  const news = stage.kind === "review" && stage.changed ? stage.review.reviewKey : null;
  const [read, setRead] = useState<string | null>(null);
  useEffect(() => {
    if (news === null) return;
    const timer = setTimeout(() => setRead(news), 1000);
    return () => clearTimeout(timer);
  }, [news]);
  // Somebody else changed access meanwhile. The same change is read again by itself, so nobody has to start over.
  // It also runs after each review, because the map can move on while one is read.
  const moved = review !== null && identity !== undefined && identity.revision !== review.proposal.revision;
  useEffect(() => {
    if (!moved || stage.kind !== "review") return;
    // New lines count as read once the button was ready. Until then their marks stay.
    void check(review.proposal, news !== null && read !== news ? stage.seen : linesOf(review));
  }, [moved, identity?.revision, review]);
  // The new state comes a moment after the refusal, and the effect above reads it. Not each change brings one.
  const refused = stage.kind === "review" && stage.refused === true;
  const readAnyway = useEffectEvent(() => void (review && check(review.proposal, linesOf(review))));
  useEffect(() => {
    if (!refused || moved) return;
    const timer = setTimeout(readAnyway, 1000);
    return () => clearTimeout(timer);
  }, [refused, moved]);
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
          <p role="status">
            {(receipt?.state ?? "unknown") === "unknown"
              ? "Change unconfirmed. Check the result before trying again."
              : IN_INBOX}
          </p>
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
          {news !== null && <p role="status">Somebody changed access meanwhile. This is what happens now.</p>}
          {review.effects.map((effect, i) => {
            const detail = review.details?.[i];
            const says = (
              <>
                {stage.kind === "review" && stage.added.includes(linesOf(review)[i]!) && (
                  <Tag tone="accent">New</Tag>
                )}{" "}
                {effect}
              </>
            );
            return detail === undefined ? (
              <p className="share-note" key={i}>
                {says}
              </p>
            ) : (
              <details className="share-note review-line" key={i}>
                <summary>{says}</summary>
                {detail.split("\n").map((text) => (
                  <p key={text}>{text}</p>
                ))}
              </details>
            );
          })}
          {review.blocked !== undefined ? (
            <p role="alert">{review.blocked}</p>
          ) : (
            <Button
              variant="primary"
              disabled={stale || refused || (news !== null && read !== news)}
              onClick={() => void finish(review.proposal, review)}
            >
              {stale || refused ? "Checking again…" : "Confirm changes"}
            </Button>
          )}
        </>
      )}
      {!busy && !uncertain && <Button onClick={back}>Back</Button>}
    </div>
  );
  return { active, busy, uncertain, controls, back, start, interrupt };
}
