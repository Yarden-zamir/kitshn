// A Screen that two people change at once: nobody writes over the other one, and nobody loses what they chose.
import { buildGraph, refusalMessage, screenOf, type CardId } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { DEMO_SCREEN, demoRoomsSource } from "./demo.ts";
import { ScreenSettings } from "./ScreenSettings.tsx";
import type { RoomsStore } from "./store.ts";

const VIEWS = ["map", "list"].map((id) => ({ id, name: id }));
const changed = {
  ok: false,
  error: { code: "refused", message: refusalMessage({ reason: "settings-changed" }) },
};

it("keeps a choice that came too late, and saves it over the new settings or drops it", async () => {
  const snapshot = await demoRoomsSource({ latencyMs: 0, live: false }).load();
  const runBatch = vi.fn<RoomsStore["runBatch"]>(async () => [changed] as never);
  const draw = (version: number, config: object) => {
    const graph = buildGraph(snapshot.graph);
    const card = graph.cards.get(DEMO_SCREEN as CardId)!;
    const now = { ...card, capabilities: { screen: { version, config: config as never, grantedBy: null } } };
    expect(screenOf(now)).not.toBeNull();
    return (
      <ScreenSettings
        card={now}
        graph={graph}
        snapshot={snapshot}
        now={Date.now()}
        views={VIEWS}
        store={{ runBatch }}
      />
    );
  };
  const { rerender } = render(draw(4, { start: true }));
  const opens = within(screen.getByRole("group", { name: "Opens with" }));
  await userEvent.click(opens.getByRole("button", { name: "map" }));
  const sent = () => runBatch.mock.lastCall![0][0]!.input;
  expect(sent()).toMatchObject({ version: 4, config: { first: "map", start: true } });
  // The settings of the other person arrive, and the choice still stands there.
  rerender(draw(5, { start: true, views: ["map"] }));
  const save = await screen.findByRole("button", { name: "Save mine" });
  expect(opens.getByRole("button", { name: "map" }).getAttribute("aria-pressed")).toBe("true");
  runBatch.mockResolvedValueOnce([{ ok: true, data: {} }] as never);
  await userEvent.click(save);
  expect(sent()).toMatchObject({ version: 5, config: { first: "map", start: true, views: ["map"] } });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save mine" })).toBeNull());

  await userEvent.click(opens.getByRole("button", { name: "map" }));
  await userEvent.click(await screen.findByRole("button", { name: "Keep theirs" }));
  expect(opens.getByRole("button", { name: "Automatic" }).getAttribute("aria-pressed")).toBe("true");
});
