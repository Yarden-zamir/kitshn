// What crosses the contract of a view: plain data, in one order, with no name of anything else in a line.
import { buildGraph, type CardId, type RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { cardLevels, NO_LEVEL } from "../rooms/card-level.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import type { PendingAction } from "../rooms/pending-actions.ts";
import type { Issue } from "../views/health.ts";
import { roomsAndCards, searchOf, withSites } from "./state.ts";

const NOW = Date.now();
const drawn = async (
  issues: readonly Pick<Issue, "kind" | "when" | "text" | "cardId">[] = [],
  actions: readonly PendingAction[] = [],
) => {
  const snapshot = await demoRoomsSource({ latencyMs: 0, live: false }).load();
  const graph = buildGraph(snapshot.graph);
  const none = new Map<never, never>();
  return roomsAndCards({
    graph,
    snapshot,
    now: NOW,
    activity: none,
    actions,
    pending: [],
    levels: cardLevels({ graph, snapshot, machines: none, issues, advise: () => null }),
  });
};

describe("searchOf", () => {
  it("finds a Room by its name, also an empty one", async () => {
    const { graph } = await demoRoomsSource({ latencyMs: 0, live: false }).load();
    const attic = { id: "attic-room" as RoomId, name: "Attic things", parentRoomId: null };
    const found = searchOf(buildGraph({ ...graph, rooms: [...graph.rooms, attic] }), " attic THINGS ");
    expect(found).toEqual({ cards: [], rooms: ["attic-room"] });
  });
});

describe("withSites", () => {
  it("follows the choice of each card, and has a new address when the icon changes", async () => {
    const { graph } = await demoRoomsSource({ latencyMs: 0, live: false }).load();
    const { cards } = await drawn();
    const id = "trek-site" as CardId;
    const shown = (icon: string | null, favicons: boolean, faviconSource: "site" | "fallback" = "site") => {
      const about = {
        cardId: id,
        url: "https://trek.example.com/",
        title: null,
        description: null,
        ogImage: null,
        faviconUrl: "/api/cards/trek-site/favicon",
        faviconSource,
        frameable: true,
        frameReason: null,
        checkedAt: 7,
      };
      const chosen = buildGraph({
        ...graph,
        cards: graph.cards.map((card) => (card.id === id ? { ...card, icon } : card)),
      });
      const pages = { [id]: { address: "trek.example.com", state: "ready" as const, about } };
      return withSites(cards, chosen, EMPTY_LAYOUT, pages, { favicons, livePreviews: true }, new Map()).find(
        (card) => card.id === id,
      )!.icon.image;
    };
    const address = "/api/cards/trek-site/favicon?v=7";
    expect([shown(null, true), shown(null, false)]).toEqual([address, null]);
    expect([shown("favicon", false), shown("favicon", true, "fallback")]).toEqual([address, null]);
    expect(shown("emoji:🌱", true)).toBeNull();
  });
});

describe("the preview of a card", () => {
  it("is the page where the Map runs it, else its picture, else nothing", async () => {
    const { graph } = await demoRoomsSource({ latencyMs: 0, live: false }).load();
    const { cards } = await drawn();
    const id = "riffle" as CardId;
    const shown = (
      about: { ogImage?: string; frameable?: boolean; description?: string },
      { w = 3 as 2 | 3, h = 2 as 1 | 2, down = false, livePreviews = true, off = false } = {},
    ) => {
      const page = {
        address: "riffle.example.com",
        state: "ready" as const,
        about: {
          cardId: id,
          url: "https://riffle.example.com/",
          title: null,
          description: null,
          ogImage: null,
          faviconUrl: null,
          frameable: true,
          frameReason: null,
          checkedAt: 7,
          ...about,
        },
      };
      const layout = {
        ...EMPTY_LAYOUT,
        slots: { "card:riffle": { col: 0, row: 0, w, h } },
        display: off ? { "card:riffle": { livePreview: "off", showDescription: "off" } as const } : {},
      };
      const settings = { favicons: true, livePreviews };
      const levels = new Map([[id, down ? { ...NO_LEVEL, down: true as const } : NO_LEVEL]]);
      return withSites(cards, buildGraph(graph), layout, { [id]: page }, settings, levels).find(
        (card) => card.id === id,
      )!.preview;
    };
    const ogImage = "https://riffle.example.com/og.png";
    expect(shown({})).toBe("live");
    expect(shown({}, { w: 2, h: 1 })).toBeNull();
    expect(shown({ ogImage }, { livePreviews: false })).toBe("image");
    expect(shown({ ogImage }, { off: true })).toBeNull();
    // Its page answers nothing, or refuses each frame.
    for (const [about, more] of [
      [{}, { down: true }],
      [{ frameable: false, description: "A reader" }, {}],
    ] as const) {
      expect(shown(about, more)).toBeNull();
      expect(shown({ ...about, ogImage }, more)).toBe("image");
    }
  });
});

describe("roomsAndCards", () => {
  it("is plain data that a message can carry", async () => {
    const state = await drawn();
    expect(structuredClone(state)).toEqual(state);
  });

  it("puts the Rooms by name with their Folders after them, and Private last", async () => {
    const { rooms } = await drawn();
    const top = rooms.filter((room) => room.parentId === null).map((room) => room.name);
    expect(top).toEqual([...top.slice(0, -1).toSorted((a, b) => a.localeCompare(b)), "Private"]);
    for (const [index, room] of rooms.entries())
      if (room.parentId !== null) {
        const before = rooms[index - 1]!;
        expect([before.id, before.parentId]).toContain(room.parentId);
      }
  });

  it("names no other card in the line of an issue that does", async () => {
    const { cards } = await drawn([
      {
        kind: "machine_offline",
        when: "now",
        text: "Offline, so photos is down. Turn it on.",
        cardId: "pi" as CardId,
      },
    ]);
    const pi = cards.find((card) => card.id === "pi")!;
    expect([pi.health, pi.line]).toEqual(["problem", "Offline"]);
    const photos = cards.find((card) => card.id === "photos")!;
    expect([photos.health, photos.line, photos.on?.name]).toEqual([
      "attention",
      "Its machine is offline",
      "pi",
    ]);
  });

  it("shows a Room that this tab makes, and that nobody can open yet", async () => {
    const { rooms } = await drawn(
      [],
      [
        {
          id: 7,
          passkey: false,
          created: [],
          steps: [{ kind: "create-room", name: "Garden", parentRoomId: null, cardIds: [] }],
        },
      ],
    );
    const made = rooms.find((room) => room.name === "Garden");
    expect(made?.id.startsWith("pending:")).toBe(true);
    expect(made?.pending).toMatchObject({ kind: "new", waits: "kitshn" });
  });
});
