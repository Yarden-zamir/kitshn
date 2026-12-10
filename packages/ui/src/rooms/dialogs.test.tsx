// Copy at the point of action: the pending move of a Folder says Folder, and a new card in a public Room warns that
// everyone gains view.
import { buildGraph, type MemberId, type RoomId } from "@kitshn/core/client";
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
  it("warns that everyone gains view when the Room is public", async () => {
    const snapshot = { graph: input, admin: true, pauseMode: "off" } as unknown as RoomsSnapshot;
    render(
      <NewCardDialog
        graph={graph}
        snapshot={snapshot}
        now={NOW}
        run={vi.fn() as never}
        onCreated={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "New Card" });
    const rooms = within(dialog).getByRole("group", { name: "Room" });
    await userEvent.click(within(rooms).getByRole("button", { name: /Web apps/ }));
    expect(within(dialog).getByRole("note").textContent).toContain("Everyone gains view");
    await userEvent.click(within(rooms).getByRole("button", { name: /Games/ }));
    expect(within(dialog).queryByText(/Everyone gains view/)).toBeNull();
  });
});
