// The tiles of one Screen never land on another one, also when somebody changes the Screen right after a drag.
import type { ViewTilesPatch } from "@kitshn/core/client";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";
import { NoAnswer, SAVE_DELAY_MS, useSyncedLayout } from "./layout.ts";

const at = (x: number): Layout => ({ ...EMPTY_LAYOUT, rooms: { garden: { x, y: 0, cols: 4 } } });

it("saves an edit to the Screen that it was made on, and shows the tiles of the next one", async () => {
  const saved: [string, ViewTilesPatch][] = [];
  const saveTo = (screen: string) => async (tiles: ViewTilesPatch) => void saved.push([screen, tiles]);
  const props = (screen: string, server: Layout) => ({ screen, server, save: saveTo(screen) });
  const { result, rerender } = renderHook(
    ({ screen, server, save }) => useSyncedLayout(server, save, vi.fn(), screen),
    { initialProps: props("home", at(1)) },
  );
  expect(result.current[0]).toEqual(at(1));
  act(() => result.current[1](() => at(7)));
  rerender(props("wall", at(50)));
  expect(result.current[0]).toEqual(at(50));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 600)));
  expect(saved).toEqual([["home", { rooms: { garden: { x: 7, y: 0, cols: 4 } } }]]);
  expect(result.current[0]).toEqual(at(50));
});

it("sends a place that waits before a move or an Undo, and then shows what kitshn says", async () => {
  let answer = () => {};
  const save = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
  const { result, rerender } = renderHook(({ server }) => useSyncedLayout(server, save, vi.fn()), {
    initialProps: { server: at(1) },
  });
  // Nothing waits, so nobody waits.
  expect(result.current[2]()).toBeUndefined();
  act(() => result.current[1](() => at(7)));
  const settled = vi.fn();
  await act(async () => void result.current[2]()!.then(settled));
  expect(save).toHaveBeenCalledTimes(1);
  expect(settled).not.toHaveBeenCalled();
  await act(async () => answer());
  expect(settled).toHaveBeenCalledTimes(1);
  expect(result.current[0]).toEqual(at(7));
  // The Undo came first, so kitshn never shows the place in between.
  rerender({ server: at(3) });
  expect(result.current[0]).toEqual(at(3));
});

it("keeps showing a place that somebody gives while a move waits", async () => {
  vi.useFakeTimers();
  const answers: (() => void)[] = [];
  const save = () => new Promise<void>((resolve) => void answers.push(resolve));
  const { result, rerender, unmount } = renderHook(({ server }) => useSyncedLayout(server, save, vi.fn()), {
    initialProps: { server: at(1) },
  });
  act(() => result.current[1](() => at(7)));
  const settled = result.current[2]();
  act(() => result.current[1](() => at(9)));
  await act(async () => (answers.shift()!(), await settled));
  // The map after the move, with the first place.
  rerender({ server: at(7) });
  await act(() => vi.advanceTimersByTimeAsync(SAVE_DELAY_MS));
  await act(async () => answers.shift()!());
  expect(result.current[0]).toEqual(at(9));
  unmount();
  vi.useRealTimers();
});

it("holds no move back while kitshn does not answer", async () => {
  const save = () => Promise.reject(new NoAnswer());
  const server = at(1);
  const { result, unmount } = renderHook(() => useSyncedLayout(server, save, vi.fn()));
  act(() => result.current[1](() => at(7)));
  await act(() => result.current[2]()!);
  expect(result.current[0]).toEqual(at(7));
  unmount();
});
