import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CardMark } from "./CardMark.tsx";
import { writeUiPrefs } from "../lib/prefs.ts";
import { App } from "../app/App.tsx";
import { buildGraph, type Card, type RoomId } from "@kitshn/core/client";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { FolderFace, RESIZE_TIP, folderSlots } from "./RoomCard.tsx";
import { createSiteMetaStore } from "./site-meta.ts";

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
    expect(tipOf(trek.querySelector(".dot"))).toBe("Camera: storage low");
    // Nothing watches a store, so it has no LED.
    expect(tile(/^config,/).querySelector(".dot")).toBeNull();
    expect(tipOf(trek.querySelector(".tile-icon"))).toBe("Static site");
    expect(tipOf(within(tile(/^wiki/)).getByRole("img", { name: /wiki is online/ }))).toBe("Online");
    // No separate PUBLIC sticker on card tiles; instead the direct-Wire pill turns green when it makes the card public.
    expect(within(trek).queryByText("PUBLIC")).toBeNull();
    expect(trek.getAttribute("aria-label")).toContain("public");
    const trekPill = within(trek).getByLabelText("1 direct Wire, makes this card public");
    expect(trekPill.classList.contains("public")).toBe(true);
    expect(tipOf(trekPill)).toBe(PUBLIC_WIRE_TIP);
    expect(tipOf(trek.querySelector(".knob"))).toBe(RESIZE_TIP);
    expect(tipOf(within(tile(/^pi,/)).getByRole("img", { name: "Offline" }))).toBe("Offline");
    const mcPill = within(tile(/^minecraft/)).getByLabelText("1 direct Wire");
    expect(mcPill.classList.contains("public")).toBe(false);
    expect(tipOf(mcPill)).toBe("1 direct Wire on this card");

    await userEvent.hover(trekPill);
    expect((await screen.findByRole("tooltip")).textContent).toBe(PUBLIC_WIRE_TIP);
    expect(document.querySelectorAll(".map [title], .map select")).toHaveLength(0);
  });
});

describe("a card without a file", () => {
  it("says so on its tile, and loads no address", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const app = tile(/^field-app/);
    expect(app.getAttribute("aria-label")).toContain("No file yet");
    expect(within(app).getByText("NO FILE")).toBeTruthy();
    expect(app.querySelector(".dot")?.classList).toContain("unknown");
    expect(app.textContent).not.toContain("field-app.example.com");
    expect(within(tile(/^trek-site/)).queryByText("NO FILE")).toBeNull();
  });
});

describe("card tile drift", () => {
  it("marks a stranded app on the map and in its configured machine’s details", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const placements = { wiki: { lastDeploy: "pi", deployed: true, busy: false } };
    render(<App demo source={{ ...source, load: async () => ({ ...(await source.load()), placements }) }} />);
    await screen.findByRole("region", { name: "Room Home lab" });
    const warning = "Place differs from last deployment";
    const app = tile(/^wiki/);
    expect(app.getAttribute("aria-label")).not.toContain("online");
    expect(within(app).getByRole("img", { name: warning }).classList.contains("unknown")).toBe(true);
    fireEvent.keyDown(tile(/^attic/), { key: "Enter" });
    const cards = await screen.findByRole("region", { name: "Cards configured on attic" });
    expect(cards.textContent).toContain("wiki · " + warning);
  });
  it("marks an app whose store values changed after its deploy with one sign, and none that is up to date", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Home lab" });
    expect(tile(/^riffle/).querySelectorAll(".tile-problem")).toHaveLength(1);
    expect(within(tile(/^riffle/)).queryByText("Out of date")).toBeNull();
    expect(tile(/^handbook/).querySelector(".tile-problem")).toBeNull();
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
  it("keeps the glyph until the current image decodes, even when an older decode finishes late", async () => {
    const card = demoGraph(0).cards.find((c) => c.id === "config")!;
    const mark = (icon: string) => <CardMark card={{ ...card, icon }} />;
    const view = render(mark("image:first"));
    const image = () => view.container.querySelector("img")!;
    const fallback = () => view.container.querySelector(".icon");
    const first = Promise.withResolvers<void>();
    expect(fallback()).toBeTruthy();
    expect(image().hidden).toBe(true);
    image().decode = () => first.promise;
    fireEvent.load(image());
    expect(fallback()).toBeTruthy();

    view.rerender(mark("image:second"));
    await act(async () => first.resolve());
    expect(fallback()).toBeTruthy();
    expect(image().hidden).toBe(true);
    image().decode = async () => {};
    await act(async () => {
      fireEvent.load(image());
    });
    expect(fallback()).toBeNull();
    expect(image().hidden).toBe(false);

    view.rerender(mark("image:third"));
    image().decode = async () => {
      throw new Error("invalid image");
    };
    await act(async () => {
      fireEvent.load(image());
    });
    expect(image()).toBeNull();
    expect(fallback()).toBeTruthy();
  });

  it("respects explicit choices with automatic favicons off and never calls fallback artwork a website icon", () => {
    const card = demoGraph(0).cards.find((c) => c.id === "config")!;
    writeUiPrefs({ favicons: false });
    const meta = {
      cardId: card.id,
      url: "https://example.com",
      title: null,
      description: null,
      ogImage: null,
      frameable: false,
      frameReason: null,
      checkedAt: 2,
      faviconUrl: "/api/cards/config/favicon",
    };
    const mark = (icon: string | null, source: "site" | "fallback" = "site") => (
      <CardMark card={{ ...card, icon }} meta={{ ...meta, faviconSource: source }} />
    );
    const view = render(mark(null));
    const src = () => view.container.querySelector("img")?.getAttribute("src");
    expect(src()).toBeUndefined();
    view.rerender(mark("favicon"));
    expect(src()).toBe("/api/cards/config/favicon?v=2");
    view.rerender(mark("favicon", "fallback"));
    expect(src()).toBeUndefined();
    view.rerender(<CardMark card={{ ...card, icon: "image:first" }} />);
    expect(src()).toBe("/api/cards/config/icon?v=image%3Afirst");
    fireEvent.error(view.container.querySelector("img")!);
    expect(view.container.querySelector(".icon")).toBeTruthy();
    expect(src()).toBeUndefined();
    // A short outage broke it: it loads again once the network is back.
    fireEvent(window, new Event("online"));
    expect(src()).toBe("/api/cards/config/icon?v=image%3Afirst");
    view.rerender(<CardMark card={{ ...card, icon: "image:second" }} />);
    expect(src()).toBe("/api/cards/config/icon?v=image%3Asecond");
    view.rerender(mark("emoji:🌱"));
    expect(view.container.textContent).toBe("🌱");
    view.rerender(mark("symbol:cloud:blue"));
    expect(view.container.querySelector('.card-symbol[data-color="blue"] .icon')).toBeTruthy();
  });
  const panel = () => screen.getByRole("dialog", { name: "trek-site" });
  const openTrek = async () => {
    fireEvent.keyDown(tile(/^trek-site/), { key: "Enter" });
    return within(await screen.findByRole("region", { name: "Display" }));
  };

  function confirmedTrek() {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const load = source.load;
    return {
      ...source,
      load: async () => {
        const current = await load();
        return {
          ...current,
          siteReleases: {
            ...current.siteReleases,
            "trek-site": { ...current.siteReleases["trek-site"]!, state: "confirmed" as const },
          },
        };
      },
    };
  }
  it("shows the favicon in the icon chip, falls back to the type icon, and keeps the type tooltip", async () => {
    render(<App demo source={confirmedTrek()} />);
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
    render(<App demo source={confirmedTrek()} />);
    await screen.findByRole("region", { name: "Room Sites" });
    await vi.waitFor(() => expect(tile(/^trek-site/).querySelector("img.favicon")).not.toBeNull());
    const display = await openTrek();
    await userEvent.click(tile(/^Change icon$/));
    await userEvent.click(tile(/^Built-in symbol/));
    await userEvent.click(tile(/^Save icon$/));
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "Card icon" })).toBeNull());
    expect(tile(/^trek-site/).querySelector("img.favicon")).toBeNull();

    expect(tile(/^trek-site/).querySelector(".site-page")).toBeNull();
    await userEvent.click(
      within(display.getByRole("group", { name: "Tile size" })).getByRole("button", { name: "3 by 2" }),
    );
    expect(tile(/^trek-site/).classList.contains("s3x2")).toBe(true);
    expect(tile(/^trek-site/).querySelector(".site-page")).not.toBeNull();
    await userEvent.click(
      within(display.getByRole("group", { name: "Live preview" })).getByRole("button", { name: "Off" }),
    );
    expect(tile(/^trek-site/).querySelector(".site-page")).toBeNull();
    expect(tile(/^trek-site/).querySelector(".og-thumb")).not.toBeNull();
    expect(within(panel()).getByRole("region", { name: "Site of trek-site" })).toBeTruthy();
  });
});

describe("Folder face", () => {
  const g = buildGraph(demoGraph(Date.UTC(2026, 11, 1)));
  const folder = g.rooms.get("previews" as RoomId)!;
  const cards = [...g.cards.values()].slice(0, 5);
  const emptySiteMeta = () => createSiteMetaStore(() => new Promise(() => {}));

  it("fills the density slots of its footprint, and the last slot counts the cards that do not fit", () => {
    expect([1, 2, 3].map(folderSlots)).toEqual([1, 3, 4]);
    const { container } = render(
      <FolderFace room={folder} cards={cards} w={2} h={1} siteMeta={emptySiteMeta()} />,
    );
    const slots = [...container.querySelectorAll<HTMLElement>(".folder-slot")];
    expect(slots.map((slot) => slot.dataset.folderCard ?? slot.textContent)).toEqual([
      cards[0]!.id,
      cards[1]!.id,
      "+3",
    ]);
  });

  it("shows the 2×2 preview and the count at 1×1", () => {
    const { container } = render(
      <FolderFace room={folder} cards={cards} w={1} h={1} siteMeta={emptySiteMeta()} />,
    );
    expect(container.querySelector(".folder-slots")).toBeNull();
    expect(container.querySelector(".folder-mini")).toBeTruthy();
    expect(container.querySelector(".folder-count")?.textContent).toBe("5");
  });

  it("renders site favicons in 1×1 previews, larger slots and overflow previews, and respects a built-in override", () => {
    const siteCards: Card[] = [
      g.cards.get("trek-site" as Card["id"])!,
      { ...g.cards.get("riffle" as Card["id"])!, icon: "builtin" },
      g.cards.get("docs" as Card["id"])!,
      g.cards.get("studio" as Card["id"])!,
    ];
    const fetchMeta = vi.fn(() => new Promise<never>(() => {}));
    const siteMeta = createSiteMetaStore(fetchMeta);
    siteMeta.seed([
      {
        cardId: "trek-site",
        address: "trek.example.com",
        meta: {
          cardId: "trek-site",
          url: "https://trek.example.com/",
          title: "Trek",
          description: null,
          ogImage: null,
          faviconUrl: "https://trek.example.com/favicon.ico",
          frameable: true,
          frameReason: null,
          checkedAt: 1,
        },
      },
      {
        cardId: "riffle",
        address: "riffle.example.com",
        meta: {
          cardId: "riffle",
          url: "https://riffle.example.com/",
          title: "Riffle",
          description: null,
          ogImage: null,
          faviconUrl: "https://riffle.example.com/favicon.ico",
          frameable: true,
          frameReason: null,
          checkedAt: 1,
        },
      },
      {
        cardId: "docs",
        address: "docs.example.com",
        meta: {
          cardId: "docs",
          url: "https://docs.example.com/",
          title: "Docs",
          description: null,
          ogImage: null,
          faviconUrl: "https://docs.example.com/favicon.ico",
          frameable: false,
          frameReason: null,
          checkedAt: 1,
        },
      },
    ]);

    // 1×1 mini 2×2 grid: trek-site and docs show favicons, riffle uses its type glyph (built-in override).
    const mini = render(<FolderFace room={folder} cards={siteCards} w={1} h={1} siteMeta={siteMeta} />);
    const miniFavicons = [...mini.container.querySelectorAll<HTMLImageElement>(".folder-mini img.favicon")];
    expect(miniFavicons.map((img) => img.src)).toEqual([
      "https://trek.example.com/favicon.ico",
      "https://docs.example.com/favicon.ico",
    ]);
    mini.unmount();

    // 2×1 folder (capacity 3 -> 2 direct slots + 1 overflow mini for docs & studio):
    // trek-site shows its favicon in its slot, riffle obeys built-in override, and docs shows its favicon in "+2".
    const wide = render(<FolderFace room={folder} cards={siteCards} w={2} h={1} siteMeta={siteMeta} />);
    const trekSlot = wide.container.querySelector('[data-folder-card="trek-site"]');
    const riffleSlot = wide.container.querySelector('[data-folder-card="riffle"]');
    const moreSlot = wide.container.querySelector(".folder-slot.more");
    expect(trekSlot?.querySelector<HTMLImageElement>("img.favicon")?.src).toBe(
      "https://trek.example.com/favicon.ico",
    );
    expect(riffleSlot?.querySelector("img.favicon")).toBeNull();
    expect(moreSlot?.querySelector<HTMLImageElement>(".folder-mini img.favicon")?.src).toBe(
      "https://docs.example.com/favicon.ico",
    );

    // A broken favicon inside a Folder falls back to the type glyph.
    const trekFavicon = trekSlot?.querySelector<HTMLImageElement>("img.favicon");
    expect(trekFavicon).toBeTruthy();
    fireEvent.error(trekFavicon!);
    expect(trekSlot?.querySelector("img.favicon")).toBeNull();
    expect(trekSlot?.querySelector(".tile-icon svg")).toBeTruthy();
  });
});

describe("card health badges", () => {
  it("shows one sign for all problems of an app, in the color of the worst, and names them in the tile", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const riffle = tile(/^riffle,/);
    expect(riffle.getAttribute("aria-label")).toContain("Unhealthy in web");
    const badges = [...riffle.querySelectorAll(".health-badge")];
    expect(badges.map((each) => [each.textContent, each.classList.contains("warning")])).toEqual([
      ["!", true],
    ]);
    const preview = tile(/^pr-88/);
    expect(preview.getAttribute("aria-label")).toContain("OOMKilled in web");
    expect(preview.querySelector(".tile-problem")?.classList).toContain("coral");
    // A card with no problem has no badge.
    expect(tile(/^handbook/).querySelector(".health-badge")).toBeNull();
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
    // Stopped: the LED says it, and the one sign says what to do.
    const riffle = tile(/^riffle,/);
    expect(riffle.classList.contains("down")).toBe(true);
    expect(riffle.getAttribute("aria-label")).toBe("riffle, compose, Stopped");
    expect(within(riffle).getByRole("img", { name: "Stopped" }).classList).toContain("offline");
    expect(riffle.querySelectorAll(".health-badge")).toHaveLength(1);
    // OOMKilled: a problem, never the green online LED.
    const preview = tile(/^pr-88/);
    expect(preview.classList.contains("down")).toBe(true);
    expect(within(preview).getByRole("img", { name: "Ran out of memory and stopped" }).classList).toContain(
      "offline",
    );
    expect(preview.querySelector(".dot:not(.offline)")).toBeNull();
  });

  it("marks a card with an expired, expiring or failing key in amber, as Health does, and a healthy card not at all", async () => {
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
    expect(secrets.getAttribute("aria-label")).toBe(
      "secrets, vault, 1 key expired, 1 check failing, 1 key expires soon",
    );
    expect(secrets.querySelector(".tile-problem")?.classList).toContain("warning");
    expect(tile(/^config,/).querySelector(".tile-problem")?.classList).toContain("warning");
    expect(tile(/^handbook/).querySelector(".tile-problem")).toBeNull();
    expect(tile(/^riffle,/).getAttribute("aria-label")).not.toContain("check failing");
  });
});
