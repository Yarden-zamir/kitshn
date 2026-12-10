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
type UndoWindow = { readonly askId: AskId; readonly decide: (decision: Decision) => void };
/** `undoFor`: the Ask whose Undo window this toast offers. `passkeyRetry`: retry the answer over the passkey route. */
type ToastState = {
  readonly text: string;
  readonly undoFor: AskId | null;
  readonly passkeyRetry?: AskAnswer;
} | null;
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
  const [toast, setToast] = useState<ToastState>(null);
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
          setToast({ text: "Someone else answered this ask first.", undoFor: null });
        }
      }),
    [source],
  );

  useEffect(() => {
    const flush = () => undo.current?.decide("flush");
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

  const send = async (input: AskAnswer, passkey: boolean, keepalive: boolean) => {
    try {
      const result = await source.answer(input, { passkey, keepalive });
      startTransition(() => {
        const message = failure(result);
        if (message !== null) {
          const passkeyRetry =
            !passkey && !result.ok && "error" in result && result.error.code === "passkey"
              ? input
              : undefined;
          setToast({ text: message, undoFor: null, ...(passkeyRetry ? { passkeyRetry } : {}) });
        } else
          dispatch({
            type: "answered",
            id: input.askId,
            state: answerState(input, result, Date.now()),
            now: Date.now(),
          });
      });
    } catch (error) {
      setToast({
        text:
          error instanceof OpTransportError && error.status === 401
            ? error.message
            : `The answer did not reach kitshn: ${String(error)}`,
        undoFor: null,
      });
    }
  };

  const onAnswer = (input: AskAnswer, ask: AskView) => {
    undo.current?.decide("commit");
    const optimistic = { id: input.askId, state: answerState(input, null, Date.now()) };
    if (input.answer === "approve" && ask.needsPasskey) {
      // The passkey route asks for FaceID or TouchID first, so it runs at once with no Undo window.
      startBusy(async () => {
        addOptimistic(optimistic);
        await send(input, true, false);
      });
      return;
    }
    // Outside the transition: an update inside an async action waits for the action to end.
    setToast({
      text: input.answer === "deny" ? "Denied" : `Approved · ${DURATIONS[input.duration].label}`,
      undoFor: input.askId,
    });
    startTransition(async () => {
      addOptimistic(optimistic);
      const decision = await new Promise<Decision>((resolve) => {
        const timer = setTimeout(() => resolve("commit"), UNDO_MS);
        undo.current = {
          askId: input.askId,
          decide: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        };
      });
      undo.current = null;
      startTransition(() => setToast((current) => (current?.undoFor === input.askId ? null : current)));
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
        startTransition(() => {
          const message = failure(result);
          if (message === null) dispatch({ type: "revoked", id: ask.id });
          else setToast({ text: message, undoFor: null });
        });
      } catch (error) {
        setToast({
          text:
            error instanceof OpTransportError && error.status === 401
              ? error.message
              : `The revoke did not reach kitshn: ${String(error)}`,
          undoFor: null,
        });
      }
    });
  };

  const ask = asks[queue.index];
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
      {(loginPrompt || toast) && (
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
          {toast && (
            <Toast
              action={
                toast.undoFor !== null
                  ? { label: "Undo", onClick: () => undo.current?.decide("undo") }
                  : toast.passkeyRetry !== undefined
                    ? {
                        label: "Confirm with passkey",
                        onClick: () => {
                          const retry = toast.passkeyRetry!;
                          setToast(null);
                          startBusy(async () => {
                            addOptimistic({ id: retry.askId, state: answerState(retry, null, Date.now()) });
                            await send(retry, true, false);
                          });
                        },
                      }
                    : undefined
              }
              onDismiss={toast.undoFor !== null ? undefined : () => setToast(null)}
            >
              {toast.text}
            </Toast>
          )}
        </ToastRegion>
      )}
    </>
  );
}
