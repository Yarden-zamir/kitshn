import type { AskId, OpResult } from "@kitshn/core/client";
import {
  type ReactNode,
  startTransition,
  useEffect,
  useOptimistic,
  useReducer,
  useRef,
  useState,
  useTransition,
} from "react";
import { loginPromptAction, loginPromptText, useLoginPrompt } from "../lib/login-prompt.tsx";
import { OpTransportError } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.tsx";
import { DURATIONS, type AskAnswer, type AskState, type AskView } from "./model.ts";
import { EMPTY_QUEUE, queueReducer } from "./queue.ts";
import type { AskSource } from "./source.ts";

export const UNDO_MS = 5_000;

type Decision = "undo" | "commit" | "flush";
type UndoWindow = {
  readonly askId: AskId;
  readonly decide: (decision: Decision) => void;
  readonly setPaused: (paused: boolean) => void;
};
/** The open Undo window's toast. A notice never replaces it, so a failure of one Ask keeps the Undo of another. */
type UndoToast = { readonly text: string; readonly askId: AskId } | null;
/** A result or failure. `passkeyRetry`: retry the answer over the passkey route. */
type Notice = { readonly text: string; readonly passkeyRetry?: AskAnswer } | null;
type Load =
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly message: string };

const answerState = (input: AskAnswer, result: OpResult<"ask.answer"> | null, now: number): AskState => {
  if (input.answer === "deny") return { status: "denied", by: "you", byYou: true };
  const { askId: _askId, answer: _answer, choice: placeId, ...scopes } = input;
  const choice = { ...scopes, ...(placeId !== undefined && { selectedPlaceId: placeId }) };
  const approved = { status: "approved", by: "you", byYou: true, choice } as const;
  if (result === null) return { ...approved, wire: { kind: input.duration === "once" ? "none" : "sending" } };
  const wireId = result.ok ? result.data.wireId : null;
  if (wireId === null) return { ...approved, wire: { kind: "none" } };
  const ms = DURATIONS[input.duration].ms;
  // The op output holds only the Wire id, so the end time is the local estimate of now + duration.
  return { ...approved, wire: { kind: "active", id: wireId, endsAt: ms === null ? null : now + ms } };
};

const failure = (result: OpResult<"ask.answer"> | OpResult<"wire.delete">) =>
  result.ok
    ? null
    : "askId" in result
      ? "This answer needs another approval, which kitshn never does."
      : result.error.message;

/** The current time, stepped every `stepMs` as a low-priority transition so background ticks never block input. */
export function useNow(stepMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => startTransition(() => setNow(Date.now())), stepMs);
    return () => clearInterval(timer);
  }, [stepMs]);
  return now;
}

export interface AskAppProps {
  readonly askId: AskId;
  readonly source: AskSource;
  /** What an Ask that moves a card or Folder does to access, as a matrix diff. null for any other Ask. */
  readonly moveOf?: (ask: AskView, now: number) => ReactNode;
  /** The parts of a first deploy, which the page loads on their own. */
  readonly deployOf?: ApprovalCardProps["deployOf"];
}

export function AskApp({ askId, source, moveOf, deployOf }: AskAppProps) {
  const [queue, dispatch] = useReducer(queueReducer, EMPTY_QUEUE);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [notice, setNotice] = useState<Notice>(null);
  const [undoToast, setUndoToast] = useState<UndoToast>(null);
  const [busy, startBusy] = useTransition();
  const [asks, addOptimistic] = useOptimistic(
    queue.asks,
    (list: readonly AskView[], change: { readonly id: AskId; readonly state: AskState }) =>
      list.map((ask) =>
        ask.id === change.id && ask.state.status === "pending" ? { ...ask, state: change.state } : ask,
      ),
  );
  const undo = useRef<UndoWindow | null>(null);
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
  useEffect(reload, [askId, source]);

  useEffect(
    () =>
      source.subscribe((ask) => {
        dispatch({ type: "live", ask });
        if (undo.current?.askId === ask.id && ask.state.status !== "pending") {
          undo.current.decide("undo");
          setNotice({ text: "Someone else answered this ask first." });
        }
      }),
    [source],
  );

  useEffect(() => {
    const flush = () => undo.current?.decide("flush");
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

  const unreached = (error: unknown, what: string) =>
    setNotice({
      text:
        error instanceof OpTransportError && error.status === 401
          ? error.message
          : `The ${what} did not reach kitshn: ${String(error)}`,
    });

  const send = async (input: AskAnswer, passkey: boolean, keepalive: boolean) => {
    try {
      const result = await source.answer(input, { passkey, keepalive });
      const message = failure(result);
      if (message === null) {
        const state = answerState(input, result, Date.now());
        startTransition(() => dispatch({ type: "answered", id: input.askId, state, now: Date.now() }));
        return;
      }
      const passkeyRetry =
        !passkey && !result.ok && "error" in result && result.error.code === "passkey" ? input : undefined;
      // Not a transition: React holds a transition until every open action ends, such as the Undo window of another Ask.
      setNotice({ text: message, ...(passkeyRetry ? { passkeyRetry } : {}) });
    } catch (error) {
      unreached(error, "answer");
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
      addOptimistic({ id: input.askId, state: answerState(input, null, Date.now()) });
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
    const optimistic = { id: input.askId, state: answerState(input, null, Date.now()) };
    // Outside the transition: an update inside an async action waits for the action to end.
    setUndoToast({
      text: input.answer === "deny" ? "Denied" : `Approved · ${DURATIONS[input.duration].label}`,
      askId: input.askId,
    });
    startTransition(async () => {
      addOptimistic(optimistic);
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
    });
  };

  const onRevoke = (ask: AskView) => {
    if (ask.state.status !== "approved" || ask.state.wire.kind !== "active")
      throw new Error(`revoke: ask ${ask.id} has no Wire`);
    const wireId = ask.state.wire.id;
    startBusy(async () => {
      try {
        const result = await source.revoke(wireId);
        const message = failure(result);
        if (message === null) startTransition(() => dispatch({ type: "revoked", id: ask.id }));
        else setNotice({ text: message });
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
  const serverAsk = queue.asks[queue.index];
  const busyRef = useRef(false);
  busyRef.current = busy;
  // Check the passkey login before the click, and again on tab return, so one click opens the popup when it must.
  // Read `serverAsk` (not optimistic `ask`) and skip while busy so clicking Approve never re-probes mid-flight.
  const wantsPasskey =
    (serverAsk?.state.status === "pending" && serverAsk.needsPasskey) || notice?.passkeyRetry !== undefined;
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
        busy={busy}
        onAnswer={(input) => onAnswer(input, ask)}
        onRevoke={() => onRevoke(ask)}
        onGo={(index) => dispatch({ type: "go", index })}
        move={moveOf?.(ask, now)}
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
          {notice && (
            <Toast
              action={
                notice.passkeyRetry === undefined
                  ? undefined
                  : { label: "Confirm with passkey", onClick: () => answerWithPasskey(notice.passkeyRetry!) }
              }
              onDismiss={() => setNotice(null)}
            >
              {notice.text}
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
