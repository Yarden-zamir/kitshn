// React 19 hooks over `callOp`: `useActionState` for the result, `useOptimistic` for the instant UI.
import type { AskId, OpError, OpInput, OpName, OpOutput, OpResult } from "@kitshn/core/client";
import { startTransition, useActionState, useOptimistic } from "react";
import { callOp, type CallOpOptions } from "./op.ts";

export type OpState<K extends OpName> =
  | { readonly status: "idle" }
  | { readonly status: "done"; readonly data: OpOutput<K> }
  | { readonly status: "ask"; readonly askId: AskId }
  | { readonly status: "error"; readonly error: OpError };

const IDLE = { status: "idle" } as const;

export function toOpState<K extends OpName>(result: OpResult<K>): OpState<K> {
  if (result.ok) return { status: "done", data: result.data };
  if ("askId" in result) return { status: "ask", askId: result.askId };
  return { status: "error", error: result.error };
}

/** Runs an op and keeps its last result. `run` is safe to call from any event handler. */
export function useOp<K extends OpName>(name: K, opts?: CallOpOptions) {
  const [state, dispatch, pending] = useActionState<OpState<K>, OpInput<K>>(
    async (_previous, input) => toOpState(await callOp(name, input, opts)),
    IDLE,
  );
  const run = (input: OpInput<K>) => startTransition(() => dispatch(input));
  return { state, run, pending };
}

/**
 * Shows `apply(value, input)` at once while the op runs. The optimistic value drops when the op ends, so the
 * UI rolls back on an Ask or an error. On success, the caller must update `value` (from the op output or the
 * live socket) to keep the change.
 */
export function useOptimisticOp<T, K extends OpName>(
  value: T,
  name: K,
  apply: (current: T, input: OpInput<K>) => T,
  opts?: CallOpOptions,
) {
  const [optimistic, addOptimistic] = useOptimistic(value, apply);
  const [state, dispatch, pending] = useActionState<OpState<K>, OpInput<K>>(async (_previous, input) => {
    addOptimistic(input);
    return toOpState(await callOp(name, input, opts));
  }, IDLE);
  const run = (input: OpInput<K>) => startTransition(() => dispatch(input));
  return { value: optimistic, state, run, pending };
}
