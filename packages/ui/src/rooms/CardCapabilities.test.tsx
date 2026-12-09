import { buildGraph, type CardId, type Graph } from "@kitshn/core/client";
import { cleanup, render, screen, within } from "@testing-library/react";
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
  it("lists one row per capability, and offers no Add when the card can take nothing more", () => {
    const { section } = renderCard("riffle");
    expect(
      within(section)
        .getAllByRole("listitem")
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Actions capability", "Vault preview policy capability", "Workload capability"]);
    // Its workload, policy and Actions are held, and the rest have their own op or belong to kitshn.
    expect(within(section).queryByRole("button", { name: "+ Add capability" })).toBeNull();
  });

  it("offers only what card.set_capability can add: a site or Worker on a card with no place", async () => {
    const { run, section } = renderCard("secrets");
    await userEvent.click(within(section).getByRole("button", { name: "+ Add capability" }));
    // A machine driver needs a machine, and a place, proxy, repo or Actions never come from this menu.
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Workload · Cloudflare Worker",
      "Workload · Static site",
    ]);
    await userEvent.click(menuItem("Workload · Static site"));
    expect(run).toHaveBeenCalledWith("card.set_capability", {
      cardId: "secrets",
      capability: "workload",
      config: { driver: "site" },
    });
  });

  it("removes an open preview policy at once, and asks first for a closed one or what Undo cannot restore", async () => {
    const riffle = renderCard("riffle");
    await userEvent.click(
      within(riffle.section).getByRole("button", { name: "Remove the Vault preview policy capability" }),
    );
    expect(riffle.run).toHaveBeenCalledWith("card.remove_capability", {
      cardId: "riffle",
      capability: "values_meta",
    });
    await userEvent.click(
      within(riffle.section).getByRole("button", { name: "Remove the Workload capability" }),
    );
    const workload = await screen.findByRole("dialog", { name: "Remove Workload?" });
    expect(within(workload).getByText("Undo cannot restore this capability.")).toBeTruthy();
    await userEvent.click(within(workload).getByRole("button", { name: "Remove" }));
    expect(riffle.run).toHaveBeenLastCalledWith("card.remove_capability", {
      cardId: "riffle",
      capability: "workload",
    });
    // Actions come from their own op, so they have no Remove here.
    expect(
      within(riffle.section).queryByRole("button", { name: "Remove the Actions capability" }),
    ).toBeNull();
    cleanup();

    // shared-smtp keeps its keys out of previews: removing the policy would let them in again.
    const smtp = renderCard("shared-smtp");
    await userEvent.click(
      within(smtp.section).getByRole("button", { name: "Remove the Vault preview policy capability" }),
    );
    const policy = await screen.findByRole("dialog", { name: "Remove Vault preview policy?" });
    expect(policy.textContent).toContain("previews read the keys of this card again");
    expect(smtp.run).not.toHaveBeenCalled();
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

  it("moves a site between place-edge and the machines after a confirm", async () => {
    const { run, section } = renderCard("handbook");
    await userEvent.click(within(section).getByRole("button", { name: "Change place" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "studio",
      "pi",
      "Cloudflare edge",
    ]);
    await userEvent.click(menuItem("Cloudflare edge"));
    const dialog = await screen.findByRole("dialog", { name: "Run handbook on Cloudflare edge?" });
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Change place" }));
    expect(run).toHaveBeenCalledWith("card.set_place", { cardId: "handbook", placeId: "place-edge" });
  });

  it("keeps an Active Site where it runs", () => {
    const { section } = renderCard("trek-site");
    expect(within(section).queryByRole("button", { name: "Change place" })).toBeNull();
  });

  it("warns before removing Vault preview policy when a single key blocks previews", async () => {
    const base = graph.cards.get("secrets" as CardId)!;
    const perKey = {
      ...base,
      capabilities: {
        values_meta: {
          version: 1,
          config: { allowInPreviews: true, keys: { API_KEY: { allowInPreviews: false } } },
          grantedBy: null,
        },
      },
    };
    const nextGraph = { ...graph, cards: new Map([...graph.cards, [perKey.id, perKey]]) };
    const run = vi.fn().mockResolvedValue({ ok: true });
    const store = { run } as unknown as RoomsStore;
    render(<CardCapabilities card={perKey} graph={nextGraph} viewer={DEMO_VIEWER} now={NOW} store={store} />);
    const section = screen.getByRole("region", { name: "Capabilities" });
    expect(within(section).getByText("1 key blocked in previews")).toBeTruthy();
    await userEvent.click(
      within(section).getByRole("button", { name: "Remove the Vault preview policy capability" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Remove Vault preview policy?" });
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(run).toHaveBeenCalledWith("card.remove_capability", {
      cardId: perKey.id,
      capability: "values_meta",
    });
  });
});

describe("LAN doors", () => {
  it("opens the lanPort of a card on a lan machine that everyone views, and closes it in Lockdown", () => {
    expect([...lanDoors(graph, NOW, "off")]).toEqual([["wiki", 8080]]);
    expect([...lanDoors(graph, NOW, "pause")]).toEqual([["wiki", 8080]]);
    expect(lanDoors(graph, NOW, "lockdown").size).toBe(0);
  });
});
