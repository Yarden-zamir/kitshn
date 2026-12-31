import { LAN_NO_ADDRESS } from "@kitshn/core/client";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { writePlace } from "../lib/place.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([true, false])("says why an app from a LAN machine has no address: %s", async (lan) => {
  localStorage.clear();
  sessionStorage.clear();
  writePlace("panel", { card: "riffle", cards: ["riffle"] });
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const snapshot = await source.load();
  const { placeId } = snapshot.graph.cards.find(({ id }) => id === "riffle")!;
  const cards = snapshot.graph.cards.map((card) => {
    const { place } = card.capabilities;
    if (!lan || card.id !== placeId || !place) return card;
    const config = { ...place.config, lanCards: ["riffle"] };
    return { ...card, capabilities: { ...card.capabilities, place: { ...place, config } } };
  });
  vi.spyOn(source, "load").mockResolvedValue({ ...snapshot, graph: { ...snapshot.graph, cards } });
  render(<App demo source={source} />);
  await screen.findByRole("region", { name: "Capabilities" });
  // Its settings still name an address, and nothing serves it.
  expect(screen.queryAllByText(LAN_NO_ADDRESS, { selector: ".card-panel > p" })).toHaveLength(lan ? 1 : 0);
  expect(document.querySelectorAll(".card-panel > .address")).toHaveLength(lan ? 0 : 1);
});
