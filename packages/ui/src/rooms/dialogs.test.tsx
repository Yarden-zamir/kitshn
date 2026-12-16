// Copy at the point of action: the pending move of a Folder says Folder, and a new card in a public Room warns that
// everyone gains view.
import { EVERYONE_MEMBER_ID, buildGraph, type MemberId } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoMoveAsks } from "../ask/demo.ts";
import { demoGraph } from "./demo.ts";
import { NewCardDialog } from "./NewCardDialog.tsx";
import { PendingMoveDialog } from "./PendingMoves.tsx";
import { moveOfAsk } from "./pending-moves.ts";
import type { RoomsSnapshot } from "./source.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const input = demoGraph(NOW);
const graph = buildGraph(input);

describe("pending move dialog", () => {
  it("tells the mover of a Folder to move the Folder again", () => {
    const folderAsk = demoMoveAsks(NOW).mine.find((ask) => ask.op === "room.move");
    const move = folderAsk && moveOfAsk(graph, folderAsk, true);
    if (!move) throw new Error("the demo has no Folder move");
    render(
      <PendingMoveDialog
        move={move}
        graph={graph}
        complete
        viewer={"you" as MemberId}
        now={NOW}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onCancel={vi.fn()}
        canAnswer
        onOpenInbox={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Pending move" });
    expect(dialog.textContent).toContain("move the Folder again");
    expect(dialog.textContent).not.toContain("move the card again");
  });
});

describe("new card dialog", () => {
  it.each(["group", "everyone"])(
    "keeps an explicitly selected Room usable with hidden membership (%s)",
    async (kind) => {
      const owners = input.members.find((m) => m.id === "owners")!;
      const partial = buildGraph({
        ...input,
        members: input.members.map((m) =>
          m.id === owners.id && m.kind === "set" ? { ...m, memberIds: [] } : m,
        ),
        wires: input.wires.map((w) =>
          w.id === "w-sites-you"
            ? kind === "group"
              ? { ...w, who: owners.id }
              : { ...w, who: EVERYONE_MEMBER_ID, asks: owners.id }
            : w,
        ),
      });
      const snapshot = {
        graph: input,
        admin: false,
        viewer: "dana",
        pauseMode: "off",
      } as unknown as RoomsSnapshot;
      render(
        <NewCardDialog
          graph={partial}
          snapshot={snapshot}
          now={NOW}
          run={vi.fn() as never}
          onCreated={vi.fn()}
          onPick={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Choose Room" }));
      await userEvent.click(screen.getByRole("button", { name: "Sites" }));
      await userEvent.type(screen.getByLabelText("Name"), "Lunch");
      for (const name of ["Choose file", "Create card"])
        expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false);
    },
  );
  it.each(["pause", "off"] as const)(
    "checks the selected Room before opening the picker on a partial map (%s)",
    async (pauseMode) => {
      const snapshot = { graph: input, admin: false, viewer: "dana", pauseMode } as unknown as RoomsSnapshot;
      const onPick = vi.fn(async () => {});
      render(
        <NewCardDialog
          graph={graph}
          snapshot={snapshot}
          now={NOW}
          run={vi.fn() as never}
          onCreated={vi.fn()}
          onPick={onPick}
          onClose={vi.fn()}
        />,
      );
      const picker = screen.getByRole("button", { name: "Choose file" }) as HTMLButtonElement;
      expect(picker.disabled).toBe(true);
      const fileInput = screen.getByLabelText("Start from a file");
      const file = new File(["notes"], "notes.txt");
      expect(fileInput.hasAttribute("disabled")).toBe(true);
      await userEvent.upload(fileInput, file);
      expect(onPick).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Choose Room" }));
      await userEvent.click(screen.getByRole("button", { name: "Folders in Home lab" }));
      const room = screen.getByRole("button", { name: /Media/ });
      expect(room.getAttribute("aria-pressed")).toBe("false");
      await userEvent.click(room);
      expect(picker.disabled).toBe(pauseMode === "pause");
      if (pauseMode === "off") {
        const current = screen.getByRole("button", { name: "Home lab / Media", expanded: false });
        await userEvent.upload(fileInput, file);
        expect(onPick).toHaveBeenCalledWith(
          file,
          [...graph.rooms.values()].find((r) => r.name === "Media")?.id,
          "",
          expect.any(Function),
        );
        await userEvent.click(current);
        await userEvent.click(screen.getByRole("button", { name: "Private" }));
        expect(picker.disabled).toBe(true);
      }
    },
  );
  it("warns that everyone gains view when the Room is public", async () => {
    const snapshot = { graph: input, admin: true, pauseMode: "off" } as unknown as RoomsSnapshot;
    render(
      <NewCardDialog
        graph={graph}
        snapshot={snapshot}
        now={NOW}
        run={vi.fn() as never}
        onCreated={vi.fn()}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "New Card" });
    const rooms = within(dialog).getByRole("group", { name: "Room" });
    await userEvent.click(within(rooms).getByRole("button", { name: "Private" }));
    await userEvent.click(within(rooms).getByRole("button", { name: /Web apps/ }));
    expect(within(dialog).getByRole("note").textContent).toContain("Everyone gains view");
    await userEvent.click(within(rooms).getByRole("button", { name: /Web apps/ }));
    await userEvent.click(within(rooms).getByRole("button", { name: /Games/ }));
    expect(within(dialog).queryByText(/Everyone gains view/)).toBeNull();
  });
});
