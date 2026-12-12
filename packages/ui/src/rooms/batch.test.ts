import { kernelCall } from "./apply.ts";
import {
  EVERYONE_MEMBER_ID,
  buildGraph,
  type Card,
  type CardId,
  type GraphInput,
  type MemberId,
  type RoomId,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  cardHoist,
  cardRoom,
  cardRoomGate,
  cardsInRect,
  commonRoom,
  fullRoomHoists,
  grantKey,
  hoistCalls,
  hoistOptionsCalls,
  hoistToParentPlan,
  groupIntoFolder,
  hoistable,
  roomPlan,
  roomsInRect,
  sharedWires,
} from "./batch.ts";
import type { Call } from "./source.ts";
import type { BatchOptions, RoomsStore } from "./store.ts";
import { demoGraph } from "./demo.ts";
import { EMPTY_LAYOUT, HEAD, PAD } from "./grid.ts";
import { kernelGate } from "./impact.ts";
import { layoutRooms } from "./model.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const card = (id: string) => id as CardId;
const cardWire = (id: string, cardId: string, who: string, level: Wire["level"]): Wire => ({
  id: id as WireId,
  who: who as MemberId,
  level,
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  targetKind: "card",
  targetId: cardId as CardId,
});
/** The demo graph, where `docs` and `config` (both in Sites) hold the same direct Wire for sam. */
const graph = (extra: readonly Wire[] = []) => {
  const input = demoGraph(NOW);
  const wires: GraphInput["wires"] = [
    ...input.wires,
    cardWire("w-docs-sam", "docs", "sam", "view"),
    cardWire("w-config-sam", "config", "sam", "view"),
    cardWire("w-config-dana", "config", "dana", "use"),
    ...extra,
  ];
  return buildGraph({ ...input, wires });
};

describe("selection plans", () => {
  it("finds the direct Wires that every selected card holds, and only those", () => {
    const shared = sharedWires(graph(), [card("docs"), card("config")], NOW);
    expect(shared.map((group) => [group.fields.who, group.fields.level])).toEqual([["sam", "view"]]);
    expect(shared[0]?.wires.map((wire) => wire.id)).toEqual(["w-docs-sam", "w-config-sam"]);
    expect(sharedWires(graph(), [card("docs"), card("minecraft")], NOW)).toEqual([]);
  });

  it("previews a new Room: the shared Wires move, the rest stay, and the Wires of the old Room stop", () => {
    const plan = roomPlan(graph(), [card("docs"), card("config")], NOW);
    expect(plan.grants).toHaveLength(1);
    expect(plan.kept).toBe(1);
    expect(plan.leaves.map(({ room, wires }) => [room.id, wires.length])).toEqual([["sites", 2]]);
    // A Private card has nothing to lose: Private holds no Wires.
    const promote = roomPlan(graph(), [card("trip-video")], NOW);
    expect(promote.grants.map((group) => group.fields.who)).toEqual(["dana"]);
    expect(promote.leaves).toEqual([]);
  });

  it("names the one top-level Room that holds every card, for a Folder", () => {
    const g = graph();
    const of = (...ids: string[]) => ids.flatMap((id) => g.cards.get(card(id)) ?? []);
    expect(commonRoom(g, of("docs", "config"))?.id).toBe("sites");
    expect(commonRoom(g, of("docs", "minecraft"))).toBeNull();
    expect(commonRoom(g, of("pr-412", "pr-415"))).toBeNull();
  });

  it("hoists a Wire that 2 cards inside share: grant on the Room first, then remove the card copies", () => {
    const g = graph();
    const [hoist] = hoistable(g, "sites" as RoomId, NOW);
    if (!hoist) throw new Error("no hoist");
    // Sites holds 4 cards and its Folder Previews 2: all 6 get the Wire.
    expect(hoist.reach).toBe(6);
    expect(hoistCalls(g, "sites" as RoomId, hoist).map((call) => call.name)).toEqual([
      "wire.set",
      "wire.delete",
      "wire.delete",
    ]);
    expect(hoistable(g, "games" as RoomId, NOW)).toEqual([]);
    // The Room holds the Wire already: only the copies go.
    const onRoom = graph([
      { ...cardWire("w-sites-sam", "x", "sam", "view"), targetKind: "room", targetId: "sites" as RoomId },
    ]);
    const [again] = hoistable(onRoom, "sites" as RoomId, NOW);
    if (!again) throw new Error("no hoist");
    expect(hoistCalls(onRoom, "sites" as RoomId, again).map((call) => call.name)).toEqual([
      "wire.delete",
      "wire.delete",
    ]);
  });

  it("detects full-room hoists only when every card in a non-Private Room (2+ cards) shares a direct Wire", () => {
    // In demo graph, `sites` has 6 cards total, only 2 hold sam -> not full.
    expect(fullRoomHoists(graph(), "sites" as RoomId, NOW)).toEqual([]);
    // Folder `previews` has 2 cards: `pr-412` and `pr-415`. Give both the same direct Wire.
    const fullFolder = graph([
      cardWire("w-pr412-sam", "pr-412", "sam", "view"),
      cardWire("w-pr415-sam", "pr-415", "sam", "view"),
    ]);
    const rec = fullRoomHoists(fullFolder, "previews" as RoomId, NOW);
    expect(rec).toHaveLength(1);
    expect(rec[0]?.reach).toBe(2);
    expect(rec[0]?.fields.who).toBe("sam");
    // Private room never recommends hoists.
    const priv = graph([
      cardWire("w-p1", "trip-video", "sam", "view"),
      cardWire("w-p2", "notes", "sam", "view"),
    ]);
    expect(fullRoomHoists(priv, "private" as RoomId, NOW)).toEqual([]);
  });

  it("plans hoisting Wires from 1 or multiple selected cards to their parent Room and reports widening", () => {
    const g = graph();
    // Single card `config` in `sites` (6 cards inside): holds sam (also on `docs`) and dana (only on `config`).
    const one = hoistToParentPlan(g, [card("config")], NOW);
    expect(one.kind).toBe("ready");
    if (one.kind !== "ready") throw new Error("expected ready");
    expect(one.room.id).toBe("sites");
    expect(one.items).toHaveLength(2);
    const samOpt = one.items.find((each) => each.fields.who === "sam")!;
    const danaOpt = one.items.find((each) => each.fields.who === "dana")!;
    // `sam` is on 2 of 6 cards (`docs` + `config`), so hoisting removes 2 copies and reaches 4 other cards.
    expect(samOpt.wires.map((wire) => wire.id)).toEqual(["w-docs-sam", "w-config-sam"]);
    expect(samOpt.reached.length).toBe(4);
    expect(danaOpt.wires.map((wire) => wire.id)).toEqual(["w-config-dana"]);
    expect(danaOpt.reached.length).toBe(5);

    // Multi-card in same Room sorts shared Wire (`sam`, allSelected=true) before partial Wire (`dana`).
    const multi = hoistToParentPlan(g, [card("docs"), card("config")], NOW);
    expect(multi.kind).toBe("ready");
    if (multi.kind !== "ready") throw new Error("expected ready");
    expect(multi.items.map((each) => [each.fields.who, each.allSelected])).toEqual([
      ["sam", true],
      ["dana", false],
    ]);

    // Ordered batch sets Room Wire(s) first, then deletes every card copy once.
    const calls = hoistOptionsCalls(g, multi.room.id, multi.items, NOW);
    expect(calls.map((call) => call.name)).toEqual([
      "wire.set",
      "wire.set",
      "wire.delete",
      "wire.delete",
      "wire.delete",
    ]);

    // Mixed Rooms or Private report their kind cleanly.
    expect(hoistToParentPlan(g, [card("docs"), card("minecraft")], NOW)).toEqual({ kind: "mixed" });
    expect(hoistToParentPlan(g, [card("trip-video")], NOW)).toEqual({ kind: "private" });

    // Folder inheritance: card in Folder `previews` whose parent Room `sites` already holds `sam VIEW` -> alreadyOnRoom, reaches no card, no redundant Folder wire.set.
    const inheritedFolder = graph([
      { ...cardWire("w-sites-sam", "x", "sam", "view"), targetKind: "room", targetId: "sites" as RoomId },
      cardWire("w-pr412-sam", "pr-412", "sam", "view"),
    ]);
    const folderPlan = hoistToParentPlan(inheritedFolder, [card("pr-412")], NOW);
    expect(folderPlan.kind).toBe("ready");
    if (folderPlan.kind !== "ready") throw new Error("expected ready");
    expect(folderPlan.items[0]?.alreadyOnRoom).toBe(true);
    expect(folderPlan.items[0]?.reached.length).toBe(0);
    expect(
      hoistOptionsCalls(inheritedFolder, folderPlan.room.id, folderPlan.items, NOW).map((call) => call.name),
    ).toEqual(["wire.delete"]);

    // Child Folder already holds `sam VIEW`: hoisting `sam VIEW` on `sites` does not count `pr-412` and `pr-415` as newly reached.
    const childFolderHolds = graph([
      {
        ...cardWire("w-previews-sam", "x", "sam", "view"),
        targetKind: "room",
        targetId: "previews" as RoomId,
      },
    ]);
    const roomPlanWithFolder = hoistToParentPlan(childFolderHolds, [card("docs"), card("config")], NOW);
    expect(roomPlanWithFolder.kind).toBe("ready");
    if (roomPlanWithFolder.kind !== "ready") throw new Error("expected ready");
    const samWithFolder = roomPlanWithFolder.items.find((each) => each.fields.who === "sam")!;
    // 6 cards in Sites: docs + config hold direct, pr-412 + pr-415 inherit via Previews -> only 2 other cards newly reached.
    expect(samWithFolder.reached.length).toBe(2);
  });

  it("selects the card tiles that a marquee touches, on the logical grid", () => {
    const g = graph();
    const boxes = layoutRooms(g, EMPTY_LAYOUT);
    const placed = boxes.map((box) => ({
      x: box.x + PAD,
      y: box.y + HEAD + PAD,
      items: box.items,
      roomId: box.room.id,
    }));
    const games = boxes.find((box) => box.room.id === "games");
    const tile = games?.items.find((item) => item.kind === "card");
    if (!games || tile?.kind !== "card") throw new Error("no Games tile");
    const left = games.x + PAD + 4;
    const top = games.y + HEAD + PAD + 4;
    expect(cardsInRect(placed, { left, top, right: left + 10, bottom: top + 10 })).toEqual([tile.card.id]);
    expect(cardsInRect(placed, { left: -900, top: -900, right: -800, bottom: -800 })).toEqual([]);
    const all = cardsInRect(placed, { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 });
    // Folder tiles are not cards: the cards inside a closed Folder stay out.
    expect(all).not.toContain("pr-412");
    expect(all).toContain("minecraft");
  });

  it("selects a Room when a marquee touches its head, and never when it touches only its cards", () => {
    const boxes = layoutRooms(graph(), EMPTY_LAYOUT);
    const games = boxes.find((box) => box.room.id === "games");
    if (!games) throw new Error("no Games");
    const head = { left: games.x + 30, top: games.y - 4, right: games.x + 40, bottom: games.y + 4 };
    expect(roomsInRect(boxes, head)).toEqual(["games"]);
    const grid = games.y + HEAD + PAD + 4;
    expect(
      roomsInRect(boxes, { left: games.x + 30, top: grid, right: games.x + 40, bottom: grid + 10 }),
    ).toEqual([]);
    const all = roomsInRect(boxes, { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 });
    expect(all).toEqual(boxes.map((box) => box.room.id));
  });
});

describe("a marquee under an open Folder window", () => {
  const boxes = layoutRooms(graph(), EMPTY_LAYOUT);
  const games = boxes.find((box) => box.room.id === "games");
  const tile = games?.items.find((item) => item.kind === "card");
  if (!games || tile?.kind !== "card") throw new Error("no Games tile");
  const placed = boxes.map((box) => ({
    x: box.x + PAD,
    y: box.y + HEAD + PAD,
    items: box.items,
    roomId: box.room.id,
  }));
  // The tile of the Games card and a Folder window that floats over it.
  const left = games.x + PAD;
  const top = games.y + HEAD + PAD;
  const cover = { left: left - 20, top: top - 20, right: left + 300, bottom: top + 300 };

  it("never selects a card that the window hides, and still selects the cards of the window", () => {
    const under = { left: left + 4, top: top + 4, right: left + 14, bottom: top + 14 };
    expect(cardsInRect(placed, under)).toEqual([tile.card.id]);
    expect(cardsInRect(placed, under, cover)).toEqual([]);
    const window = { ...placed[0]!, x: left, y: top, items: games.items, onTop: true };
    expect(cardsInRect([window], under, cover)).toEqual([tile.card.id]);
  });

  it("selects a card that the marquee touches outside the window", () => {
    const across = { left: left + 4, top: top + 4, right: left + 14, bottom: top + 14 };
    const narrow = { ...cover, left: left + 10 };
    expect(cardsInRect(placed, across, narrow)).toEqual([tile.card.id]);
  });

  it("never selects a Room whose head the window hides", () => {
    const head = { left: games.x + 30, top: games.y - 4, right: games.x + 40, bottom: games.y + 4 };
    expect(
      roomsInRect(boxes, head, {
        left: games.x,
        top: games.y - 50,
        right: games.x + 100,
        bottom: games.y + 50,
      }),
    ).toEqual([]);
  });
});

describe("one card: Hoist and New Room previews", () => {
  const snapshotOf = (extra: readonly Wire[] = []) => {
    const input = demoGraph(NOW);
    return {
      graph: { ...input, wires: [...input.wires, ...extra] },
      viewer: "you" as MemberId,
      pauseMode: "off" as const,
      admin: true,
      layout: EMPTY_LAYOUT,
      recipeNeeds: {},
      cardHealth: {},
      cardAlerts: {},
    };
  };

  it("names the cards that a hoist widens, and none when the Room has one card", () => {
    const alone = snapshotOf();
    const g = buildGraph(alone.graph);
    // minecraft is the only card in Games: sam goes up and no other card changes. But the Wire is at control, so
    // sam gets control of Games itself, and the hoist counts as one that widens.
    const hoist = cardHoist(alone, g, g.cards.get(card("minecraft"))!, null, NOW);
    expect(hoist?.widened).toEqual([]);
    expect(hoist?.controls.map((item) => item.fields.who)).toEqual(["sam"]);
    expect(hoist?.widens).toBe(true);
    expect(hoist?.diff.tiers.control.find((chip) => chip.member?.name === "sam")).toMatchObject({
      tone: "rise",
      via: "Games",
    });
    const shared = snapshotOf([cardWire("w-docs-sam", "docs", "sam", "view")]);
    const sites = buildGraph(shared.graph);
    const wide = cardHoist(
      shared,
      sites,
      sites.cards.get(card("docs"))!,
      new Set([grantKey(cardWire("w-docs-sam", "docs", "sam", "view"))]),
      NOW,
    );
    expect(wide?.widened.map((each) => each.id)).toContain("config");
    expect(wide?.widened.map((each) => each.id)).not.toContain("docs");
    expect(wide).toMatchObject({ controls: [], widens: true });
    // Sites holds dana at view already: the hoist of an equal Wire only removes the copy on the card.
    const held = snapshotOf([cardWire("w-docs-dana", "docs", "dana", "view")]);
    const heldGraph = buildGraph(held.graph);
    expect(cardHoist(held, heldGraph, heldGraph.cards.get(card("docs"))!, null, NOW)?.widens).toBe(false);
    expect(
      cardHoist(shared, sites, sites.cards.get(card("docs"))!, new Set(["no such grant"]), NOW),
    ).toBeNull();
  });

  it("moves the own Wires to a new Room, loses the Wires of the old Room, and keeps the ones it takes", () => {
    const snapshot = snapshotOf();
    const g = buildGraph(snapshot.graph);
    const minecraft = g.cards.get(card("minecraft"))!;
    const tones = (taken: readonly string[]) => {
      const plan = cardRoom(snapshot, g, minecraft, "minecraft", new Set(taken as WireId[]), NOW);
      return [...plan.diff.tiers.control, ...plan.diff.tiers.use]
        .filter((chip) => !chip.top)
        .map((chip) => `${chip.tone} ${chip.member.name} via ${chip.via}`);
    };
    expect(tones([])).toEqual(["rise sam via minecraft", "lose you via Games", "lose family via Games"]);
    const all = cardRoom(snapshot, g, minecraft, "minecraft", new Set(), NOW).takeable.map((wire) => wire.id);
    expect(tones(all)).toEqual([
      "rise sam via minecraft",
      "copy you via minecraft",
      "copy family via minecraft",
    ]);
  });

  it("treats the Wire of everyone on a Room like any other: lost by default, kept as a copy when taken", () => {
    const base = snapshotOf();
    const snapshot = {
      ...base,
      graph: {
        ...base.graph,
        wires: [
          ...base.graph.wires,
          {
            id: "w-games-everyone" as WireId,
            targetKind: "room" as const,
            targetId: "games" as RoomId,
            who: EVERYONE_MEMBER_ID,
            level: "view" as const,
            ops: null,
            needsPasskey: false,
            asks: null,
            endsAt: null,
          },
        ],
      },
    };
    const g = buildGraph(snapshot.graph);
    const minecraft = g.cards.get(card("minecraft"))!;
    const everyone = (taken: ReadonlySet<WireId>) =>
      cardRoom(snapshot, g, minecraft, "minecraft", taken, NOW).diff.tiers.view.find(
        (chip) => chip.member.id === EVERYONE_MEMBER_ID,
      )?.tone;
    expect(everyone(new Set())).toBe("lose");
    const all = cardRoom(snapshot, g, minecraft, "minecraft", new Set(), NOW).takeable.map((wire) => wire.id);
    expect(everyone(new Set(all))).toBe("copy");
  });

  it("gates a new Room by the worst gate of all its calls, so it never stops halfway", () => {
    const snapshot = snapshotOf();
    const g = buildGraph(snapshot.graph);
    const made = (id: string) => cardRoom(snapshot, g, g.cards.get(card(id))!, id, new Set(), NOW);
    const create = made("minecraft").calls[0]!;
    // `room.create` alone needs the passkey of the top Room. The move of minecraft waits on an Ask of dana.
    expect(kernelGate(g, snapshot.viewer, kernelCall(create), NOW).kind).toBe("passkey");
    expect(cardRoomGate(snapshot, g, made("minecraft"), NOW).kind).toBe("ask");
    expect(cardRoomGate(snapshot, g, made("trip-video"), NOW).kind).toBe("passkey");
    expect(cardRoomGate(snapshot, g, made("trip-video"), NOW, { pauseMode: "pause" })).toMatchObject({
      kind: "deny",
      label: "Paused",
    });
  });
});

describe("Group into Folder", () => {
  const snapshot = {
    graph: demoGraph(NOW),
    viewer: "you" as MemberId,
    pauseMode: "off" as const,
    admin: true,
    layout: EMPTY_LAYOUT,
    recipeNeeds: {},
    cardHealth: {},
    cardAlerts: {},
  };
  /** A store that answers every call and records each batch with its options. */
  function recorder() {
    const batches: { readonly calls: readonly Call[]; readonly options: BatchOptions | undefined }[] = [];
    const notices: (string | null)[] = [];
    const store: RoomsStore = {
      runBatch: async (calls, options) => {
        batches.push({ calls, options });
        return calls.map((call) => ({
          ok: true as const,
          data: call.name === "room.create" ? { roomId: "folder-1", changeId: "c" } : { changeId: "c" },
        })) as never;
      },
      run: async (name, input) => (await store.runBatch([{ name, input } as Call]))[0] as never,
      setNotice: (notice) => notices.push(notice),
      trackAction: (_steps, work) => work(store),
    };
    return { store, batches, notices };
  }
  const cardsOf = (g: ReturnType<typeof graph>, ids: readonly string[]) =>
    ids.map((id) => g.cards.get(card(id))!);

  it("makes no Folder when a move into it would wait for an approval, so no empty Folder stays", async () => {
    const g = buildGraph(snapshot.graph);
    const { store, batches, notices } = recorder();
    // A Folder in Games inherits its Wires: a move into it waits for dana.
    const games = [...g.cards.values()].filter((each) => each.roomId === "games").slice(0, 2);
    expect(await groupIntoFolder(store, snapshot, g, games, "Pair", NOW, { complete: true })).toBeNull();
    expect(batches).toEqual([]);
    expect(notices.at(-1)).toMatch(
      /^Asks dana.* A new Folder would wait empty for that approval, so none was made\.$/,
    );
  });

  it("runs every call of a Folder that needs the passkey through the passkey app, from the click on", async () => {
    const g = buildGraph(snapshot.graph);
    const run = async (cards: readonly Card[]) => {
      const { store, batches } = recorder();
      expect(await groupIntoFolder(store, snapshot, g, cards, "Pair", NOW, { complete: true })).toBe(
        "folder-1",
      );
      return batches.map(({ calls, options }) => [
        calls.map((call) => call.name),
        options?.passkey,
        options?.click,
      ]);
    };
    // Machines asks for your passkey, so a Folder in it does from its first call.
    const machines = [...g.cards.values()].filter((each) => each.roomId === "machines").slice(0, 2);
    expect(machines).toHaveLength(2);
    expect(await run(machines)).toEqual([
      [["room.create"], true, true],
      [["card.move", "card.move"], true, undefined],
    ]);
    expect(await run(cardsOf(g, ["docs", "config"]))).toEqual([
      [["room.create"], false, true],
      [["card.move", "card.move"], false, undefined],
    ]);
  });
});
