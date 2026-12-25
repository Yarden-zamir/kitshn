import { buildGraph, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoGraph } from "./demo.ts";
import { ChangeSummary, EntityText, formatChangeText } from "./EntityText.tsx";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = () => buildGraph(demoGraph(NOW));

describe("EntityText and ChangeSummary", () => {
  it("says which Action does not run by itself any more", () => {
    expect(formatChangeText("card.look_end riffle backup", graph())).toBe(
      "Ended that backup runs by itself on riffle",
    );
  });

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
    expect(formatChangeText("wire.set w-mc-sam on card:minecraft", g)).toBe(
      "Granted sam CONTROL on minecraft",
    );
    expect(formatChangeText("pause.set restart-pages", g)).toBe("Restarted public pages");
    expect(formatChangeText("room.create Games", g)).toBe("Created Room Games");
    expect(formatChangeText("member.attest Fix room:games · T3 on Kitchen", g)).toBe(
      "Identified caller Fix room:games · T3 on Kitchen",
    );
    expect(formatChangeText("ask.answer 550e8400-e29b-41d4-a716-446655440000 1h", g)).toBe(
      "Approved a request (1h)",
    );
    expect(formatChangeText("change.undo change-seed-2", g)).toBe("Undid a change");
    expect(formatChangeText("subscriptions.create s1 job.ended card:riffle", g)).toBe(
      "Subscribed to job.ended of riffle",
    );
    expect(formatChangeText("subscriptions.delete s1 job.ended room:games", g)).toBe(
      "Deleted the subscription to job.ended of Games",
    );

    render(<ChangeSummary summary="card.move riffle to games" graph={g} nav={{ onOpenCard, onFocusRoom }} />);
    await userEvent.click(screen.getByRole("button", { name: "riffle" }));
    expect(onOpenCard).toHaveBeenCalledWith("riffle" as CardId);
    await userEvent.click(screen.getByRole("button", { name: "Games" }));
    expect(onFocusRoom).toHaveBeenCalledWith("games" as RoomId);
  });

  it("names cards and devices in change summaries, including deleted names with spaces", () => {
    const g = graph();
    expect(formatChangeText("card.set_capability studio workload", g)).toBe("Updated workload on studio");
    expect(formatChangeText("card.delete Team notes c1", g)).toBe("Deleted Team notes");
    expect(formatChangeText("device.revoke My laptop token-1", g)).toBe("Revoked My laptop");
    expect(formatChangeText("machine.join Work laptop place-1", g)).toBe("Joined Work laptop");
  });

  it("handles bare context ids, unknown ids, and null graph safely", () => {
    const g = graph();
    const { rerender } = render(
      <EntityText text="Card riffle runs in Room games; missing card:nope." graph={g} />,
    );
    expect(document.body.textContent).toBe("riffle runs in Games; missing card:nope.");

    rerender(<EntityText text="Refused: needs control on card:riffle." graph={null} />);
    expect(document.body.textContent).toBe("Refused: needs control on card:riffle.");
  });
});
