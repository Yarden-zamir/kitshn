import { buildGraph, type CardId, type Graph } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEMO_VIEWER } from "../ask/demo.ts";
import { CardCapabilities } from "./CardCapabilities.tsx";
import { demoGraph } from "./demo.ts";
import { lanDoors } from "./model.ts";
import type { RoomsStore } from "./store.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph: Graph = buildGraph(demoGraph(NOW));

function renderCard(cardId: string) {
  const run = vi.fn(async () => ({ ok: true, data: {} }));
  const store = { run, runBatch: vi.fn(), setNotice: vi.fn() } as unknown as RoomsStore;
  render(
    <CardCapabilities
      card={graph.cards.get(cardId as CardId)!}
      graph={graph}
      viewer={DEMO_VIEWER}
      now={NOW}
      store={store}
    />,
  );
  return { run, section: screen.getByRole("region", { name: "Capabilities" }) };
}

const menuItem = (name: string) => screen.getByRole("menuitem", { name: new RegExp(`^${name}`) });

describe("card capabilities", () => {
  it("lists one row per capability, and adds only what CAPABILITY_RULES allow", async () => {
    const { run, section } = renderCard("riffle");
    expect(
      within(section)
        .getAllByRole("listitem")
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Actions capability", "Secrets & values capability", "Workload capability"]);
    await userEvent.click(within(section).getByRole("button", { name: "+ Add capability" }));
    // It holds a workload already, and a place conflicts with it: neither is on offer.
    expect(screen.queryByRole("menuitem", { name: /^Workload/ })).toBeNull();
    expect(menuItem("Place").hasAttribute("disabled")).toBe(true);
    // A proxy and a repository come from their own ops, never from card.set_capability.
    expect(menuItem("API proxy").hasAttribute("disabled")).toBe(true);
    expect(menuItem("Repository").hasAttribute("disabled")).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("offers a workload driver only for a place that runs it", async () => {
    const { run } = renderCard("secrets");
    await userEvent.click(screen.getByRole("button", { name: "+ Add capability" }));
    // A card on no place takes no workload: a workload needs place-edge or a machine.
    expect(menuItem("Workload · Static site").hasAttribute("disabled")).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("removes an undoable capability at once, and asks first for one that Undo cannot bring back", async () => {
    const { run, section } = renderCard("riffle");
    await userEvent.click(
      within(section).getByRole("button", { name: "Remove the Secrets & values capability" }),
    );
    expect(run).toHaveBeenCalledWith("card.remove_capability", {
      cardId: "riffle",
      capability: "values_meta",
    });
    await userEvent.click(within(section).getByRole("button", { name: "Remove the Workload capability" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Workload?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(run).toHaveBeenLastCalledWith("card.remove_capability", {
      cardId: "riffle",
      capability: "workload",
    });
    // Actions come from their own op, so they have no Remove here.
    expect(within(section).queryByRole("button", { name: "Remove the Actions capability" })).toBeNull();
  });

  it("sets the ingress of a machine, and shows place-edge with no ingress and no Remove", async () => {
    const { run } = renderCard("attic");
    const ingress = screen.getByRole("group", { name: "Ingress of attic" });
    expect(within(ingress).getByRole("button", { name: "LAN" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(within(ingress).getByRole("button", { name: "Tunnel" }));
    expect(run).toHaveBeenCalledWith("place.set_ingress", { placeId: "attic", ingress: "tunnel" });
  });

  it("shows place-edge as always online, with no ingress control and no Remove", () => {
    const { section } = renderCard("place-edge");
    expect(within(section).getByText("Cloudflare edge · always online")).toBeTruthy();
    expect(within(section).queryByRole("group", { name: /^Ingress/ })).toBeNull();
    expect(within(section).queryByRole("button", { name: /^Remove/ })).toBeNull();
  });

  it("moves a site between place-edge and the machines, but never an Active Site", async () => {
    const { run, section } = renderCard("handbook");
    await userEvent.click(within(section).getByRole("button", { name: "Change place" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "studio",
      "pi",
      "Cloudflare edge",
    ]);
    await userEvent.click(menuItem("Cloudflare edge"));
    expect(run).toHaveBeenCalledWith("card.set_place", { cardId: "handbook", placeId: "place-edge" });
  });

  it("keeps an Active Site on place-edge", () => {
    const { section } = renderCard("trek-site");
    expect(within(section).queryByRole("button", { name: "Change place" })).toBeNull();
  });
});

describe("LAN doors", () => {
  it("opens the lanPort of a card on a lan machine that everyone views, and closes it in Lockdown", () => {
    expect([...lanDoors(graph, NOW, "off")]).toEqual([["wiki", 8080]]);
    expect([...lanDoors(graph, NOW, "pause")]).toEqual([["wiki", 8080]]);
    expect(lanDoors(graph, NOW, "lockdown").size).toBe(0);
  });
});
