import { buildGraph, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoGraph } from "./demo.ts";
import { ChangeSummary, EntityText, formatChangeText } from "./EntityText.tsx";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = () => buildGraph(demoGraph(NOW));

describe("EntityText and ChangeSummary", () => {
  it("turns raw target keys and Worker-labeled refs into clickable card, Room and Member chips", async () => {
    const g = graph();
    const onOpenCard = vi.fn();
    const onFocusRoom = vi.fn();
    const onHighlightMember = vi.fn();

    render(
      <EntityText
        text='Refused: needs control on "riffle" (card:riffle), control on Room "Games" (room:games), view on card:trek-site, member:dana.'
        graph={g}
        nav={{ onOpenCard, onFocusRoom, onHighlightMember }}
      />,
    );

    // No raw ids remain in the rendered text.
    expect(document.body.textContent).not.toContain("card:riffle");
    expect(document.body.textContent).not.toContain("room:games");
    expect(document.body.textContent).not.toContain("card:trek-site");
    expect(document.body.textContent).not.toContain("member:dana");

    await userEvent.click(screen.getByRole("button", { name: "riffle" }));
    expect(onOpenCard).toHaveBeenCalledWith("riffle" as CardId);

    await userEvent.click(screen.getByRole("button", { name: "Games" }));
    expect(onFocusRoom).toHaveBeenCalledWith("games" as RoomId);

    await userEvent.click(screen.getByRole("button", { name: "trek-site" }));
    expect(onOpenCard).toHaveBeenCalledWith("trek-site" as CardId);

    await userEvent.click(screen.getByRole("button", { name: "dana" }));
    expect(onHighlightMember).toHaveBeenCalledWith("dana" as MemberId);
  });

  it("formats kernel change summaries into human text with clickable entity chips", async () => {
    const g = graph();
    const onOpenCard = vi.fn();
    const onFocusRoom = vi.fn();

    expect(formatChangeText("card.move riffle to games", g)).toBe("Moved riffle to Games");
    expect(formatChangeText("card.set_public trek-site true", g)).toBe("Made trek-site public");
    expect(formatChangeText("wire.set w-mc-sam on card:minecraft", g)).toBe(
      "Granted sam CONTROL on minecraft",
    );
    expect(formatChangeText("room.create Games", g)).toBe("Created Room Games");
    expect(formatChangeText("change.undo change-seed-2", g)).toBe("Undid a change");

    render(<ChangeSummary summary="card.move riffle to games" graph={g} nav={{ onOpenCard, onFocusRoom }} />);
    await userEvent.click(screen.getByRole("button", { name: "riffle" }));
    expect(onOpenCard).toHaveBeenCalledWith("riffle" as CardId);
    await userEvent.click(screen.getByRole("button", { name: "Games" }));
    expect(onFocusRoom).toHaveBeenCalledWith("games" as RoomId);
  });
});
