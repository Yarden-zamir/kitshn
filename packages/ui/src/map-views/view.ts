// What each view of kitshn does with its state and `ask`.
import type { ViewAnswer, ViewAsk, ViewProps } from "@kitshn/core/client";
import { useCallback, useEffectEvent, useLayoutEffect, useRef } from "react";

export type Ask = (request: ViewAsk) => Promise<ViewAnswer>;

/** Sends requests with the Screen of the view. It stays the same, so a memoized tile can hold it. */
export function useAsk({ state, ask }: ViewProps): Ask {
  const { screen } = state;
  return useCallback((request: ViewAsk) => ask({ ...request, screen }), [ask, screen]);
}

/** Runs `then` each time that `turn` rises, before the screen paints. What was there at the start is old. */
export function useTurn<T extends { readonly turn: number }>(value: T | null, then: (value: T) => void) {
  const seen = useRef(value?.turn ?? 0);
  const run = useEffectEvent(then);
  useLayoutEffect(() => {
    if (value === null || value.turn === seen.current) return;
    seen.current = value.turn;
    run(value);
  }, [value]);
}
