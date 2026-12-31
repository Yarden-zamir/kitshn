import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TryAgain } from "./try-again.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("tries after 2, 10 and 60 seconds, a little apart for each tab, and then no more", () => {
  const waits = (random: number) => {
    vi.spyOn(Math, "random").mockReturnValue(random);
    const tries = new TryAgain();
    const start = Date.now();
    const at: number[] = [];
    const again = () => {
      at.push(Date.now() - start);
      if (!tries.failed(again)) at.push(-1);
    };
    expect(tries.failed(again)).toBe(true);
    vi.advanceTimersByTime(200_000);
    return at;
  };
  expect(waits(0)).toEqual([2_000, 12_000, 72_000, -1]);
  expect(waits(0.5)).toEqual([2_200, 13_200, 79_200, -1]);
});

it("reads nothing in a hidden tab, and once when somebody looks at it", () => {
  const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const again = vi.fn();
  new TryAgain().failed(again);
  vi.advanceTimersByTime(10_000);
  expect(again).not.toHaveBeenCalled();
  seen.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(again).toHaveBeenCalledTimes(1);
});

it("begins from the start after it worked, and forgets a try that waits", () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const again = vi.fn();
  const tries = new TryAgain();
  tries.failed(again);
  vi.advanceTimersByTime(2_000);
  tries.failed(again);
  tries.worked();
  vi.advanceTimersByTime(60_000);
  expect(again).toHaveBeenCalledTimes(1);
  tries.failed(again);
  vi.advanceTimersByTime(2_000);
  expect(again).toHaveBeenCalledTimes(2);
});
