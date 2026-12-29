import { noRequest, type AskId, type OpOutput, type OpResult } from "@kitshn/core/client";
import { HISTORY_KEPT } from "@kitshn/core/history";
import { startTransition, useEffect, useReducer, useRef, useState } from "react";
import { loginPromptAction, loginPromptText, useLoginPrompt } from "../lib/login-prompt.tsx";
import { isPasskeyRefusal, OpTransportError } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Toast } from "../primitives/Toast.tsx";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.tsx";
import { revisionOf } from "./consequences.ts";
import { Gone } from "./Decision.tsx";
import {
  DURATIONS,
  statusAt,
  targetName,
  wants,
  type AskAnswer,
  type AskState,
  type AskView,
} from "./model.ts";
import { EMPTY_QUEUE, nextPending, queueReducer } from "./queue.ts";
import type { AskSource } from "./source.ts";
import { useHold } from "../lib/reload.ts";
import { onTabVisible, tabHidden } from "../lib/visible.ts";

/** Shorter than the 7 s of an edited value: an approval delays somebody who waits. */
export const UNDO_MS = 5_000;

type Decision = "undo" | "commit" | "flush";
type UndoWindow = {
  readonly askId: AskId;
  /** What the approver read (`revisionOf`): the answer is for nothing else. */
  readonly revision: string;
  readonly decide: (decision: Decision) => void;
  readonly setPaused: (paused: boolean) => void;
};
/** The answer in its open Undo window. A notice never replaces it, so a failure of one Ask keeps the Undo of another. */
type UndoToast = { readonly text: string; readonly askId: AskId } | null;
type Notice = { readonly text: string } | { readonly retry: AskAnswer; readonly revision: string } | null;
type Load =
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly message: string };

const answerState = (input: AskAnswer, data: OpOutput<"ask.answer">): AskState => {
  if (input.answer === "deny") return { status: "denied", by: "you", byYou: true };
  const { askId: _askId, answer: _answer, choice: placeId, ...scopes } = input;
  const choice = { ...scopes, ...(placeId !== undefined && { selectedPlaceId: placeId }) };
  const approved = { status: "approved", by: "you", byYou: true, choice } as const;
  return {
    ...approved,
    ...(data.job && { job: data.job }),
    wire: data.grants
      ? { kind: "grants", grants: data.grants }
      : { kind: input.duration === "once" ? "none" : "unknown" },
  };
};

const failure = (result: OpResult<"ask.answer">) =>
  result.ok
    ? null
    : "askId" in result
      ? "This answer needs another approval, which kitshn never does."
      : result.error.message;

/**
 * The current time, stepped every `stepMs` as a low-priority transition so background ticks never block input. The
 * clock of a hidden tab stands still.
 */
export function useNow(stepMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const step = () => startTransition(() => setNow(Date.now()));
    const timer = setInterval(() => {
      if (!tabHidden()) step();
    }, stepMs);
    const stopVisible = onTabVisible(step);
    return () => {
      clearInterval(timer);
      stopVisible();
    };
  }, [stepMs]);
  return now;
}

export interface AskAppProps {
  readonly askId: AskId;
  readonly source: AskSource;
  /** The map already owns this queue and its socket. */
  readonly embedded?: readonly AskView[];
  /** The first Ask came while the person looked at this screen, so its buttons rest first. */
  readonly arriving?: boolean;
  /** The parts of a first deploy, which the page loads on their own. */
  readonly deployOf?: ApprovalCardProps["deployOf"];
  /** Where the Inbox can take the approver from the caller or target. */
  readonly nav?: ApprovalCardProps["nav"];
}

const CLOSED =
  "This request is closed. It was decided, the caller canceled it, or something that it decides on changed.";

export function AskApp({ askId, source, embedded, arriving = false, deployOf, nav }: AskAppProps) {
  const [queue, dispatch] = useReducer(queueReducer, EMPTY_QUEUE);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [notice, setNotice] = useState<Notice>(null);
  const [undoToast, setUndoToast] = useState<UndoToast>(null);
  const asks = queue.asks;
  const pendingIds = useRef<readonly AskId[]>([]);
  pendingIds.current = asks.flatMap((ask) => (ask.state.status === "pending" ? [ask.id] : []));
  /** The Asks with an answer or a revoke on its way. The others stay open for a decision. */
  const [sending, setSending] = useState<readonly AskId[]>([]);
  const undo = useRef<UndoWindow | null>(null);
  /** The approver moved to another Ask on this screen, so its buttons rest first. */
  const [moved, setMoved] = useState(arriving);
  // An answer that is not sent, or that waits for its reply or a passkey.
  useHold(undoToast !== null || sending.length > 0 || (notice !== null && "retry" in notice));
  const now = useNow(1000);
  const loginPrompt = useLoginPrompt();

  const reload = () => {
    setLoad({ status: "loading" });
    source.load(askId).then(
      (list) => {
        dispatch({ type: "loaded", asks: list, askId });
        setLoad({ status: "ready" });
      },
      (error: unknown) => setLoad({ status: "failed", message: String(error) }),
    );
  };
  /** Drops a queued answer when its Ask is not what the approver read any more. */
  const recheck = (latest: AskView | null | undefined) => {
    const waiting = undo.current;
    if (waiting === null || latest === null) return;
    const text =
      latest?.state.status === "pending"
        ? revisionOf(latest) === waiting.revision
          ? null
          : "The request changed, so nothing was sent. Look at it again."
        : latest?.state.status === "outdated"
          ? "The request ended before your answer, so nothing was sent."
          : "Someone else answered this request first.";
    if (text === null) return;
    waiting.decide("undo");
    setNotice({ text });
  };
  useEffect(() => {
    if (embedded === undefined) return reload();
    recheck(undo.current && embedded.find((each) => each.id === undo.current?.askId));
    dispatch({ type: "embedded", asks: embedded, askId });
    setLoad({ status: "ready" });
  }, [askId, source, embedded]);

  useEffect(
    () =>
      embedded !== undefined
        ? undefined
        : source.subscribe(
            (ask) => {
              dispatch({ type: "live", ask });
              if (undo.current?.askId === ask.id) recheck(ask);
            },
            askId,
            () => pendingIds.current,
          ),
    [source, askId, embedded !== undefined],
  );

  useEffect(() => {
    const flush = () => undo.current?.decide("flush");
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      undo.current?.decide("undo");
    };
  }, []);

  const unreached = (error: unknown, what: string) =>
    setNotice({
      text:
        error instanceof OpTransportError && error.status === 401
          ? error.message
          : `Could not confirm the ${what}. Refresh before retrying.`,
    });

  const track = (askId: AskId) => setSending((list) => [...list, askId]);
  const untrack = (askId: AskId) => setSending((list) => list.filter((id) => id !== askId));

  const send = async (input: AskAnswer, revision: string, passkey: boolean, keepalive: boolean) => {
    try {
      track(input.askId);
      const result = await source.answer(input, { passkey, keepalive });
      // Undo can expire on a timer or another Ask's click. Neither authorizes a passkey retry.
      if (!passkey && !keepalive && isPasskeyRefusal(result)) {
        setNotice({ retry: input, revision });
        return;
      }
      const message = failure(result);
      if (result.ok) {
        dispatch({ type: "answered", id: input.askId, state: answerState(input, result.data) });
        return;
      }
      // The screen can be older than what refused the answer. An ended request says so itself.
      const fresh = keepalive
        ? undefined
        : await source.load(input.askId).then(
            (list) => list.find((each) => each.id === input.askId),
            () => undefined,
          );
      if (fresh && fresh.state.status !== "pending") dispatch({ type: "live", ask: fresh });
      if (fresh?.state.status !== "outdated") setNotice({ text: message! });
    } catch (error) {
      unreached(error, "answer");
    } finally {
      untrack(input.askId);
    }
  };

  /**
   * Sends an approval over the passkey route, with no Undo window: the passkey asks for FaceID or TouchID first. Call
   * it on the stack of the click: when the page knows the passkey login is missing, it opens the popup at once, so one
   * click logs in and approves (a browser blocks a popup that opens after an `await`).
   */
  const answerWithPasskey = async (input: AskAnswer, revision: string) => {
    const login = source.preparePasskey?.() ?? null;
    setNotice(null);
    track(input.askId);
    try {
      await login;
      await send(input, revision, true, false);
    } catch (error) {
      unreached(error, "answer");
    } finally {
      untrack(input.askId);
    }
  };

  const onAnswer = (input: AskAnswer, ask: AskView) => {
    // The clock on screen steps once a second and stops in a background tab.
    if (statusAt(ask, Date.now()) !== "pending") return;
    const revision = revisionOf(ask);
    undo.current?.decide("commit");
    // The Undo of the earlier answer is gone now, also while its send still waits (on a login, say).
    setUndoToast(null);
    setNotice(null);
    if (input.answer === "approve" && ask.needsPasskey) {
      void answerWithPasskey(input, revision);
      return;
    }
    // Outside the transition: an update inside an async action waits for the action to end.
    setUndoToast({
      text:
        input.answer === "deny"
          ? "Denial queued"
          : ask.op === "client.grant"
            ? "App access approval queued"
            : `Approval queued · ${DURATIONS[input.duration].label}`,
      askId: input.askId,
    });
    void (async () => {
      const decision = await new Promise<Decision>((resolve) => {
        let remaining = UNDO_MS;
        let startedAt = Date.now();
        let paused = loginPrompt !== null;
        let done = false;
        let timer: ReturnType<typeof setTimeout> | null = paused
          ? null
          : setTimeout(() => finish("commit"), remaining);
        const finish = (value: Decision) => {
          if (done) return;
          done = true;
          if (timer !== null) clearTimeout(timer);
          timer = null;
          resolve(value);
        };
        undo.current = {
          askId: input.askId,
          revision,
          decide: finish,
          setPaused: (next) => {
            if (done || paused === next) return;
            paused = next;
            if (next) {
              if (timer !== null) clearTimeout(timer);
              timer = null;
              remaining = Math.max(0, remaining - (Date.now() - startedAt));
            } else {
              startedAt = Date.now();
              timer = setTimeout(() => finish("commit"), remaining);
            }
          },
        };
      });
      if (undo.current?.askId === input.askId) undo.current = null;
      // Not a transition: one would wait for the send below, and keep a dead Undo next to a login prompt.
      setUndoToast((current) => (current?.askId === input.askId ? null : current));
      if (decision !== "undo") await send(input, revision, false, decision === "flush");
    })();
  };

  const onRevoke = async (ask: AskView) => {
    if (ask.state.status !== "approved") return;
    track(ask.id);
    try {
      let result = await source.revoke(ask.id);
      if (isPasskeyRefusal(result)) result = await source.revoke(ask.id, true);
      if (result.ok && result.data.grants)
        dispatch({ type: "revoked", id: ask.id, grants: result.data.grants });
      else setNotice({ text: failure(result) ?? "Could not confirm the revoke. Refresh before retrying." });
    } catch (error) {
      unreached(error, "revoke");
    } finally {
      untrack(ask.id);
    }
  };

  // Hold the Undo window open while a login prompt hides its toast, so the user never loses the chance to undo.
  useEffect(() => {
    undo.current?.setPaused(loginPrompt !== null);
  }, [loginPrompt]);
  const shownUndo = loginPrompt === null ? undoToast : null;
  const ask = asks[queue.index];
  const retry = notice && "retry" in notice && notice.retry;
  const original =
    retry &&
    asks.find(
      (item) =>
        item.id === retry.askId && statusAt(item, now) === "pending" && revisionOf(item) === notice.revision,
    );
  const go = (index: number) => {
    setMoved(true);
    dispatch({ type: "go", index });
  };
  const following = nextPending(asks, queue.index, now);
  const waiting = asks.filter((item, at) => at !== queue.index && statusAt(item, now) === "pending").length;
  const next = waiting > 0 ? { count: waiting, go: () => go(following) } : null;
  const queued = ask !== undefined && undoToast?.askId === ask.id;
  const busyRef = useRef(false);
  busyRef.current = sending.length > 0;
  // Check the passkey login before the click, and again on tab return, so one click opens the popup when it must.
  const wantsPasskey = ask?.state.status === "pending" && ask.needsPasskey;
  useEffect(() => {
    if (!wantsPasskey) return;
    const probe = () => {
      if (!busyRef.current) source.probePasskey?.();
    };
    probe();
    const onVisible = () => {
      if (document.visibilityState === "visible") probe();
    };
    window.addEventListener("focus", probe);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", probe);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [wantsPasskey, source]);
  const notices = (
    <>
      {loginPrompt && (
        <Toast
          action={
            loginPrompt.status === "ready"
              ? { label: loginPromptAction(loginPrompt), onClick: loginPrompt.open }
              : undefined
          }
          onDismiss={loginPrompt.cancel}
        >
          {loginPromptText(loginPrompt)}
        </Toast>
      )}
      {notice && "text" in notice && <Toast onDismiss={() => setNotice(null)}>{notice.text}</Toast>}
      {retry && original && !loginPrompt && (
        <Toast
          action={{ label: "Use passkey", onClick: () => void answerWithPasskey(retry, notice.revision) }}
          onDismiss={() => setNotice(null)}
        >
          {retry.answer === "approve" ? "Approve" : "Deny"}: {original.caller.name} wants to {wants(original)}
        </Toast>
      )}
      {shownUndo && !queued && (
        <Toast action={{ label: "Undo", onClick: () => undo.current?.decide("undo") }}>
          {asks.filter((item) => item.id === shownUndo.askId).map(targetName)} · {shownUndo.text}
        </Toast>
      )}
    </>
  );
  if (load.status === "loading") return <p className="ask-note">Loading the request…</p>;
  if (load.status === "failed")
    return (
      <div className="ask-note">
        <p>Could not load this request: {load.message}</p>
        <Button onClick={reload}>Retry</Button>
      </div>
    );
  if (!ask)
    return asks.length === 0 && embedded ? (
      <p className="ask-note">No requests wait for you.</p>
    ) : (
      <Gone
        // A link opens its request also after its end, so kitshn has none for it.
        text={embedded ? CLOSED : (source.noSuch?.() ?? noRequest(HISTORY_KEPT.days))}
        actions={
          next && (
            <Button variant="primary" onClick={next.go}>
              Next ({next.count})
            </Button>
          )
        }
      />
    );
  return (
    <ApprovalCard
      key={ask.id}
      ask={ask}
      position={queue.index}
      total={asks.length}
      now={now}
      busy={sending.includes(ask.id)}
      sent={
        queued
          ? {
              text: undoToast.text,
              undo: shownUndo ? () => undo.current?.decide("undo") : undefined,
            }
          : sending.includes(ask.id) && ask.state.status === "pending"
            ? { text: "Pending…" }
            : null
      }
      arriving={moved}
      next={next}
      notice={notices}
      onAnswer={(input) => onAnswer(input, ask)}
      onRevoke={() => void onRevoke(ask)}
      onGo={go}
      nav={nav}
      {...(deployOf === undefined ? {} : { deployOf })}
    />
  );
}
