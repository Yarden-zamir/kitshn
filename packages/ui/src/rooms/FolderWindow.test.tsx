import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Room, RoomId } from "@kitshn/core/client";
import { FolderWindow, WIN_HEAD, WIN_HEAD_TALL, winHeadHeight } from "./FolderWindow.tsx";
import { PAD, gridHeight, gridWidth } from "./grid.ts";

const folder: Room = {
  id: "f-t3" as RoomId,
  name: "T3 Code",
  parentRoomId: "r-machines" as RoomId,
};

function renderWindow(cols: number, overrides: Partial<Parameters<typeof FolderWindow>[0]> = {}) {
  const onAccess = vi.fn();
  const onTurnIntoRoom = vi.fn();
  const onOpenMenu = vi.fn();
  const onClose = vi.fn();
  render(
    <FolderWindow
      folder={folder}
      accent={{}}
      parentName="Machines"
      place={{ x: 40, y: 60, cols, rows: 2 }}
      rows={2}
      cardCount={6}
      directWires={3}
      hoistRecommended
      over={false}
      dim={false}
      moving={false}
      landed={false}
      onHeadDown={vi.fn()}
      onResizeStart={vi.fn()}
      onAccess={onAccess}
      onTurnIntoRoom={onTurnIntoRoom}
      onOpenMenu={onOpenMenu}
      onClose={onClose}
      {...overrides}
    >
      <div />
    </FolderWindow>,
  );
  const name = overrides.folder?.name ?? folder.name;
  return {
    region: screen.getByRole("region", { name: `Folder ${name}` }),
    onAccess,
    onTurnIntoRoom,
    onOpenMenu,
    onClose,
  };
}

describe("FolderWindow header layout", () => {
  it("uses a single-row header at 4+ columns and a two-row header at 1–3 columns", () => {
    expect(winHeadHeight(1)).toBe(WIN_HEAD_TALL);
    expect(winHeadHeight(2)).toBe(WIN_HEAD_TALL);
    expect(winHeadHeight(3)).toBe(WIN_HEAD_TALL);
    expect(winHeadHeight(4)).toBe(WIN_HEAD);
    expect(winHeadHeight(6)).toBe(WIN_HEAD);
  });

  it("keeps the title, Access button and actions menu inside a 2-column Folder window", () => {
    const { region, onAccess, onOpenMenu, onClose } = renderWindow(2);
    const head = region.querySelector(".win-head") as HTMLElement;
    expect(head.classList.contains("stacked")).toBe(true);
    expect(region.style.width).toBe(`${PAD * 2 + gridWidth(2)}px`);
    expect(region.style.height).toBe(`${WIN_HEAD_TALL + PAD * 2 + gridHeight(2)}px`);
    expect(within(head).getByText("T3 Code")).toBeTruthy();
    expect(within(head).getByText("Machines")).toBeTruthy();
    expect(within(head).queryByRole("button", { name: "Turn into room" })).toBeNull();
    fireEvent.click(within(head).getByRole("button", { name: "Access" }));
    expect(onAccess).toHaveBeenCalledTimes(1);
    fireEvent.click(within(head).getByRole("button", { name: "Folder T3 Code actions" }));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
    fireEvent.click(within(head).getByRole("button", { name: "Close folder T3 Code" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves both Access and Turn into room into the actions menu at 1 column", () => {
    const { region, onOpenMenu } = renderWindow(1);
    const head = region.querySelector(".win-head") as HTMLElement;
    expect(head.classList.contains("stacked")).toBe(true);
    expect(head.classList.contains("tight")).toBe(true);
    expect(within(head).getByText("T3 Code")).toBeTruthy();
    expect(within(head).queryByRole("button", { name: "Access" })).toBeNull();
    expect(within(head).queryByRole("button", { name: "Turn into room" })).toBeNull();
    fireEvent.click(within(head).getByRole("button", { name: "Folder T3 Code actions" }));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
  });

  it("shows Access and Turn into room inline on row 2 at 3 columns and on one row at 4 columns", () => {
    const narrow = renderWindow(3);
    expect(narrow.region.querySelector(".win-head")?.classList.contains("stacked")).toBe(true);
    expect(within(narrow.region).getByRole("button", { name: "Access" })).toBeTruthy();
    fireEvent.click(within(narrow.region).getByRole("button", { name: "Turn into room" }));
    expect(narrow.onTurnIntoRoom).toHaveBeenCalledTimes(1);

    const wide = renderWindow(4, { folder: { ...folder, name: "Wide Folder" } });
    expect(wide.region.querySelector(".win-head")?.classList.contains("stacked")).toBe(false);
    expect(wide.region.style.height).toBe(`${WIN_HEAD + PAD * 2 + gridHeight(2)}px`);
    expect(within(wide.region).getByRole("button", { name: "Turn into room" })).toBeTruthy();
  });
});
