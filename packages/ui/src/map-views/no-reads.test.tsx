import { buildGraph, firstViewWire, viewMemberId, type MemberId } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ViewReads } from "../lib/state.ts";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { NoReads, readsNothing } from "./NoReads.tsx";
import { LIST_VIEW } from "./views.ts";

const MAP = viewMemberId("map");
const NOW = Date.now();
const base = await demoRoomsSource().load();
const says = (reads: ViewReads | "all") => ({ [MAP]: { name: "View: Map", reads, may: [] } });
const none: ViewReads = { rooms: [], cards: [], members: [], wires: [] };
const nothing = says(none);

function show(more: Partial<RoomsSnapshot> = {}) {
  const snapshot = { ...base, graph: demoGraph(NOW), views: nothing, ...more };
  const runCall = vi.fn(async () => ({ ok: true }));
  const onOther = vi.fn();
  render(
    <NoReads
      of={null}
      onLeave={() => {}}
      other={LIST_VIEW}
      onOther={onOther}
      onOpenCard={() => {}}
      name="Map"
      member={MAP}
      graph={buildGraph(snapshot.graph)}
      snapshot={snapshot}
      now={NOW}
      store={{ runCall } as never}
    />,
  );
  return { runCall, onOther };
}

describe("a view that may read nothing", () => {
  it("is one whose shares leave nothing of a map that is not empty", () => {
    const graph = demoGraph(NOW);
    expect(readsNothing({ graph, views: nothing }, MAP)).toBe(true);
    // Its Member is gone: an older kitshn could delete it.
    expect(readsNothing({ graph, views: {} }, MAP)).toBe(true);
    expect(readsNothing({ graph, views: says("all") }, MAP)).toBe(false);
    expect(readsNothing({ graph, views: says({ ...none, cards: [graph.cards[0]!.id] }) }, MAP)).toBe(false);
    // A kitshn that does not say it, and a person who sees nothing either.
    expect(readsNothing({ graph, views: undefined }, MAP)).toBe(false);
    expect(readsNothing({ graph: { ...graph, rooms: [], cards: [] }, views: nothing }, MAP)).toBe(false);
  });

  it("says so, and gives the first share back to whoever may give it", async () => {
    const { runCall } = show();
    expect(screen.getByRole("status").textContent).toContain("The Map may read nothing.");
    await userEvent.click(screen.getByRole("button", { name: "Share everything with the Map" }));
    expect(runCall).toHaveBeenCalledWith(
      { name: "wire.set", input: { wireId: null, ...firstViewWire(MAP) } },
      { click: true },
    );
  });

  it("leads somebody else to another view, and shares nothing for them", async () => {
    const { onOther } = show({ viewer: "dana" as MemberId });
    expect(screen.getByRole("status").textContent).toContain("An owner of this kitshn can.");
    await userEvent.click(screen.getByRole("button"));
    expect(onOther).toHaveBeenCalledWith("list");
  });
});
