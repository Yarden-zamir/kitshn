import {
  buildGraph,
  cardTarget,
  roomTarget,
  type CardId,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { applyCall, k105Refusal, newWireCall } from "./apply.ts";
import { demoGraph } from "./demo.ts";
import { parseDrop, resolveCardDrop, tierDrop } from "./drop.ts";
import { largeDemoGraph } from "./demo-large.ts";
import { EMPTY_LAYOUT, fitZoom } from "./grid.ts";
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  arrangeRooms,
  directPublicTargetKeys,
  flowWidth,
  isLit,
  layoutRooms,
  layoutRoomsFrom,
  litCardIds,
  mapRooms,
  memberReach,
  memberRoomCounts,
  packRoom,
  reachedRooms,
  rollup,
  roomColors,
  sumWires,
  type RoomBox,
} from "./model.ts";
import type { RoomsSnapshot } from "./source.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const snapshot = (): RoomsSnapshot => ({
  graph: demoGraph(NOW),
  viewer: "you" as MemberId,
  pauseMode: "off",
  admin: true,
  layout: EMPTY_LAYOUT,
  recipeNeeds: {},
  cardHealth: {},
  cardAlerts: {},
  siteReleases: {},
});
const graph = () => buildGraph(snapshot().graph);
const card = (id: string) => id as CardId;
const room = (id: string) => id as RoomId;

describe("rooms view model", () => {
  it("blooms a card once a Wire reaches it, of everyone too", () => {
    const g = graph();
    expect(isLit(g, card("notes-page"), NOW)).toBe(false);
    expect(isLit(g, card("trip-video"), NOW)).toBe(true);
    expect(isLit(g, card("trek-site"), NOW)).toBe(true);
    expect(isLit(g, card("trip-video"), NOW + 25 * 3_600_000)).toBe(false);
    expect(litCardIds(g, NOW)).toEqual(new Set([...g.cards.keys()].filter((id) => isLit(g, id, NOW))));
    expect(litCardIds(g, NOW + 25 * 3_600_000)).toEqual(
      new Set([...g.cards.keys()].filter((id) => isLit(g, id, NOW + 25 * 3_600_000))),
    );
  });

  it("marks only targets whose direct Wire makes them public when their enclosing Room is not", () => {
    expect(directPublicTargetKeys(buildGraph(snapshot().graph), NOW)).toEqual(
      new Set(["card:trek-site", "card:wiki"]),
    );
    // The rest of the test leaves out the LAN wiki, so only trek-site stays wired directly to everyone in Sites.
    const demo = snapshot();
    const base = {
      ...demo,
      graph: { ...demo.graph, wires: demo.graph.wires.filter((wire) => wire.id !== "w-wiki-everyone") },
    };

    // Once Sites itself is wired to everyone, trek-site's direct Wire no longer makes it public on its own.
    const publicSites = applyCall(
      base,
      newWireCall(roomTarget(room("sites")), EVERYONE_MEMBER_ID, "view"),
      "w-s",
    );
    expect(directPublicTargetKeys(buildGraph(publicSites.graph), NOW)).toEqual(new Set());

    // A Folder wired directly to everyone inside a non-public parent Room marks the Folder, not its cards.
    const publicPreviews = applyCall(
      base,
      newWireCall(roomTarget(room("previews")), EVERYONE_MEMBER_ID, "view"),
      "w-p",
    );
    expect(directPublicTargetKeys(buildGraph(publicPreviews.graph), NOW)).toEqual(
      new Set(["card:trek-site", "room:previews"]),
    );

    // A card in Private with a direct everyone Wire, or reached via a Member set containing everyone, is marked.
    const privateAndSet = buildGraph({
      ...base.graph,
      members: [
        ...base.graph.members,
        { kind: "set", id: "guests" as MemberId, name: "Guests", memberIds: [EVERYONE_MEMBER_ID] },
      ],
      wires: [
        ...base.graph.wires,
        {
          id: "w-private-everyone" as WireId,
          targetKind: "card",
          targetId: card("notes-page"),
          who: EVERYONE_MEMBER_ID,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
        {
          id: "w-set-everyone" as WireId,
          targetKind: "card",
          targetId: card("minecraft"),
          who: "guests" as MemberId,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    expect(directPublicTargetKeys(privateAndSet, NOW)).toEqual(
      new Set(["card:trek-site", "card:notes-page", "card:minecraft"]),
    );

    // Expired, passkey-gated, asks-gated or scoped-ops everyone Wires do not make a card public.
    const nonPublicDirect = buildGraph({
      ...base.graph,
      wires: [
        ...base.graph.wires.filter((wire) => wire.id !== "w-trek-everyone"),
        {
          id: "w-expired" as WireId,
          targetKind: "card",
          targetId: card("docs"),
          who: EVERYONE_MEMBER_ID,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: NOW - 1,
        },
        {
          id: "w-asks" as WireId,
          targetKind: "card",
          targetId: card("minecraft"),
          who: EVERYONE_MEMBER_ID,
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: "you" as MemberId,
          endsAt: null,
        },
        {
          id: "w-passkey" as WireId,
          targetKind: "card",
          targetId: card("notes-page"),
          who: EVERYONE_MEMBER_ID,
          level: "view",
          ops: null,
          needsPasskey: true,
          asks: null,
          endsAt: null,
        },
        {
          id: "w-scoped" as WireId,
          targetKind: "card",
          targetId: card("trip-video"),
          who: EVERYONE_MEMBER_ID,
          level: "view",
          ops: ["card.read"],
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    expect(directPublicTargetKeys(nonPublicDirect, NOW)).toEqual(new Set());
  });

  it("computes every member's reached-room count in one pass, matching memberReach", () => {
    const g = graph();
    const counts = memberRoomCounts(g, NOW);
    for (const memberId of g.members.keys()) {
      expect(counts.get(memberId) ?? 0).toBe(reachedRooms(g, memberReach(g, memberId, NOW)));
    }
    // Every Member also reaches the public site that everyone views.
    expect(memberReach(g, "sam" as MemberId, NOW).cards.get(card("trek-site"))).toBe("view");
    expect(memberReach(g, EVERYONE_MEMBER_ID, NOW).cards.has(card("docs"))).toBe(false);
  });

  it("finds where a Member reaches through its sets, with the best level", () => {
    const reach = memberReach(graph(), "dana" as MemberId, NOW);
    expect(reach.cards.get(card("jellyfin"))).toBe("control");
    expect(reach.cards.get(card("riffle"))).toBe("use");
    expect(reach.cards.get(card("docs"))).toBe("view");
    expect(reach.cards.has(card("studio"))).toBe(false);
    expect(reach.rooms.has(room("media"))).toBe(true);
  });

  it("rolls up the direct Wires on cards and Folders inside a room", () => {
    // The Wire of the machine studio on photos (the demo's peer link, in the Folder media) counts too, and so does its
    // Wire on the endpoint Anthropic API.
    expect(rollup(graph(), room("home-lab"))).toEqual({ wires: 3, targets: 3 });
    expect(rollup(graph(), room("machines"))).toEqual({ wires: 0, targets: 0 });
  });

  it("sums the active Wires of two rooms once each", () => {
    const wires = sumWires(graph(), room("sites"), room("home-lab"), NOW);
    expect(wires.map((wire) => `${wire.who}:${wire.level}`).sort()).toEqual([
      "claude-laptop:use",
      "dana:view",
      "family:use",
      "pi-agent:use",
      "you:control",
    ]);
  });

  it("keeps the top Room off the map and out of the reach counts, and its Wires out of bloom and sums", () => {
    const input = demoGraph(NOW);
    const top = {
      id: "w-top-you" as WireId,
      ...roomTarget(KITSHN_ROOM_ID),
      who: "you" as MemberId,
      level: "control" as const,
      ops: null,
      needsPasskey: true,
      asks: null,
      endsAt: null,
    };
    const g = buildGraph({ ...input, wires: [...input.wires, top] });
    expect(g.rooms.has(KITSHN_ROOM_ID)).toBe(true);
    expect(layoutRooms(g, EMPTY_LAYOUT).map((box) => box.room.id)).not.toContain(KITSHN_ROOM_ID);
    expect(mapRooms(g).map((each) => each.id)).not.toContain(KITSHN_ROOM_ID);
    // You reach every card through the top Room. A Private card with no other Wire still stays dim.
    const reach = memberReach(g, "you" as MemberId, NOW);
    expect(reach.cards.size).toBe(g.cards.size);
    expect(reach.rooms.has(KITSHN_ROOM_ID)).toBe(false);
    expect(memberRoomCounts(g, NOW).get("you" as MemberId)).toBe(reachedRooms(g, reach));
    expect(isLit(g, card("notes-page"), NOW)).toBe(false);
    expect(sumWires(g, room("sites"), room("home-lab"), NOW)).toEqual(
      sumWires(graph(), room("sites"), room("home-lab"), NOW),
    );
  });

  it("puts Private first and never overlaps rooms, even when one grows", () => {
    const g = graph();
    const boxes = layoutRooms(g, EMPTY_LAYOUT);
    expect(boxes[0]?.room.id).toBe(PRIVATE_ROOM_ID);
    const grown = layoutRooms(g, {
      ...EMPTY_LAYOUT,
      rooms: Object.fromEntries(boxes.map((box) => [box.room.id, { x: box.x, y: box.y, cols: 2 }])),
    });
    for (const a of grown)
      for (const b of grown)
        if (a !== b)
          expect(
            a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height,
          ).toBe(false);
  });
});

describe("card drops", () => {
  const g = graph();
  const lab = packRoom(g, g.rooms.get(room("home-lab"))!, EMPTY_LAYOUT, null);
  const grid = { room: g.rooms.get(room("home-lab"))!, ...lab };
  const notes = g.cards.get(card("notes-page"))!;
  const center = (id: string) => {
    const rect = grid.items.find((item) => item.rect.id === id)!.rect;
    return [rect.col * 122 + 56, rect.row * 98 + 44] as const;
  };

  it("makes a Folder on the center of a card, and enters a Folder on the center of its tile", () => {
    expect(resolveCardDrop(grid, notes, { w: 1, h: 1 }, ...center("card:secrets"), [])).toMatchObject({
      kind: "folder-new",
      target: { id: "secrets" },
    });
    expect(resolveCardDrop(grid, notes, { w: 1, h: 1 }, ...center("room:media"), [])).toMatchObject({
      kind: "into-folder",
      folder: { id: "media" },
    });
  });

  it("never nests a Folder inside a Folder: the center of a card there is a slot", () => {
    const media = packRoom(g, g.rooms.get(room("media"))!, EMPTY_LAYOUT, 3);
    const intent = resolveCardDrop(
      { room: g.rooms.get(room("media"))!, ...media },
      notes,
      { w: 1, h: 1 },
      56,
      44,
      [],
    );
    expect(intent.kind).toBe("slot");
  });

  it("pushes aside on an edge", () => {
    const [x, y] = center("card:secrets");
    const intent = resolveCardDrop(grid, notes, { w: 1, h: 1 }, x - 50, y, []);
    expect(intent.kind).toBe("slot");
    if (intent.kind === "slot") expect(intent.pushed.size).toBeGreaterThan(0);
  });

  it("round-trips a tier drop and rejects a value it never wrote", () => {
    expect(parseDrop(tierDrop(roomTarget(room("sites")), "use"))).toEqual({
      kind: "tier",
      target: roomTarget(room("sites")),
      level: "use",
    });
    expect(() => parseDrop("tier|room:x|admin")).toThrow();
  });
});

describe("applyCall and K-105", () => {
  it("clears the direct Wires of a card that enters Private", () => {
    const next = applyCall(
      snapshot(),
      { name: "card.move", input: { cardId: card("minecraft"), toRoomId: PRIVATE_ROOM_ID } },
      "x",
    );
    expect(next.graph.wires.some((wire) => wire.targetId === "minecraft")).toBe(false);
    const shared = applyCall(
      snapshot(),
      { name: "card.move", input: { cardId: card("trip-video"), toRoomId: room("sites") } },
      "x",
    );
    expect(shared.graph.wires.some((wire) => wire.targetId === "trip-video")).toBe(true);
  });

  it("replaces a Wire by id and adds a new one with the given id", () => {
    const base = snapshot();
    const added = applyCall(base, newWireCall(cardTarget(card("docs")), "sam" as MemberId, "view"), "w-new");
    expect(added.graph.wires.find((wire) => wire.id === "w-new")).toMatchObject({
      who: "sam",
      level: "view",
    });
    const owner = base.graph.wires.find((wire) => wire.id === "w-owner")!;
    const changed = applyCall(
      base,
      { name: "wire.set", input: { ...owner, asks: null, wireId: owner.id, level: "use" } },
      "x",
    );
    expect(changed.graph.wires.filter((wire) => wire.id === owner.id)).toEqual([{ ...owner, level: "use" }]);
  });

  it("refuses the edit that locks the owner out, and only that one", () => {
    const owner = { name: "wire.delete", input: { wireId: "w-owner" as WireId } } as const;
    expect(k105Refusal(snapshot(), owner, NOW)).toMatch(/K-105/);
    const timed = snapshot().graph.wires.find((wire) => wire.id === "w-owner")!;
    expect(
      k105Refusal(
        snapshot(),
        { name: "wire.set", input: { ...timed, asks: null, wireId: timed.id, endsAt: NOW + 60_000 } },
        NOW,
      ),
    ).toMatch(/K-105/);
    expect(
      k105Refusal(snapshot(), { name: "wire.delete", input: { wireId: "w-sites-dana" as WireId } }, NOW),
    ).toBeNull();
  });

  it("keeps packed item and rect references intact when only room positions move", () => {
    const graph = buildGraph(demoGraph(NOW));
    const initial = layoutRooms(graph, EMPTY_LAYOUT);
    const sites = initial.find((box) => box.room.id === ("sites" as RoomId))!;
    const moved = layoutRooms(graph, {
      ...EMPTY_LAYOUT,
      rooms: { [sites.room.id]: { x: sites.x + 120, y: sites.y + 40, cols: sites.cols } },
    });
    const movedSites = moved.find((box) => box.room.id === ("sites" as RoomId))!;
    expect(movedSites.items).toBe(sites.items);
    expect(movedSites.items[0]?.rect).toBe(sites.items[0]?.rect);
  });

  it("packs a 1-column Folder window into 1 column while keeping top-level Rooms at MIN_COLS", () => {
    const g = graph();
    const media = g.rooms.get("media" as RoomId)!;
    const homeLab = g.rooms.get("home-lab" as RoomId)!;
    const folderPacked = packRoom(g, media, EMPTY_LAYOUT, 1);
    expect(folderPacked.cols).toBe(1);
    expect(folderPacked.items.every((item) => item.rect.col === 0 && item.rect.w === 1)).toBe(true);
    expect(packRoom(g, homeLab, EMPTY_LAYOUT, 1).cols).toBe(2);
  });
});

describe("Room colors", () => {
  it("gives each top-level Room the next color in map order, a Folder the color of its Room, Private none", () => {
    const g = graph();
    const colors = roomColors(g);
    const order = layoutRooms(g, EMPTY_LAYOUT)
      .filter((box) => !box.isPrivate)
      .map((box) => colors.get(box.room.id));
    expect(order.slice(0, 3)).toEqual(["var(--info)", "var(--green)", "var(--violet)"]);
    expect(colors.has(PRIVATE_ROOM_ID)).toBe(false);
    expect(colors.has(KITSHN_ROOM_ID)).toBe(false);
    expect(colors.get("media" as RoomId)).toBe(colors.get("home-lab" as RoomId));
  });
});

describe("the flow of Rooms that nobody placed", () => {
  const { rooms, cards, members, wires } = largeDemoGraph(0);
  const graph = buildGraph({ rooms, cards, members, wires });
  const laptop = { width: 1424, height: 816 };
  const apart = (boxes: readonly RoomBox[]) =>
    boxes.every((a, i) =>
      boxes
        .slice(i + 1)
        .every(
          (b) =>
            a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
        ),
    );

  it("fills the screen: 21 Rooms with 137 cards stay readable at Fit on a laptop", () => {
    const width = flowWidth(graph, EMPTY_LAYOUT, laptop);
    const boxes = layoutRoomsFrom(graph, {}, {}, undefined, undefined, width);
    expect(apart(boxes)).toBe(true);
    const zoom = fitZoom(boxes, laptop.width, laptop.height);
    expect(zoom).toBeGreaterThan(fitZoom(layoutRooms(graph, EMPTY_LAYOUT), laptop.width, laptop.height));
    expect(zoom).toBeGreaterThanOrEqual(0.4);
  });

  it("leaves placed Rooms where they are at every width", () => {
    const rooms = { "large-media": { x: 700, y: 300, cols: 4 }, "large-games": { x: -300, y: 40, cols: 4 } };
    for (const width of [600, 1400, 4000]) {
      const boxes = layoutRoomsFrom(graph, rooms, {}, undefined, undefined, width);
      expect(apart(boxes)).toBe(true);
      for (const [id, { x, y }] of Object.entries(rooms))
        expect(boxes.find((box) => box.room.id === id)).toMatchObject({ x, y });
    }
  });

  it("Arrange places every Room and moves the window of a Folder with its Room", () => {
    const folder = "large-home-automation-sensors";
    const before = {
      ...EMPTY_LAYOUT,
      rooms: { "large-home-automation": { x: 5000, y: 5000, cols: 6 } },
      windows: { [folder]: { x: 5100, y: 5200, cols: 2, rows: 2 } },
    };
    const after = arrangeRooms(graph, before, laptop);
    const home = after.rooms["large-home-automation"]!;
    expect(Object.keys(after.rooms)).toHaveLength(21);
    expect(home.cols).toBe(6);
    expect(home.x).toBeLessThan(5000);
    expect(after.windows[folder]).toMatchObject({ x: home.x + 100, y: home.y + 200 });
  });
});
