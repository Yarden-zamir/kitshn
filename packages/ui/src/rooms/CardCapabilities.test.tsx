import { HIDDEN_PLACE_ID, PLACE_EDGE_ID, buildGraph, type CardId, type Graph } from "@kitshn/core/client";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEMO_VIEWER } from "../ask/demo.ts";
import { CardCapabilities } from "./CardCapabilities.tsx";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { lanDoors } from "./model.ts";
import type { RoomsStore } from "./store.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph: Graph = buildGraph(demoGraph(NOW));
const setup = {
  source: demoRoomsSource({ latencyMs: 0, live: false }),
  admin: true,
  open: vi.fn(),
  reload: vi.fn(async () => {}),
};

function renderCard(cardId: string, snapshot = {}, card = graph.cards.get(cardId as CardId)!, map = graph) {
  const run = vi.fn(async () => ({ ok: true, data: {} }));
  const store = { snapshot, run, runBatch: vi.fn(), setNotice: vi.fn() } as unknown as RoomsStore;
  render(
    <CardCapabilities card={card} graph={map} viewer={DEMO_VIEWER} now={NOW} store={store} setup={setup} />,
  );
  return { run, section: screen.getByRole("region", { name: "Capabilities" }) };
}

/** The map of somebody who does not get the card of a place. */
const without = (id: string): Graph => {
  const cards = new Map(graph.cards);
  cards.delete(id as CardId);
  return { ...graph, cards };
};

const menuItem = (name: string) => screen.getByRole("menuitem", { name: new RegExp(`^${name}`) });

/** The machine attic whose card and daemon say this about its build cache. */
const buildCache = (set: unknown, live?: object) => {
  const attic = graph.cards.get("attic" as CardId)!;
  const place = attic.capabilities["place"]!;
  const config = { ...place.config, ...(set === null ? {} : { buildCache: set }) };
  const card = { ...attic, capabilities: { ...attic.capabilities, place: { ...place, config } } };
  const { run } = renderCard("attic", live && { liveMachines: { attic: live } }, card as typeof attic);
  const group = screen.getByRole("group", { name: /^Build cache of/ });
  const row = within(group.parentElement!);
  return { run, row, text: () => group.parentElement!.textContent };
};

describe("the build cache of a machine", () => {
  const last = { at: NOW - 2 * 24 * 60 * 60_000, freed: 14_250_000_000 };
  it("shows the default with the last clean-up, and saves another size only on Save", async () => {
    const { run, row, text } = buildCache(null, { buildCache: { docker: "own", last } });
    expect(row.getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain("Now · At most 10 GB");
    expect(text()).toContain("also cache that you make by hand with the account of kitshn");
    expect(text()).toContain("Last clean-up 2d ago: 14.3 GB removed.");
    await userEvent.click(row.getByRole("button", { name: "Keep at most" }));
    const size = row.getByRole("spinbutton", { name: "GB" });
    expect((size as HTMLInputElement).value).toBe("10");
    await userEvent.clear(size);
    expect((row.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(size, "25");
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(row.getByRole("button", { name: "Save" }));
    expect(run).toHaveBeenCalledWith("place.set_build_cache", { placeId: "attic", buildCache: 25 });
  });

  it("starts as off on a Docker that others may use, says why, and its owner turns it on", async () => {
    const { run, row, text } = buildCache(null, { buildCache: { docker: "shared" } });
    expect(row.getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain("Now · Off");
    expect(text()).toContain("others may use this Docker too");
    await userEvent.click(row.getByRole("button", { name: "Keep at most" }));
    expect(run).not.toHaveBeenCalled();
    expect(text()).toContain("Not saved yet.");
    expect(text()).toContain("also cache of others who use this Docker");
    await userEvent.click(row.getByRole("button", { name: "Save" }));
    expect(run).toHaveBeenCalledWith("place.set_build_cache", { placeId: "attic", buildCache: 10 });
  });

  it.each([
    ["Off", "off"],
    ["Default", "default"],
  ])("goes to %s with one press", async (name, buildCacheValue) => {
    const { run, row } = buildCache(20, { buildCache: { docker: "own" } });
    expect(row.queryByRole("button", { name: "Save" })).toBeNull();
    await userEvent.click(row.getByRole("button", { name }));
    expect(run).toHaveBeenCalledWith("place.set_build_cache", {
      placeId: "attic",
      buildCache: buildCacheValue,
    });
  });

  it.each<[string, unknown, object | undefined, string]>([
    ["the clean-up of others", 20, { docker: "shared" }, "also cache of others who use this Docker."],
    ["an old Docker", 20, { docker: "own", old: true }, "This Docker is too old: a limit needs Buildx 0.18"],
    ["no Docker", null, { docker: "none" }, "No Docker answers"],
    ["no clean-up yet", 20, { docker: "own" }, "No clean-up yet"],
    ["a failure", 20, { docker: "own", last: { ...last, freed: null } }, "The clean-up 2d ago did not work"],
    ["an older kitshn", null, undefined, "10 GB where Docker runs without root in the account of kitshn"],
  ])("says %s", (_what, set, said, words) => {
    expect(buildCache(set, said === undefined ? {} : { buildCache: said }).text()).toContain(words);
  });

  it("names no value for a machine that is away and has no setting", () => {
    const { row, text } = buildCache(null);
    expect(row.getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe("true");
    expect(text()).not.toContain("Now ·");
    expect(text()).toContain("while the machine is connected");
  });
});

describe("card capabilities", () => {
  it("keeps dedicated setup available on a card with a workload", async () => {
    const { section } = renderCard("riffle");
    expect(
      within(section)
        .getAllByRole("listitem")
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Actions capability", "Vault preview policy capability", "Workload capability"]);
    await userEvent.click(within(section).getByRole("button", { name: "+ Add capability" }));
    expect(screen.getByRole("button", { name: /^Compose app/ }).hasAttribute("disabled")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /^Secret / }));
    expect(setup.open).toHaveBeenCalledWith("secret");
  });

  it.each(["riffle", "attic", "place-edge"])("keeps the existing route on %s", async (id) => {
    renderCard(id);
    await userEvent.click(screen.getByText("+ Add capability"));
    expect(
      screen.getByRole("button", { name: /^API proxy Use a separate card/ }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("opens for somebody who does not see the top Room", async () => {
    const rooms = new Map(graph.rooms);
    rooms.delete("kitshn" as Parameters<typeof rooms.delete>[0]);
    renderCard("riffle", {}, undefined, { ...graph, rooms });
    await userEvent.click(screen.getByText("+ Add capability"));
    expect(screen.getByRole("button", { name: /^GitHub repository/ }).hasAttribute("disabled")).toBe(true);
  });

  it("explains machine requirements and confirms a site on a card with no place", async () => {
    const { run, section } = renderCard("secrets");
    await userEvent.click(within(section).getByRole("button", { name: "+ Add capability" }));
    expect(
      screen.getByRole("button", { name: /^Compose app Requires a machine/ }).hasAttribute("disabled"),
    ).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /^Website/ }));
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Add Website" }));
    expect(run).toHaveBeenCalledWith("card.set_capability", {
      cardId: "secrets",
      capability: "workload",
      config: { driver: "site" },
    });
  });

  it("links the repository only after confirmation and refreshes the graph", async () => {
    const link = vi.spyOn(setup.source, "linkRepo").mockResolvedValueOnce(undefined);
    renderCard("riffle");
    await userEvent.click(screen.getByText("+ Add capability"));
    await userEvent.click(screen.getByRole("button", { name: /^GitHub repository/ }));
    await userEvent.type(screen.getByPlaceholderText("owner/repository"), "example/reader");
    expect(link).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Link repository" }));
    expect(link).toHaveBeenCalledWith("riffle", "example/reader");
    expect(setup.reload).toHaveBeenCalled();
    link.mockRestore();
  });

  it("shows the branches and tags that deploy, also when nobody set them, and changes them", async () => {
    const link = vi.spyOn(setup.source, "linkRepo").mockResolvedValueOnce(undefined);
    const card = graph.cards.get("riffle-gh" as CardId)!;
    const old = {
      ...card,
      capabilities: { repo: { version: 1, config: { repo: "a/b", repoId: "9" }, grantedBy: null } },
    };
    const { section } = renderCard("riffle-gh", {}, old);
    expect(within(section).getByText("main")).toBeTruthy();
    await userEvent.click(within(section).getByRole("button", { name: /^Change branches and tags/ }));
    const box = screen.getByRole("textbox", { name: "One name on each line" });
    expect((box as HTMLTextAreaElement).value).toBe("main");
    await userEvent.type(box, "{Enter}not a name");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toContain("holds a space");
    expect(link).not.toHaveBeenCalled();
    await userEvent.clear(box);
    await userEvent.type(box, "main{Enter}tag v*");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(link).toHaveBeenCalledWith(
      "riffle-gh",
      "a/b",
      { trustedRefs: ["refs/heads/main", "refs/tags/v*"] },
      "9",
    );
    link.mockRestore();
    cleanup();
    // Whoever cannot change it still sees it.
    const rooms = new Map(graph.rooms);
    rooms.delete("kitshn" as Parameters<typeof rooms.delete>[0]);
    const other = renderCard("riffle-gh", {}, old, { ...graph, rooms });
    expect(within(other.section).getByText("main")).toBeTruthy();
    expect(within(other.section).queryByRole("button", { name: /^Change branches/ })).toBeNull();
  });

  it("shows who may start previews and builds, also when nobody set it, and changes that alone", async () => {
    const link = vi.spyOn(setup.source, "linkRepo").mockResolvedValue(undefined);
    const card = graph.cards.get("riffle-gh" as CardId)!;
    const linked = (config: object) => ({
      ...card,
      capabilities: {
        repo: { version: 1, config: { repo: "a/b", repoId: "9", ...config }, grantedBy: null },
      },
    });
    const { section } = renderCard("riffle-gh", {}, linked({}));
    expect(section.textContent).toContain("Who may start previews and buildsEverybody who can push");
    const change = { name: "Change who may start previews and builds" };
    await userEvent.click(within(section).getByRole("button", change));
    expect(screen.queryByText(/such as Dependabot/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Only the owner" }));
    expect(screen.getByText(/such as Dependabot/).textContent).toContain("GitHub runs itself do not change");
    const also = screen.getByRole("textbox", { name: "And these people" });
    await userEvent.type(also, "@bob{Enter}dependabot[[bot]");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toContain("dependabot[bot] is a bot");
    expect(link).not.toHaveBeenCalled();
    await userEvent.clear(also);
    await userEvent.type(also, "@bob, ann{Enter}Bob");
    await userEvent.type(screen.getByRole("textbox", { name: "Never these people" }), "eve");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    // The branches are not in the call, so they stay.
    const settings = { previewTrust: "strict", trustedActors: ["Bob", "ann"], blockedActors: ["eve"] };
    expect(link).toHaveBeenCalledExactlyOnceWith("riffle-gh", "a/b", settings, "9");
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    cleanup();

    // Nobody named and nobody blocked are empty lists, which take the names away.
    const named = renderCard("riffle-gh", {}, linked(settings));
    link.mockRejectedValueOnce(new Error("You need control of the top Room."));
    await userEvent.click(within(named.section).getByRole("button", change));
    await userEvent.click(screen.getByRole("button", { name: "Everybody who can push" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Also these people" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Never these people" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("You need control of the top Room.");
    expect(link).toHaveBeenLastCalledWith(
      "riffle-gh",
      "a/b",
      { previewTrust: "same-repo", trustedActors: [], blockedActors: [] },
      "9",
    );
    link.mockRestore();
    cleanup();

    const rooms = new Map(graph.rooms);
    rooms.delete("kitshn" as Parameters<typeof rooms.delete>[0]);
    const other = renderCard("riffle-gh", {}, linked(settings), { ...graph, rooms });
    expect(other.section.textContent).toContain("Only the owner, Bob and ann. Never eve");
    expect(within(other.section).queryByRole("button", change)).toBeNull();
  });

  it("offers to link a card again whose link has no number, in place of a value that counts for nothing", async () => {
    const link = vi.spyOn(setup.source, "linkRepo").mockResolvedValueOnce(undefined);
    const card = graph.cards.get("riffle-gh" as CardId)!;
    const config = { repo: "a/b", trustedRefs: ["refs/heads/live"] };
    const { section } = renderCard(
      "riffle-gh",
      {},
      {
        ...card,
        capabilities: { repo: { version: 1, config, grantedBy: null } },
      },
    );
    expect(section.textContent).not.toMatch(/live|that deploy/);
    await userEvent.click(within(section).getByRole("button", { name: "Link it again" }));
    expect(link).toHaveBeenCalledWith("riffle-gh", "a/b", undefined, undefined);
    link.mockRestore();
  });

  it("says when the cards of a repository differ, and what the Worker sets besides", () => {
    const card = graph.cards.get("riffle-gh" as CardId)!;
    const config = {
      repo: "a/b",
      repoId: "9",
      previewTrust: "strict",
      trustedActors: ["bob"],
      blockedActors: ["eve"],
      differ: true,
      worker: { ref: "refs/heads/live", environment: "prod" },
    };
    const { section } = renderCard(
      "riffle-gh",
      {},
      {
        ...card,
        capabilities: { repo: { version: 1, config, grantedBy: null } },
      },
    );
    expect(section.textContent).toContain(
      "Who may start previews and buildsOnly the owner and bob. Never eve",
    );
    expect(within(section).getByRole("status").textContent).toContain("Cards of this repository differ.");
    expect(section.textContent).toContain("Set on the Worker (DEPLOY_REPOSITORIES): live, environment prod");
  });

  it("starts a scheduled action without saving anything", async () => {
    const { run } = renderCard("riffle");
    await userEvent.click(screen.getByText("+ Add capability"));
    await userEvent.click(screen.getByRole("button", { name: /^Schedule / }));
    expect(screen.getByRole("dialog", { name: "Schedule an action riffle" })).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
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
    const dialog = await screen.findByRole("dialog", {
      name: "Set Cloudflare edge as the place for handbook?",
    });
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Change place" }));
    expect(run).toHaveBeenCalledWith("card.set_place", { cardId: "handbook", placeId: "place-edge" });
  });

  it("distinguishes configuration from missing deployment evidence and blocks moving a release", () => {
    const { section } = renderCard("riffle");
    expect(section.textContent).toContain("Configured placestudio");
    expect(section.textContent).toContain("Last deploymentPlace unknown");
    expect(section.textContent).toContain("cannot transfer a deployment");
    expect(within(section).queryByText("Change place")).toBeNull();
  });

  it("distinguishes no deployment from a hidden deployment", () => {
    const { section } = renderCard("handbook");
    expect(section.textContent).toContain("Last deploymentNo deployment recorded");
  });
  it.each([
    [true, "Activation unconfirmed"],
    [false, "studio"],
  ] as const)("reports service placement when unconfirmed is %s", (unconfirmed, label) => {
    const base = graph.cards.get("riffle" as CardId)!;
    const card = {
      ...base,
      capabilities: {
        ...base.capabilities,
        workload: { ...base.capabilities.workload!, config: { driver: "service" } },
      },
    };
    const { section } = renderCard(
      "riffle",
      {
        placements: {
          riffle: {
            unconfirmed,
            deployed: !unconfirmed,
            busy: false,
            lastDeploy: unconfirmed ? null : "studio",
          },
        },
      },
      card,
    );
    expect(section.textContent).toContain("Last deployment" + label);
    expect(within(section).queryByText("Change place")).toBeNull();
  });

  it("keeps an individual LAN Site off the edge on a shared machine", async () => {
    const base = graph.cards.get("handbook" as CardId)!;
    const workload = base.capabilities.workload!;
    const { section } = renderCard(
      "handbook",
      {},
      {
        ...base,
        capabilities: {
          ...base.capabilities,
          workload: { ...workload, config: { ...workload.config, ingress: "lan" } },
        },
      },
    );
    expect(section.textContent).toContain("IngressLAN only");
    expect(within(section).queryByRole("button", { name: "Remove the Workload capability" })).toBeNull();
    await userEvent.click(within(section).getByRole("button", { name: "Change place" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["studio", "pi"]);
  });

  it("never prints a hidden machine ID", () => {
    const { section } = renderCard("riffle", {
      placements: { riffle: { deployed: true, busy: false, lastDeploy: "private-machine" } },
    });
    expect(section.textContent).toContain("Last deploymentA machine that you can't see");
    expect(section.textContent).not.toContain("private-machine");
  });

  it.each([
    [HIDDEN_PLACE_ID, "A machine that you can't see"],
    [PLACE_EDGE_ID, "The Cloudflare edge"],
    [null, "Unassigned"],
  ])("names the place %s without its card", (placeId, label) => {
    const { section } = renderCard(
      "riffle",
      {},
      { ...graph.cards.get("riffle" as CardId)!, placeId },
      without("place-edge"),
    );
    expect(section.textContent).toContain("Configured place" + label);
    expect(section.textContent).not.toContain(":hidden");
  });
  it("offers only the recorded machine for repair", async () => {
    const { section } = renderCard("riffle", {
      placements: { riffle: { deployed: true, busy: false, lastDeploy: "pi" } },
    });
    expect(section.textContent).toContain("Last deploymentpi");
    await userEvent.click(within(section).getByText("Restore place"));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["pi"]);
  });

  it("blocks changing a published Site", () => {
    const { section } = renderCard("handbook", {
      siteReleases: { handbook: { active: "rev", state: "confirmed" } },
    });
    expect(within(section).queryByText("Change place")).toBeNull();
    expect(section.textContent).toContain("cannot transfer a deployment");
  });

  it("keeps an Active Site where it runs", () => {
    const { section } = renderCard("trek-site", {
      placements: { "trek-site": { deployed: true, busy: false, lastDeploy: "pi" } },
    });
    expect(within(section).queryByText("Restore place")).toBeNull();
    expect(section.textContent).toContain("Back up and remove the Active Site data");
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
    render(
      <CardCapabilities
        card={perKey}
        graph={nextGraph}
        viewer={DEMO_VIEWER}
        now={NOW}
        store={store}
        setup={setup}
      />,
    );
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
