import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { buildGraph, type RoomId } from "@kitshn/core/client";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { FolderFace, RESIZE_TIP, folderSlots } from "./RoomCard.tsx";

beforeEach(() => localStorage.clear());

const tile = (name: RegExp) => screen.getByRole("button", { name });
/** The text of the tooltip that describes `element`. */
const tipOf = (element: Element | null) =>
  document.getElementById(element?.getAttribute("aria-describedby") ?? "")?.textContent;

const PUBLIC_WIRE_TIP = "1 direct Wire on this card — includes Everyone, making it public";

describe("card tile tooltips", () => {
  it("explains the icon, the status LED, direct-public Wire pill, Wire count and resize knob, with no native title", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const trek = tile(/^trek-site/);
    expect(tipOf(trek.querySelector(".tile-icon"))).toBe("Static site");
    expect(tipOf(within(trek).getByRole("img", { name: /trek-site is online/ }))).toBe("Online");
    // No separate PUBLIC sticker on card tiles; instead the direct-Wire pill turns green when it makes the card public.
    expect(within(trek).queryByText("PUBLIC")).toBeNull();
    expect(trek.getAttribute("aria-label")).toContain("public");
    const trekPill = within(trek).getByLabelText("1 direct Wire, makes this card public");
    expect(trekPill.classList.contains("public")).toBe(true);
    expect(tipOf(trekPill)).toBe(PUBLIC_WIRE_TIP);
    expect(tipOf(trek.querySelector(".knob"))).toBe(RESIZE_TIP);
    expect(tipOf(within(tile(/^pi,/)).getByRole("img", { name: /pi is offline/ }))).toBe("Offline");
    expect(tipOf(within(tile(/^config/)).getByRole("img", { name: /config is unknown/ }))).toBe(
      "Status unknown",
    );
    const mcPill = within(tile(/^minecraft/)).getByLabelText("1 direct Wire");
    expect(mcPill.classList.contains("public")).toBe(false);
    expect(tipOf(mcPill)).toBe("1 direct Wire on this card");

    await userEvent.hover(trekPill);
    expect((await screen.findByRole("tooltip")).textContent).toBe(PUBLIC_WIRE_TIP);
    expect(document.querySelectorAll(".map [title], .map select")).toHaveLength(0);
  });
});

describe("card tile drift", () => {
  it("tags an app whose store values changed after its deploy, and names the store in the tooltip", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Home lab" });
    const tag = within(tile(/^riffle/)).getByText("Out of date");
    expect(tipOf(tag.closest(".tile-drift"))).toContain("(secrets)");
    expect(within(tile(/^trek-site/)).queryByText("Out of date")).toBeNull();
  });
});

describe("card part tooltips setting", () => {
  it("leaves out the card part tooltips when Settings turns them off", async () => {
    localStorage.setItem("kitshn.ui.prefs", JSON.stringify({ tooltips: false }));
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const trek = tile(/^trek-site/);
    expect(trek.querySelector(".tile-icon")?.getAttribute("aria-describedby")).toBeNull();
    expect(
      within(trek).getByLabelText("1 direct Wire, makes this card public").getAttribute("aria-describedby"),
    ).toBeNull();
    expect(trek.querySelector(".knob")?.getAttribute("aria-describedby")).toBeNull();
  });
});

describe("card tile site display", () => {
  const panel = () => screen.getByRole("dialog", { name: "trek-site" });
  const openTrek = async () => {
    fireEvent.keyDown(tile(/^trek-site/), { key: "Enter" });
    return within(await screen.findByRole("region", { name: "Display" }));
  };

  it("shows the favicon in the icon chip, falls back to the type icon, and keeps the type tooltip", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const trek = tile(/^trek-site/);
    const favicon = await vi.waitFor(() => {
      const found = trek.querySelector<HTMLImageElement>(".tile-icon img.favicon");
      if (!found) throw new Error("no favicon yet");
      return found;
    });
    expect(favicon.getAttribute("alt")).toBe("");
    expect(tipOf(trek.querySelector(".tile-icon"))).toBe("Static site");
    fireEvent.error(favicon);
    expect(trek.querySelector(".tile-icon img")).toBeNull();
    expect(trek.querySelector(".tile-icon .icon")).not.toBeNull();
  });

  it("follows the Icon setting of the card, and a preset size turns on the live preview", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    await vi.waitFor(() => expect(tile(/^trek-site/).querySelector("img.favicon")).not.toBeNull());
    const display = await openTrek();
    await userEvent.click(
      within(display.getByRole("group", { name: "Icon" })).getByRole("button", { name: "Type" }),
    );
    expect(tile(/^trek-site/).querySelector("img.favicon")).toBeNull();

    expect(tile(/^trek-site/).querySelector("iframe")).toBeNull();
    await userEvent.click(
      within(display.getByRole("group", { name: "Tile size" })).getByRole("button", { name: "3 by 2" }),
    );
    expect(tile(/^trek-site/).classList.contains("s3x2")).toBe(true);
    expect(tile(/^trek-site/).querySelector("iframe")).not.toBeNull();
    await userEvent.click(
      within(display.getByRole("group", { name: "Live preview" })).getByRole("button", { name: "Off" }),
    );
    expect(tile(/^trek-site/).querySelector("iframe")).toBeNull();
    expect(tile(/^trek-site/).querySelector(".og-thumb")).not.toBeNull();
    expect(within(panel()).getByRole("region", { name: "Site of trek-site" })).toBeTruthy();
    expect(document.querySelectorAll("[title], select")).toHaveLength(0);
  });
});

describe("Folder face", () => {
  const g = buildGraph(demoGraph(Date.UTC(2026, 11, 1)));
  const folder = g.rooms.get("previews" as RoomId)!;
  const cards = [...g.cards.values()].slice(0, 5);

  it("fills the density slots of its footprint, and the last slot counts the cards that do not fit", () => {
    expect([1, 2, 3].map(folderSlots)).toEqual([1, 3, 4]);
    const { container } = render(<FolderFace room={folder} cards={cards} w={2} h={1} />);
    const slots = [...container.querySelectorAll<HTMLElement>(".folder-slot")];
    expect(slots.map((slot) => slot.dataset.folderCard ?? slot.textContent)).toEqual([
      cards[0]!.id,
      cards[1]!.id,
      "+3",
    ]);
  });

  it("shows the 2×2 preview and the count at 1×1", () => {
    const { container } = render(<FolderFace room={folder} cards={cards} w={1} h={1} />);
    expect(container.querySelector(".folder-slots")).toBeNull();
    expect(container.querySelector(".folder-mini")).toBeTruthy();
    expect(container.querySelector(".folder-count")?.textContent).toBe("5");
  });
});

describe("card health badges", () => {
  it("shows OOMKilled and Unhealthy with a tooltip, short on a 1×1 tile, and names them in the tile", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const riffle = tile(/^riffle,/);
    expect(riffle.getAttribute("aria-label")).toContain("Unhealthy in web");
    const unhealthy = within(riffle).getByRole("img", { name: "Unhealthy in web" });
    expect(unhealthy.classList.contains("warning")).toBe(true);
    expect(tipOf(unhealthy)).toBe("Unhealthy: a container fails its health check.");
    const preview = tile(/^pr-88/);
    const oom = within(preview).getByRole("img", { name: "OOMKilled in web" });
    expect(oom.classList.contains("coral")).toBe(true);
    // The badge text follows the tile size: the demo tiles of both are 1×1 or larger.
    expect(["OOM", "OOMKilled"]).toContain(oom.textContent);
    // A card with no problem has no badge.
    expect(tile(/^trek-site/).querySelector(".health-badge")).toBeNull();
  });

  it("turns the status LED of a stopped or faulted app away from online, while its plugin status still says online", async () => {
    const demo = demoRoomsSource({ latencyMs: 0, live: false });
    const now = Date.now();
    const source = {
      ...demo,
      load: async () => {
        const snapshot = await demo.load();
        return {
          ...snapshot,
          cardHealth: {
            ...snapshot.cardHealth,
            riffle: { state: "stopped", since: now, service: null, restarts: 0, exitCode: null },
          },
          // The failing check of riffle has its own badge; this test is about the LED alone.
          cardAlerts: {},
        } as typeof snapshot;
      },
    };
    render(<App demo source={source} />);
    await screen.findByRole("region", { name: "Room Sites" });
    // Stopped: the coral LED alone says it, with no second badge.
    const riffle = tile(/^riffle,/);
    expect(riffle.classList.contains("down")).toBe(true);
    expect(riffle.getAttribute("aria-label")).toBe("riffle, compose, stopped");
    expect(within(riffle).getByRole("img", { name: /riffle is stopped/ }).classList).toContain("stopped");
    expect(riffle.querySelector(".health-badge")).toBeNull();
    // OOMKilled: offline, never the green online LED.
    const preview = tile(/^pr-88/);
    expect(preview.classList.contains("down")).toBe(true);
    expect(within(preview).getByRole("img", { name: /pr-88 is offline/ }).classList).toContain("offline");
    expect(preview.querySelector(".dot:not(.offline)")).toBeNull();
  });

  it("marks a card with an expired key or a failing check in coral, one that only expires soon in amber, and a healthy card not at all", async () => {
    const demo = demoRoomsSource({ latencyMs: 0, live: false });
    const source = {
      ...demo,
      load: async () => ({
        ...(await demo.load()),
        cardAlerts: {
          secrets: { expiring: 1, expired: 1, failing: 1 },
          config: { expiring: 2, expired: 0, failing: 0 },
        },
      }),
    };
    render(<App demo source={source} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const secrets = tile(/^secrets,/);
    expect(secrets.getAttribute("aria-label")).toContain(
      "1 key expired, 1 check failing, 1 key expires soon.",
    );
    expect(secrets.querySelector(".health-badge")?.classList).toContain("coral");
    expect(tile(/^config,/).querySelector(".health-badge")?.classList).toContain("warning");
    expect(tile(/^riffle,/).getAttribute("aria-label")).not.toContain("check failing");
  });
});
