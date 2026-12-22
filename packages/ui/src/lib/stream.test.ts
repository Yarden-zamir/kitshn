import { afterEach, expect, it, vi } from "vitest";
import { endWhenHidden, HIDDEN_STREAM_MS, type StreamEnd } from "./stream.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("ends a stream once the tab was hidden for five minutes, and not before", () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get");
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const stop = vi.fn();
  const ends: StreamEnd[] = [];
  show("visible");
  endWhenHidden(() => stop)({ onLive: () => {}, onLine: () => {}, onEnd: (end) => ends.push(end) });
  show("hidden");
  vi.advanceTimersByTime(HIDDEN_STREAM_MS - 1);
  show("visible");
  vi.advanceTimersByTime(HIDDEN_STREAM_MS);
  expect(stop).not.toHaveBeenCalled();
  show("hidden");
  vi.advanceTimersByTime(HIDDEN_STREAM_MS);
  expect(stop).toHaveBeenCalledOnce();
  expect(ends.map((end) => end.kind)).toEqual(["done"]);
});
