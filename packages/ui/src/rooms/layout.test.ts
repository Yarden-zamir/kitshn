import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";
import { SAVE_DELAY_MS, useSyncedLayout } from "./layout.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => vi.useRealTimers());

const at = (x: number): Layout => ({ ...EMPTY_LAYOUT, rooms: { home: { x, y: 0, cols: 4 } } });

function mount(first: Layout, canSave = true) {
  const save = vi.fn(async (_layout: Layout) => {});
  const onError = vi.fn();
  const hook = renderHook(({ server }) => useSyncedLayout(server, canSave ? save : null, onError), {
    initialProps: { server: first as Layout | null },
  });
  const move = (x: number) => act(() => hook.result.current[1](() => at(x)));
  const wait = () => act(async () => vi.advanceTimersByTimeAsync(SAVE_DELAY_MS));
  return { hook, save, move, wait, x: () => hook.result.current[0].rooms.home?.x };
}

describe("useSyncedLayout", () => {
  it("saves once after the last local change", async () => {
    const { save, move, wait, x } = mount(at(0));
    expect(x()).toBe(0);
    await move(1);
    await move(2);
    expect(save).not.toHaveBeenCalled();
    await wait();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(at(2));
    expect(x()).toBe(2);
  });

  it("keeps the edits of a viewer who may not write the layout in this tab, with no write", async () => {
    const { save, move, wait, x } = mount(at(0), false);
    await move(4);
    await wait();
    expect(save).not.toHaveBeenCalled();
    expect(x()).toBe(4);
  });

  it("ignores the echo of its own save and a reload with the same layout, but adopts another tab's layout", async () => {
    const { hook, move, wait, x } = mount(at(0));
    await move(2);
    await wait();
    await move(3);
    // The echo of the save of x = 2 arrives during the next drag.
    hook.rerender({ server: at(2) });
    expect(x()).toBe(3);
    hook.rerender({ server: at(2) });
    expect(x()).toBe(3);
    await wait();
    hook.rerender({ server: at(3) });
    hook.rerender({ server: at(9) });
    expect(x()).toBe(9);
  });

  it("never snaps a drag back to an older server layout while an edit or a save is under way", async () => {
    const { hook, move, wait, x } = mount(at(0));
    await move(2);
    await wait();
    await move(3);
    await wait();
    await move(4);
    // A reload that raced the saves, and the echoes of the two earlier saves, all land mid-drag.
    for (const stale of [0, 2, 3]) {
      hook.rerender({ server: at(stale) });
      expect(x()).toBe(4);
    }
    await wait();
    // The save of x = 4 is in flight: the echo of x = 3 is older.
    hook.rerender({ server: at(3) });
    expect(x()).toBe(4);
    hook.rerender({ server: at(4) });
    hook.rerender({ server: at(9) });
    expect(x()).toBe(9);
  });

  it("follows the server again after a failed save", async () => {
    const { hook, save, move, wait, x } = mount(at(0));
    save.mockRejectedValueOnce(new Error("offline"));
    await move(2);
    await wait();
    hook.rerender({ server: at(9) });
    expect(x()).toBe(9);
  });
});
