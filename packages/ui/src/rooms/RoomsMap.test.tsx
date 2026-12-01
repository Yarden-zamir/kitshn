import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";
import type { RoomsSource } from "./source.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

function renderApp(source: RoomsSource = demoRoomsSource({ latencyMs: 0, live: false })) {
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { source, call };
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tile = (name: RegExp) => screen.getByRole("button", { name });

describe("Rooms map", () => {
  it("shows Private flush with muted cards, and blooms the cards that a Wire reaches", async () => {
    renderApp();
    const privateRoom = await room("Private");
    expect(privateRoom.classList.contains("private")).toBe(true);
    expect(
      within(privateRoom)
        .getByRole("button", { name: /^notes\.html/ })
        .classList.contains("muted"),
    ).toBe(true);
    expect(
      within(privateRoom)
        .getByRole("button", { name: /^trip\.mp4/ })
        .classList.contains("lit"),
    ).toBe(true);
    expect(tile(/^riffle/).classList.contains("lit")).toBe(true);
  });

  it("renders no native title and no <select>, with every panel open", async () => {
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Home lab 4" }));
    await userEvent.click(screen.getByRole("button", { name: "👥 Who ▸" }));
    await userEvent.click(screen.getByRole("button", { name: /Inbox/ }));
    fireEvent.keyDown(tile(/^riffle/), { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "Access for Home lab" })).toBeTruthy();
    expect(document.body.querySelectorAll("[title], select")).toHaveLength(0);
  });

  it("moves a card from its panel through card.move, and Undo reverts it", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^notes\.html/), { key: "Enter" });
    const moveTo = screen.getByRole("group", { name: "Move to" });
    await userEvent.click(within(moveTo).getByRole("button", { name: "Games" }));
    expect(call).toHaveBeenCalledWith("card.move", { cardId: "notes", toRoomId: "games" });
    const moved = await within(await room("Games")).findByRole("button", { name: /^notes\.html/ });
    expect(moved.classList.contains("lit")).toBe(true);
    // Undo turns on once the Worker answers with the change id.
    const undo = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    await waitFor(() => expect(undo.disabled).toBe(false));
    await userEvent.click(undo);
    expect(await within(await room("Private")).findByRole("button", { name: /^notes\.html/ })).toBeTruthy();
  });

  it("refuses every change while paused, and says so", async () => {
    const { call } = renderApp();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "■ Pause…" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause kitshn" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Pause" }));
    expect(await screen.findByText("PAUSED")).toBeTruthy();
    fireEvent.keyDown(tile(/^notes\.html/), { key: "Enter" });
    await userEvent.click(
      within(screen.getByRole("group", { name: "Move to" })).getByRole("button", { name: "Games" }),
    );
    expect(call).toHaveBeenLastCalledWith("card.move", { cardId: "notes", toRoomId: "games" });
    expect(await screen.findByText(/kitshn is paused/)).toBeTruthy();
    expect(await within(await room("Private")).findByRole("button", { name: /^notes\.html/ })).toBeTruthy();
  });
});

describe("Access Matrix", () => {
  it("groups Wires by CTRL / USE / VIEW with the rollup of direct Wires inside", async () => {
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Home lab 4" }));
    const matrix = screen.getByRole("dialog", { name: "Access for Home lab" });
    expect(within(matrix).getByTestId("rollup").textContent).toBe(
      "+1 direct Wire on 1 card or Folder inside",
    );
    const use = within(matrix).getByText("USE").closest(".tier") as HTMLElement;
    expect(within(use).getByText("family")).toBeTruthy();
    expect(within(use).getByText("2 ops")).toBeTruthy();
    expect(within(use).getByText("asks you")).toBeTruthy();
  });

  it("makes a Room public through room.set_public, and keeps Private private", async () => {
    const { call } = renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Home lab 4" }));
    const matrix = screen.getByRole("dialog", { name: "Access for Home lab" });
    await userEvent.click(within(matrix).getByRole("switch", { name: /Public/ }));
    expect(call).toHaveBeenCalledWith("room.set_public", { roomId: "home-lab", public: true });
    await waitFor(() =>
      expect((within(matrix).getByRole("switch", { name: /Public/ }) as HTMLInputElement).checked).toBe(true),
    );
  });

  it("shows the K-105 reason and sends nothing when a revoke would lock the owner out", async () => {
    const { call } = renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Owner 1" }));
    const matrix = screen.getByRole("dialog", { name: "Access for Owner" });
    await userEvent.click(within(matrix).getByRole("button", { name: /you/ }));
    await userEvent.click(within(matrix).getByRole("button", { name: "Revoke" }));
    expect(within(matrix).getByRole("alert").textContent).toMatch(/K-105/);
    expect(call).not.toHaveBeenCalledWith("wire.delete", expect.anything());
  });

  it("extends a timed Wire and toggles `public` on a card", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const matrix = screen.getByRole("dialog", { name: "Access for minecraft" });
    await userEvent.click(within(matrix).getByRole("button", { name: /sam/ }));
    await userEvent.click(within(matrix).getByRole("button", { name: "+1h" }));
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ wireId: "w-mc-sam", who: "sam" }),
    );
    await userEvent.click(within(matrix).getByRole("switch", { name: /Public/ }));
    expect(call).toHaveBeenCalledWith("card.set_public", { cardId: "minecraft", public: true });
    expect(await within(await room("Games")).findByText("PUBLIC")).toBeTruthy();
  });
});

describe("Who drawer", () => {
  it("starts collapsed and highlights where a Member reaches, dimming the rest", async () => {
    renderApp();
    await room("Games");
    expect(screen.queryByRole("complementary", { name: "Who" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "👥 Who ▸" }));
    const sam = within(screen.getByRole("complementary", { name: "Who" })).getByRole("button", {
      name: /sam/,
    });
    sam.focus();
    await userEvent.keyboard("{Enter}");
    expect(sam.getAttribute("aria-pressed")).toBe("true");
    expect((await room("Games")).classList.contains("lit")).toBe(true);
    expect((await room("Machines")).classList.contains("dim")).toBe(true);
    expect(tile(/^minecraft/).querySelector(".tier-mark")?.textContent).toBe("CTRL");
    expect(tile(/^studio/).classList.contains("dim")).toBe(true);
  });

  it("highlights search matches the same way", async () => {
    renderApp();
    await room("Games");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search cards" }), "example.com");
    expect(tile(/^riffle/).classList.contains("dim")).toBe(false);
    expect(tile(/^secrets/).classList.contains("dim")).toBe(true);
  });
});

describe("live Asks", () => {
  it("announces a new Ask in the bottom-right toast and opens the Inbox from it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<App demo source={demoRoomsSource({ latencyMs: 0 })} />);
      await room("Games");
      await act(() => vi.advanceTimersByTimeAsync(3000));
      const toast = await screen.findByText(/claude-laptop asks compose\.deploy on riffle/);
      await userEvent.click(
        within(toast.closest(".toast") as HTMLElement).getByRole("button", { name: "Review" }),
      );
      expect(await screen.findByRole("dialog", { name: "Inbox" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
