import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useLater } from "./hooks.ts";

afterEach(() => vi.useRealTimers());

it("runs once after its time, and never after its component is gone", () => {
  vi.useFakeTimers();
  const run = vi.fn();
  const { result, unmount } = renderHook(() => useLater());
  result.current(run, 10);
  vi.advanceTimersByTime(10);
  expect(run).toHaveBeenCalledTimes(1);
  result.current(run, 10);
  unmount();
  vi.advanceTimersByTime(10);
  expect(run).toHaveBeenCalledTimes(1);
});
