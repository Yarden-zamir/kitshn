import type { MemberId, ViewTilesPatch } from "@kitshn/core/client";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaidNo } from "../lib/page-questions.ts";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";
import { ECHO_GRACE_MS, SAVE_DELAY_MS, useSyncedLayout } from "./layout.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => vi.useRealTimers());

const patch = (x: number) => ({ rooms: { home: { x, y: 0, cols: 4 } } });
const at = (x: number): Layout => ({ ...EMPTY_LAYOUT, rooms: { home: { x, y: 0, cols: 4 } } });

function mount(first: Layout) {
  const save = vi.fn(async (_tiles: ViewTilesPatch, _by?: MemberId) => {});
  const onError = vi.fn();
  const hook = renderHook(({ server }) => useSyncedLayout(server, save, onError), {
    initialProps: { server: first as Layout | null },
  });
  const move = (x: number, by?: string) => act(() => hook.result.current[1](() => at(x), by as MemberId));
  const wait = () => act(async () => vi.advanceTimersByTimeAsync(SAVE_DELAY_MS));
  return { hook, save, onError, move, wait, x: () => hook.result.current[0].rooms.home?.x };
}

describe("useSyncedLayout", () => {
  it("saves once after the last local change", async () => {
    const { save, move, wait, x } = mount(at(0));
    expect(x()).toBe(0);
    move(1);
    move(2);
    expect(save).not.toHaveBeenCalled();
    await wait();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(patch(2), undefined);
    expect(x()).toBe(2);
  });

  it("says whether kitshn keeps the tiles only once it knows, and takes them back otherwise", async () => {
    const { hook, save, wait, x } = mount(at(0));
    const heard: string[] = [];
    const place = (to: number, name: string, by?: string) =>
      act(() =>
        hook.result.current[1](
          () => at(to),
          by as MemberId,
          (kept) => heard.push(`${name} ${kept}`),
        ),
      );
    let answer: (() => void) | undefined;
    save.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    place(1, "one", "view:map");
    place(2, "two", "view:map");
    await wait();
    // A question to the person at the page can stand here for minutes.
    expect(heard).toEqual([]);
    await act(async () => answer!());
    expect(heard).toEqual(["one true", "two true"]);
    act(() => hook.rerender({ server: at(2) }));
    save.mockRejectedValueOnce(new SaidNo());
    place(3, "three", "view:map");
    expect(x()).toBe(3);
    await wait();
    expect(heard.at(-1)).toBe("three false");
    expect(x()).toBe(2);
    // Nothing to write needs no save.
    act(() =>
      hook.result.current[1](
        (current) => current,
        undefined,
        (kept) => heard.push(`same ${kept}`),
      ),
    );
    await wait();
    expect(heard.at(-1)).toBe("same true");
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("says why kitshn refuses a place, and first what stands without it", async () => {
    const { hook, save, onError, wait, x } = mount(at(0));
    const place = (to: number, stands?: string) =>
      act(() => hook.result.current[1](() => at(to), undefined, undefined, stands));
    save.mockRejectedValue(new Error("Ask an owner."));
    place(1, "The Folder is made.");
    place(2);
    await wait();
    expect(x()).toBe(0);
    place(3);
    await wait();
    expect(x()).toBe(0);
    expect(onError.mock.calls).toEqual([
      ["The Folder is made. Ask an owner."],
      ["The tiles are back where they were. Ask an owner."],
    ]);
  });

  it("skips saving when an update returns the current layout unchanged", async () => {
    const { hook, save, wait } = mount(at(0));
    act(() => hook.result.current[1]((current) => current));
    await wait();
    expect(save).not.toHaveBeenCalled();
  });

  it("ignores the echo of its own save and a reload with the same layout, but adopts another tab's layout", async () => {
    const { hook, move, wait, x } = mount(at(0));
    move(2);
    await wait();
    move(3);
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
    move(2);
    await wait();
    move(3);
    await wait();
    move(4);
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

  it("goes back to the server layout after a failed save, and follows the server again", async () => {
    const { hook, save, move, wait, x } = mount(at(0));
    save.mockRejectedValueOnce(new Error("offline"));
    move(2);
    await wait();
    expect(x()).toBe(0);
    hook.rerender({ server: at(9) });
    expect(x()).toBe(9);
  });

  it("follows the server again when the echo of its save never comes", async () => {
    const { hook, move, wait, x } = mount(at(0));
    move(2);
    await wait();
    // Another tab saved after this one, so this tab sees that layout and never its own echo.
    hook.rerender({ server: at(7) });
    expect(x()).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(ECHO_GRACE_MS));
    expect(x()).toBe(7);
    hook.rerender({ server: at(9) });
    expect(x()).toBe(9);
  });

  it("adopts a layout from another tab that landed while its own save was in flight", async () => {
    const { hook, save, move, wait, x } = mount(at(0));
    let answer = () => {};
    save.mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));
    move(2);
    await wait();
    hook.rerender({ server: at(2) });
    hook.rerender({ server: at(7) });
    expect(x()).toBe(2);
    await act(async () => answer());
    expect(x()).toBe(7);
  });

  it("serializes saves so a slower earlier save never overwrites a newer drag", async () => {
    const { hook, save, move, wait, x } = mount(at(0));
    let finishFirst = () => {};
    let finishSecond = () => {};
    const written: ViewTilesPatch[] = [];
    save
      .mockImplementationOnce(
        (layout) =>
          new Promise<void>((resolve) => {
            finishFirst = () => {
              written.push(layout);
              resolve();
            };
          }),
      )
      .mockImplementationOnce(
        (layout) =>
          new Promise<void>((resolve) => {
            finishSecond = () => {
              written.push(layout);
              resolve();
            };
          }),
      );

    move(2);
    await wait();
    expect(save).toHaveBeenCalledTimes(1);

    // Second edit's timer fires while the first save is still in flight; it must wait until the first finishes.
    move(5);
    await wait();
    expect(save).toHaveBeenCalledTimes(1);

    await act(async () => finishFirst());
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(patch(5), undefined);

    await act(async () => finishSecond());
    expect(written.map((l) => l.rooms?.["home"]?.x)).toEqual([2, 5]);
    hook.rerender({ server: at(5) });
    expect(x()).toBe(5);
  });

  it("sends only what changed, so what somebody else placed meanwhile stays", async () => {
    const two = (home: number, shed: number): Layout => ({
      ...EMPTY_LAYOUT,
      rooms: { home: { x: home, y: 0, cols: 4 }, shed: { x: shed, y: 0, cols: 4 } },
    });
    const { hook, save, wait } = mount(two(0, 0));
    act(() => hook.result.current[1](() => two(1, 0)));
    await wait();
    expect(save).toHaveBeenLastCalledWith(patch(1), undefined);
    // The server merged the place of the shed that another tab sent.
    hook.rerender({ server: two(1, 7) });
    await act(async () => vi.advanceTimersByTimeAsync(ECHO_GRACE_MS));
    expect(hook.result.current[0]).toEqual(two(1, 7));
    act(() => hook.result.current[1](({ rooms: { shed } }) => ({ ...EMPTY_LAYOUT, rooms: { shed: shed! } })));
    await wait();
    expect(save).toHaveBeenLastCalledWith({ rooms: { home: null } }, undefined);
  });

  it("sends the tiles of a view under its name, and those of a panel under none", async () => {
    const { save, move, wait } = mount(at(0));
    move(1, "view:map");
    move(2, "view:map");
    move(3);
    await wait();
    await wait();
    expect(save.mock.calls).toEqual([
      [patch(2), "view:map"],
      [patch(3), undefined],
    ]);
  });

  it("sends again what a failed save lost, together with the next change", async () => {
    const { hook, save, wait } = mount(EMPTY_LAYOUT);
    let fail = () => {};
    save.mockImplementationOnce(
      () => new Promise<void>((_, reject) => (fail = () => reject(new Error("offline")))),
    );
    const room = { x: 1, y: 0, cols: 4 };
    act(() => hook.result.current[1]((now) => ({ ...now, rooms: { home: room } })));
    await wait();
    act(() => hook.result.current[1]((now) => ({ ...now, rooms: { ...now.rooms, shed: room } })));
    await wait();
    await act(async () => fail());
    expect(save).toHaveBeenLastCalledWith({ rooms: { home: room, shed: room } }, undefined);
  });
});
