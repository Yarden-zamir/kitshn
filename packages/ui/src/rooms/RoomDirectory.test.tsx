import type { Room, RoomId } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { RoomSelect } from "./RoomDirectory.tsx";

const home: Room = { id: "home" as RoomId, parentRoomId: null, name: "Home" };
const media: Room = { id: "media" as RoomId, parentRoomId: home.id, name: "Media" };

it("reveals the selected branch, keeps disclosure separate and returns focus on Escape", async () => {
  const change = vi.fn();
  const user = userEvent.setup();
  render(<RoomSelect rooms={[media, home]} value={media.id} onChange={change} />);
  const trigger = screen.getByRole("button", { name: "Home / Media", expanded: false });
  expect(screen.getAllByRole("button")).toHaveLength(1);
  await user.click(trigger);
  const toggle = screen.getByRole("button", { name: "Folders in Home", expanded: true });
  expect(screen.getByRole("button", { name: "Media", pressed: true })).toBeTruthy();
  await user.click(toggle);
  expect(screen.queryByRole("button", { name: "Media" })).toBeNull();
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Home" }));
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(trigger);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(change).not.toHaveBeenCalled();
});

it("keeps a visible Folder selectable when its parent is absent and respects a busy picker", async () => {
  const change = vi.fn();
  const user = userEvent.setup();
  const props = { rooms: [media], value: null, onChange: change };
  const { rerender } = render(<RoomSelect {...props} />);
  await user.click(screen.getByRole("button", { name: "Choose Room" }));
  await user.click(screen.getByRole("button", { name: "Media" }));
  expect(change).toHaveBeenCalledWith(media.id);
  await user.click(screen.getByRole("button", { name: "Choose Room" }));
  rerender(<RoomSelect {...props} value={media.id} disabled />);
  const trigger = screen.getByRole("button", { name: "Media", expanded: false });
  expect(trigger).toHaveProperty("disabled", true);
  await user.click(trigger);
  rerender(<RoomSelect {...props} value={media.id} />);
  expect(screen.getAllByRole("button")).toHaveLength(1);
});
