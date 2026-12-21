import type { AskId, OpOutput, OpResult } from "@kitshn/core/client";
import { startTransition, useEffect, useReducer, useRef, useState, useTransition } from "react";
import { loginPromptAction, loginPromptText, useLoginPrompt } from "../lib/login-prompt.tsx";
import { isPasskeyRefusal, OpTransportError } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.tsx";
import { DURATIONS, statusAt, targetName, type AskAnswer, type AskState, type AskView } from "./model.ts";
import { EMPTY_QUEUE, queueReducer } from "./queue.ts";
import type { AskSource } from "./source.ts";
import { useHold } from "../lib/reload.ts";
import { onTabVisible, tabHidden } from "../lib/visible.ts";

export const UNDO_MS = 5_000;

type Decision = "undo" | "commit" | "flush";
type UndoWindow = {
  readonly askId: AskId;
  readonly decide: (decision: Decision) => void;
  readonly setPaused: (paused: boolean) => void;
};
/** The open Undo window's toast. A notice never replaces it, so a failure of one Ask keeps the Undo of another. */
type UndoToast = { readonly text: string; readonly askId: AskId } | null;
type Notice = { readonly text: string } | { readonly retry: AskAnswer } | null;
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
  /** The parts of a first deploy, which the page loads on their own. */
  readonly deployOf?: ApprovalCardProps["deployOf"];
  /** Where the Inbox can take the approver from the caller or target. */
  readonly nav?: ApprovalCardProps["nav"];
}

export function AskApp({ askId, source, embedded, deployOf, nav }: AskAppProps) {
  const [queue, dispatch] = useReducer(queueReducer, EMPTY_QUEUE);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [notice, setNotice] = useState<Notice>(null);
  const [undoToast, setUndoToast] = useState<UndoToast>(null);
  const [busy, startBusy] = useTransition();
  const asks = queue.asks;
  const pendingIds = useRef<readonly AskId[]>([]);
  pendingIds.current = asks.flatMap((ask) => (ask.state.status === "pending" ? [ask.id] : []));
  const [sending, setSending] = useState<readonly AskId[]>([]);
  const undo = useRef<UndoWindow | null>(null);
  // An answer that is not sent, or that waits for its reply or a passkey.
  useHold(undoToast !== null || busy || sending.length > 0 || (notice !== null && "retry" in notice));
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
  useEffect(() => {
    if (embedded === undefined) return reload();
    const waiting = undo.current;
    if (waiting && !embedded.some((a) => a.id === waiting.askId)) waiting.decide("undo");
    dispatch({ type: "embedded", asks: embedded });
    setLoad({ status: "ready" });
  }, [askId, source, embedded]);

  useEffect(
    () =>
      embedded !== undefined
        ? undefined
        : source.subscribe(
            (ask) => {
              dispatch({ type: "live", ask });
              if (undo.current?.askId === ask.id && ask.state.status !== "pending") {
                undo.current.decide("undo");
                setNotice({ text: "Someone else answered this ask first." });
              }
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

  const send = async (input: AskAnswer, passkey: boolean, keepalive: boolean) => {
    try {
      setSending((list) => [...list, input.askId]);
      const result = await source.answer(input, { passkey, keepalive });
      // Undo can expire on a timer or another Ask's click. Neither authorizes a passkey retry.
      if (!passkey && !keepalive && isPasskeyRefusal(result)) {
        setNotice({ retry: input });
        return;
      }
      const message = failure(result);
      if (result.ok) {
        const state = answerState(input, result.data);
        dispatch({ type: "answered", id: input.askId, state, now: Date.now() });
        return;
      }
      setNotice({ text: message! });
    } catch (error) {
      unreached(error, "answer");
    } finally {
      setSending((list) => list.filter((id) => id !== input.askId));
    }
  };

  /**
   * Sends an approval over the passkey route, with no Undo window: the passkey asks for FaceID or TouchID first. Call
   * it on the stack of the click: when the page knows the passkey login is missing, it opens the popup at once, so one
   * click logs in and approves (a browser blocks a popup that opens after an `await`).
   */
  const answerWithPasskey = (input: AskAnswer) => {
    const login = source.preparePasskey?.() ?? null;
    setNotice(null);
    startBusy(async () => {
      try {
        await login;
      } catch (error) {
        unreached(error, "answer");
        return;
      }
      await send(input, true, false);
    });
  };

  const onAnswer = (input: AskAnswer, ask: AskView) => {
    undo.current?.decide("commit");
    // The Undo of the earlier answer is gone now, also while its send still waits (on a login, say).
    setUndoToast(null);
    setNotice(null);
    if (input.answer === "approve" && ask.needsPasskey) {
      answerWithPasskey(input);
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
      if (decision !== "undo") await send(input, false, decision === "flush");
    })();
  };

  const onRevoke = (ask: AskView) => {
    if (ask.state.status !== "approved") return;
    startBusy(async () => {
      try {
        let result = await source.revoke(ask.id);
        if (isPasskeyRefusal(result)) result = await source.revoke(ask.id, true);
        if (result.ok && result.data.grants)
          dispatch({ type: "revoked", id: ask.id, grants: result.data.grants });
        else setNotice({ text: failure(result) ?? "Could not confirm the revoke. Refresh before retrying." });
      } catch (error) {
        unreached(error, "revoke");
      }
    });
  };

  // Hold the Undo window open while a login prompt hides its toast, so the user never loses the chance to undo.
  useEffect(() => {
    undo.current?.setPaused(loginPrompt !== null);
  }, [loginPrompt]);
  const shownUndo = loginPrompt === null ? undoToast : null;
  const ask = asks[queue.index];
  const retry = notice && "retry" in notice && notice.retry;
  const original = retry && asks.find((item) => item.id === retry.askId && statusAt(item, now) === "pending");
  const busyRef = useRef(false);
  busyRef.current = busy;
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
  const body =
    load.status === "loading" ? (
      <p className="ask-note">Loading the ask…</p>
    ) : load.status === "failed" ? (
      <div className="ask-note">
        <p>Could not load this ask: {load.message}</p>
        <Button onClick={reload}>Retry</Button>
      </div>
    ) : !ask ? (
      <p className="ask-note">No asks wait for you.</p>
    ) : (
      <ApprovalCard
        key={ask.id}
        ask={ask}
        position={queue.index}
        total={asks.length}
        now={now}
        busy={busy || sending.includes(ask.id) || undoToast?.askId === ask.id}
        onAnswer={(input) => onAnswer(input, ask)}
        onRevoke={() => onRevoke(ask)}
        onGo={(index) => dispatch({ type: "go", index })}
        nav={nav}
        {...(deployOf === undefined ? {} : { deployOf })}
      />
    );

  return (
    <>
      {body}
      {(loginPrompt || notice || shownUndo) && (
        <ToastRegion>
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
              action={{ label: "Use passkey", onClick: () => answerWithPasskey(retry) }}
              onDismiss={() => setNotice(null)}
            >
              {retry.answer === "approve" ? "Approve" : "Deny"} {original.op} on {targetName(original)} for{" "}
              {original.caller.name} ({original.id})?
            </Toast>
          )}
          {shownUndo && (
            <Toast action={{ label: "Undo", onClick: () => undo.current?.decide("undo") }}>
              {shownUndo.text}
            </Toast>
          )}
        </ToastRegion>
      )}
    </>
  );
}
