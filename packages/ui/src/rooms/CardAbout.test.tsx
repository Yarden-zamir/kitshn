import { buildGraph, type CardId, type MemberId } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CardAbout } from "./CardAbout.tsx";
import { demoGraph } from "./demo.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = buildGraph(demoGraph(NOW));

describe("the name and notes of a card", () => {
  it("renames a card and edits its notes through card.set_data, sending only what changed", async () => {
    const card = graph.cards.get("docs" as CardId)!;
    const run = vi.fn(async () => ({ ok: true as const, data: {} }));
    render(
      <CardAbout
        card={card}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: run as never }}
      />,
    );
    const form = screen.getByRole("form", { name: "Name and notes" });
    const save = within(form).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.clear(within(form).getByLabelText("Name"));
    expect(save.disabled).toBe(true);
    await userEvent.type(within(form).getByLabelText("Name"), "Handbook");
    await userEvent.type(within(form).getByLabelText("Notes"), "Team docs");
    await userEvent.click(save);
    expect(run).toHaveBeenCalledWith("card.set_data", {
      cardId: "docs",
      name: "Handbook",
      notes: `${card.notes}Team docs`,
    });
  });

  it("shows only the notes to a viewer who may not change the card", () => {
    const card = { ...graph.cards.get("docs" as CardId)!, notes: "Read me" };
    render(
      <CardAbout
        card={card}
        graph={graph}
        viewer={"nobody" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: vi.fn() as never }}
      />,
    );
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.getByText("Read me")).toBeTruthy();
  });
});
