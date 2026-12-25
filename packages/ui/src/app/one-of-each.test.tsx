// `map/one-of-each`: React keeps an old copy of a part each time that two parts beside each other have the same key.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { writePlace } from "../lib/place.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

it("shows each part of a card once, also a Site whose files somebody puts online by hand", async () => {
  localStorage.clear();
  sessionStorage.clear();
  const problems = vi.spyOn(console, "error").mockImplementation(() => {});
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const { graph } = await source.load();
  const cards = graph.cards.filter(({ capabilities }) => capabilities.workload?.config).map(({ id }) => id);
  expect(cards.length).toBeGreaterThan(0);
  for (const id of cards) {
    writePlace("panel", { card: id, cards: [id] });
    render(<App demo source={source} />);
    await screen.findByRole("region", { name: "Capabilities" });
    cleanup();
  }
  const doubled = problems.mock.calls.filter(([text]) => String(text).includes("same key"));
  expect(doubled).toEqual([]);
});
