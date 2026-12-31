import { canonicalJson, CHANGED_SINCE_READ, endsIn, localTimeZone } from "@kitshn/core/client";
import { useEffect, useEffectEvent, useRef, useState } from "react";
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
  | { kind: "saving" };

/** What somebody read: each line with what stands behind it, because a number can stay while its names change. */
const linesOf = ({ effects, details }: IdentityReview) =>
  effects.map((effect, i) => (details?.[i] === undefined ? effect : effect + "\n" + details[i]));

/** What to say when no answer came, or one that nobody can use. Only the first is about the connection. */
const unread = (error: unknown) =>
  error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")
    ? "Could not review this change. Check your connection and try again."
    : "kitshn could not say what this change does. Try it again.";

/**
 * A change that somebody reads before they send it. It stays while others change the map: the Worker compares what the person
 * read with what the change does as it arrives, so nothing here waits for the newest map.
 */
export function useIdentityReview(
  identity: IdentitySharing | undefined,
  /** `asked`: the request of a change that waits for an approval or a passkey first, so nothing changed yet. */
  onCommitted: (edit: IdentityEdit, asked?: AskId) => void,
  /**
   * Sends the change as an ordinary call, which asks for a passkey or an approval by itself. It runs on the stack of the
   * click, so that the window of the passkey can open.
   */
  call: (edit: IdentityEdit, review?: IdentityReview) => Promise<OpResult<OpName>>,
  canConfirm: (proposal: Proposal) => boolean = () => true,
) {
  const [stage, setStage] = useState<Stage>({ kind: "editing" });
  /** Only one goes out at a time. */
  const sending = useRef(false);
  /** Which read of a review counts. A newer one, Confirm or Back takes its place. */
  const reading = useRef(0);
  /** The read that is under way. */
  const running = useRef(0);
  const busy = stage.kind === "saving" || stage.kind === "checking";
  const active = stage.kind !== "editing";
  useHold(active, ASK_HOLD_MS);
  useHold(active);
  const back = () => {
    if (busy) return;
    // The review can be read again just now, and that answer opens nothing any more.
    reading.current += 1;
    setStage({ kind: "editing" });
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
    (!("trust" in proposal) || identity.changesTrust);
  /** Reads what the change does now. `seen`: the lines that the person read before somebody else changed access. */
  const check = async (edit: IdentityEdit, seen: readonly string[] | null) => {
    if (!identity || sending.current) return;
    // With a change every second, each read ends before the next one begins. Otherwise none would ever count.
    if (seen !== null && running.current === reading.current) return;
    const proposal: Proposal = {
      ...("trust" in edit ? { trust: edit.trust } : { wires: edit.wires }),
      revision: identity.revision,
      viewer: identity.viewer,
      requestId: crypto.randomUUID(),
    };
    if (!allowed(proposal)) return failed("You cannot make this change now. Look at who has access.");
    const turn = ++reading.current;
    running.current = turn;
    over.current = null;
    if (seen === null) setStage({ kind: "checking" });
    try {
      const expected = canonicalJson(proposal);
      const review = await identity.review(proposal);
      if (turn !== reading.current) return;
      running.current = 0;
      if (over.current !== null) return failed(over.current);
      if (
        !review.reviewKey?.trim() ||
        canonicalJson(review.proposal) !== expected ||
        !review.effects.some((effect) => effect.trim())
      )
        return failed("The review did not match this change. Try it again.");
      const read = linesOf(review);
      const added = seen === null ? [] : read.filter((each) => !seen.includes(each));
      const changed = seen !== null && (added.length > 0 || read.length !== seen.length);
      setStage({ kind: "review", review, seen: seen ?? read, added, changed });
    } catch (error) {
      if (turn !== reading.current) return;
      running.current = 0;
      // The page itself ended this read, such as with its login. That says nothing about the change.
      if (error instanceof DOMException && error.name === "AbortError") return setStage({ kind: "editing" });
      // What the person reads still counts, and Confirm says it if it does not.
      if (seen !== null && !refused && !(error instanceof Refusal)) return;
      failed(over.current ?? reasonFor(error, unread(error)));
    }
  };
  const start = async (edit: IdentityEdit, atOnce = false) => {
    if (active) return;
    if (atOnce) await send(edit);
    else await check(edit, null);
  };
  const send = async (edit: IdentityEdit, review?: IdentityReview) => {
    if (sending.current) return;
    reading.current += 1;
    const sent = call(edit, review);
    sending.current = true;
    setStage({ kind: "saving" });
    try {
      const result = await sent;
      if (result.ok || "askId" in result) {
        setStage({ kind: "editing" });
        onCommitted(edit, result.ok ? undefined : result.askId);
      } else if (review && result.error.message === CHANGED_SINCE_READ)
        setStage({ kind: "review", review, seen: linesOf(review), added: [], changed: false, refused: true });
      else failed(result.error.message);
    } catch (error) {
      failed(reasonFor(error, "Change unconfirmed. Look at who has access before you try again."));
    } finally {
      sending.current = false;
    }
  };
  const review = stage.kind === "review" ? stage.review : null;
  const refused = stage.kind === "review" && stage.refused === true;
  const stale = review !== null && !allowed(review.proposal);
  // New lines came in under the finger, so the button rests for a moment.
  const news = stage.kind === "review" && stage.changed ? canonicalJson(linesOf(stage.review)) : null;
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
  const readAnyway = useEffectEvent(() => void (review && check(review.proposal, linesOf(review))));
  useEffect(() => {
    if (!refused || moved) return;
    const timer = setTimeout(readAnyway, 1000);
    return () => clearTimeout(timer);
  }, [refused, moved]);
  const controls = active && (
    <div className="identity-stack" aria-live="polite">
      {busy && <p role="status">{stage.kind === "checking" ? "Checking this change…" : "Saving…"}</p>}
      {stage.kind === "failed" && <p role="alert">{stage.message}</p>}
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
                {endsIn(effect, localTimeZone())}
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
              onClick={() => void send(review.proposal, review)}
            >
              {stale || refused ? "Checking again…" : "Confirm changes"}
            </Button>
          )}
        </>
      )}
      {!busy && <Button onClick={back}>Back</Button>}
    </div>
  );
  return { active, busy, controls, back, start, interrupt };
}
