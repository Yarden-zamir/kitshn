// A yes to a page with a view offers "Show it in my views" to the person who says it, and to nobody else. A new page has no
// card yet, so the switch waits until it is on the map.
import { buildGraph, type RequestView, type ViewOffer } from "@kitshn/core/client";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { RequestPrompt, YOU_APPROVED } from "../ask/RequestPrompt.tsx";
import { readUiPrefs } from "../lib/prefs.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { useRoomViews } from "./views.ts";

beforeEach(() => localStorage.clear());

const offered = (view: ViewOffer | undefined, notice?: string) => {
  cleanup();
  const request: RequestView = {
    id: "one",
    installation: "home",
    caller: "builder",
    originDevice: null,
    op: "card.create",
    target: "room:garden",
    text: "",
    effects: [],
    decision: { headline: null, lines: [], undo: "history", access: "none", ...(view && { view }) },
    expiresAt: Date.now() + 60_000,
    state: notice === YOU_APPROVED ? "ready" : "denied",
    rows: [],
  };
  render(
    <RequestPrompt
      request={request}
      onRespond={async () => {}}
      onClose={() => {}}
      {...(notice && { notice })}
    />,
  );
  return screen.queryByRole("switch", { name: "Show Machines in my views. This device only." });
};
const NEW = { name: "Machines", roomId: "garden" };

it("offers the view only after a yes of this person", () => {
  expect(offered(NEW)).toBeNull();
  expect(offered(NEW, "You denied it.")).toBeNull();
  expect(offered(undefined, YOU_APPROVED)).toBeNull();
  // A newer Worker can offer what this screen does not know.
  expect(offered({ name: "Machines" } as never, YOU_APPROVED)).toBeNull();
  fireEvent.click(offered({ name: "Machines", cardId: "card-1" }, YOU_APPROVED)!);
  expect(readUiPrefs().cardViews).toEqual(["card-1"]);
});

it("finds the card of a new page once it is there, and then waits no more", async () => {
  const base = await demoRoomsSource({ latencyMs: 0, live: false }).load();
  const { id, roomId } = base.graph.cards[0]!;
  const wanted = { name: "Machines", roomId };
  fireEvent.click(offered(wanted, YOU_APPROVED)!);
  expect(readUiPrefs()).toMatchObject({ cardViews: [], wantedViews: [wanted] });
  const named = (name: string) =>
    buildGraph({
      ...base.graph,
      cards: base.graph.cards.map((card) =>
        card.id === id
          ? {
              ...card,
              capabilities: {
                ...card.capabilities,
                view: { version: 1, config: { name, needs: [] }, grantedBy: "owner" } as never,
              },
            }
          : card,
      ),
    });
  const snapshot = {
    ...base,
    views: { v: { name: "View: Machines", cardId: id } },
  } as unknown as RoomsSnapshot;
  const names = () => result.current.map(({ name }) => name);
  const { result, rerender } = renderHook(({ graph }) => useRoomViews(graph, snapshot), {
    initialProps: { graph: named("Another") },
  });
  expect(names()).toEqual(["Map", "List"]);
  rerender({ graph: named("Machines") });
  expect(names()).toEqual(["Map", "List", "Machines"]);
  expect(readUiPrefs()).toMatchObject({ cardViews: [id], wantedViews: [] });
});

it("takes the wish back with the same switch", () => {
  const button = offered(NEW, YOU_APPROVED)!;
  fireEvent.click(button);
  fireEvent.click(button);
  expect(readUiPrefs().wantedViews).toEqual([]);
});
