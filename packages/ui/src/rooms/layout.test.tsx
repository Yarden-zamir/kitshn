// The tiles of one Screen never land on another one, also when somebody changes the Screen right after a drag.
import type { ViewTilesPatch } from "@kitshn/core/client";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";
import { useSyncedLayout } from "./layout.ts";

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
  expect(saved).toEqual([["home", { rooms: { garden: { x: 7, y: 0, cols: 4 } } }]]);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 600)));
  expect(saved).toHaveLength(1);
  expect(result.current[0]).toEqual(at(50));
});
