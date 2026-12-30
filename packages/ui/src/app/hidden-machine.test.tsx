// `map/hidden-machine`: what somebody reads who may open apps and see neither their machine nor the card of the edge.
import { HIDDEN_PLACE_ID, PLACE_EDGE_ID, type CardId, type GraphInput } from "@kitshn/core/client";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { writePlace } from "../lib/place.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

/** The demo map as such a person gets it: without a machine, and with an app that runs nowhere. */
const unseen = (graph: GraphInput): GraphInput => {
  const places = new Set(
    graph.cards.filter((card) => card.capabilities.place !== undefined).map(({ id }) => id),
  );
  return {
    ...graph,
    cards: graph.cards
      .filter(({ id }) => !places.has(id))
      .map((card) => ({
        ...card,
        links: card.links.filter((link) => !places.has(link.toCardId as CardId)),
        placeId:
          card.id === "vite"
            ? null
            : card.placeId === null || card.placeId === PLACE_EDGE_ID
              ? card.placeId
              : HIDDEN_PLACE_ID,
      })),
    wires: graph.wires.filter((wire) => !places.has(wire.targetId as CardId)),
  };
};

async function open(cardId: string | null) {
  localStorage.clear();
  sessionStorage.clear();
  // What was open before a reload.
  if (cardId === null) window.history.replaceState(null, "", "/#activity");
  else writePlace("panel", { card: cardId, cards: [cardId] });
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const snapshot = await source.load();
  vi.spyOn(source, "load").mockResolvedValue({ ...snapshot, graph: unseen(snapshot.graph) });
  const page = await source.panels.history({ category: "all" });
  vi.spyOn(source.panels, "history").mockResolvedValue({
    ...page,
    items: page.items.map((item) =>
      item.kind === "job" && item.job.placeId !== null
        ? { ...item, job: { ...item.job, placeId: HIDDEN_PLACE_ID } }
        : item,
    ),
  });
  render(<App demo source={source} />);
  await screen.findByRole("region", { name: "Room Games" });
  return source;
}

it.each([
  ["riffle", "a machine that you can't see"],
  ["docs", "the Cloudflare edge"],
  ["vite", null],
])("opens the map and says where %s runs", async (id, where) => {
  await open(id);
  await screen.findByRole("region", { name: "Capabilities" });
  const label = screen.queryByText("Configured place", { selector: ".card-panel-row > .muted" });
  expect(label?.nextElementSibling?.textContent ?? null).toBe(where);
  expect(document.body.textContent).not.toContain("The map data is broken");
  expect(document.body.innerHTML).not.toContain(HIDDEN_PLACE_ID);
});

it("names no machine in the search and in Activity", async () => {
  await open(null);
  fireEvent.click(await screen.findByRole("button", { name: /manage\.py backfill/ }));
  expect(await screen.findByText("a machine that you can't see")).toBeTruthy();
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const find = await screen.findByRole("combobox", { name: /^Find a Room/ });
  fireEvent.change(find, { target: { value: "riffle" } });
  // The card, and each of its Actions.
  const rows = (await screen.findAllByRole("option")).map((each) => each.textContent!);
  const riffle = rows.filter((row) => /riffle · Home lab/.test(row));
  expect(riffle.length).toBeGreaterThan(1);
  for (const row of riffle) expect(row).toContain("a machine that you can't see");
  expect(document.body.innerHTML).not.toContain(HIDDEN_PLACE_ID);
});
