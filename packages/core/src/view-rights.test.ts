// The page never works out for itself what a view may do: the kernel says it as plain data (`viewRights`). These tests
// compare that data with the one rule, on random maps, for whatever part of a map somebody sees.
import { describe, expect, it } from "vitest";
import { grantsOn } from "./audience.ts";
import { buildGraph } from "./build.ts";
import {
  AT_PAGE,
  callerLeaves,
  cardTarget,
  KITSHN_ROOM_ID,
  roomTarget,
  type Asks,
  type GraphInput,
  type Level,
  type MemberId,
  type Wire,
} from "./model.ts";
import { patchSeen, patchTiles, EMPTY_TILES, tilesSeen } from "./tiles.ts";
import { card, C, M, leaf, onCard, onRoom, RANDOM_NOW, randomGraph, wire, world } from "./testkit.ts";
import { evaluateViewRule, viewHalf } from "./view-rule.ts";
import { asksBefore, viewMay, viewRights } from "./view-rights.ts";
import { VIEW_REQUESTS } from "./view-asks.ts";
import { SCREEN_LEVELS } from "./view-contract.ts";

const NAMES = ["card.move", "card.delete", "room.create", "screen.arrange", "action.ring"];
const PATTERNS = [
  ["card.*"],
  ["card.move"],
  ["*"],
  ["room.create", "screen.*"],
  ["action.ring"],
  ["secrets.read.TOKEN"],
  null,
];

/** What this person sees, with the Room above each thing as the kernel sends it. */
function seenBy(input: GraphInput, person: MemberId) {
  const graph = buildGraph(input);
  const leaves = callerLeaves(graph, person);
  const sees = (on: Parameters<typeof grantsOn>[1]) =>
    grantsOn(graph, on, RANDOM_NOW).some(({ leafId }) => leaves.has(leafId));
  const cards = input.cards.filter(({ id }) => sees(cardTarget(id)));
  const rooms = new Set(input.rooms.filter(({ id }) => sees(roomTarget(id))).map(({ id }) => id));
  for (const { roomId } of cards) rooms.add(roomId);
  for (const { id, parentRoomId } of input.rooms)
    if (rooms.has(id) && parentRoomId !== null) rooms.add(parentRoomId);
  const shown = { rooms: input.rooms.filter(({ id }) => rooms.has(id)), cards };
  return {
    graph,
    shown,
    theirs: buildGraph({
      rooms: shown.rooms,
      cards: cards.map((each) => ({ ...each, placeId: null, links: [] })),
      wires: [],
      members: [],
    } as never),
  };
}

describe("property: the page and the kernel agree on what a view may do", () => {
  it("for each person, each view and each thing that they see", () => {
    const failures: string[] = [];
    const seen: Record<string, number> = { run: 0, page: 0, passkey: 0, ask: 0, no: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const random = randomGraph(seed);
      const input = {
        ...random,
        cards: random.cards.map((each) => ({
          ...each,
          capabilities: {
            ...each.capabilities,
            actions: { version: 1, config: { ring: {} }, grantedBy: null },
          },
        })),
        wires: random.wires.map((each, at) => ({ ...each, ops: PATTERNS[(at + seed) % PATTERNS.length]! })),
      };
      const leaves = input.members.flatMap((each) => (each.kind === "leaf" ? [each] : []));
      for (const { id: person } of leaves.filter(({ verifier }) => verifier === "person")) {
        const { graph, shown, theirs } = seenBy(input, person);
        for (const { id: view } of leaves.filter(({ verifier }) => verifier === "view")) {
          const rights = viewRights(graph, view, shown, [], RANDOM_NOW);
          // It tells of nothing that they do not see, and of nobody.
          const known = new Set([...shown.rooms, ...shown.cards].map(({ id }) => id as string));
          for (const { on, ops } of rights) {
            if (on !== null && !known.has(on.targetId)) failures.push(`seed ${seed} names ${on.targetId}`);
            if (ops?.includes("secrets.read.TOKEN")) failures.push(`seed ${seed} names a key`);
          }
          const targets = [
            ...shown.rooms.map(({ id }) => roomTarget(id)),
            ...shown.cards.map(({ id }) => cardTarget(id)),
          ];
          for (const target of targets)
            for (const level of ["view", "use", "control"] as const satisfies readonly Level[])
              for (const op of NAMES) {
                // Somebody who sees no card with this Action does not hear of it.
                if (op === "action.ring" && shown.cards.length === 0) continue;
                const needs = [{ ...target, level, op }];
                const of = (passkey: boolean) => {
                  const page = { id: "tab", change: "x", yes: null };
                  return viewHalf(
                    graph,
                    { caller: person, passkey, requirements: needs, view, page },
                    RANDOM_NOW,
                  )!.verdict;
                };
                const asked = asks(graph, view, needs[0]!);
                const atPage = asked.filter((grant) => grant.asks === (AT_PAGE as Asks));
                const want =
                  of(false) === "run"
                    ? "run"
                    : atPage.some((grant) => !grant.needsPasskey)
                      ? "page"
                      : of(true) === "run" || atPage.length > 0
                        ? "passkey"
                        : asked.length > 0
                          ? "ask"
                          : "no";
                const is = viewMay(rights, theirs, needs);
                seen[is] = (seen[is] ?? 0) + 1;
                if (is !== want)
                  failures.push(`seed ${seed} ${person} ${view} ${level} ${op}: ${is}, want ${want}`);
              }
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(50);
  });
});
/** The shares where somebody has to say yes, whether anybody could or not. */
const asks = (
  graph: ReturnType<typeof buildGraph>,
  view: MemberId,
  need: Parameters<typeof viewMay>[2][number],
) =>
  grantsOn(graph, need, RANDOM_NOW).filter(
    (grant) =>
      grant.leafId === view &&
      grant.asks !== null &&
      viewMay([{ on: null, level: grant.level, ops: grant.ops, needsPasskey: false, asks: false }], graph, [
        need,
      ]) === "run",
  );

describe("what a view may do, for the page", () => {
  const map = leaf("map", "view", "kitshn:map");
  const graphOf = (wires: readonly Wire[]) =>
    buildGraph(world(wires, { members: [map], cards: [card("screen", "home")] }));
  const doc = { rooms: [], cards: [card("doc", "work")] };
  const at = (wires: readonly Wire[], seen: Parameters<typeof viewRights>[2] = doc) =>
    viewRights(graphOf(wires), M("map"), seen, [C("screen")], 0);

  it("is one line for the share that every view starts with, for a guest too", () => {
    expect(at([wire("v", onRoom(KITSHN_ROOM_ID), "map", { level: "control" })])).toEqual([
      { on: null, level: "control", ops: null, needsPasskey: false, asks: false },
    ]);
  });

  it("stands on the card where the person does not see the Room, and names neither the Room nor who approves", () => {
    const rights = at([
      wire("v", onRoom("work"), "map", {
        level: "control",
        ops: ["card.move", "secrets.read.TOKEN"],
        asks: "alice",
      }),
      wire("w", onCard("app"), "map", { level: "control" }),
      wire("s", onCard("screen"), "map", { level: "use", ops: ["screen.*"] }),
    ]);
    expect(rights).toEqual([
      { on: cardTarget(C("doc")), level: "control", ops: ["card.move"], needsPasskey: false, asks: true },
      {
        on: cardTarget(C("screen")),
        level: "use",
        ops: expect.arrayContaining([...Object.keys(SCREEN_LEVELS), "screen.open_any"]),
        needsPasskey: false,
        asks: false,
      },
    ]);
    expect(JSON.stringify(rights)).not.toMatch(/work|app|alice|TOKEN|"v"|"w"/);
  });

  it("asks the person at the page before a change, and not for what stays on their own page", () => {
    const rights = at([wire("v", onRoom(KITSHN_ROOM_ID), "map", { level: "control", asks: AT_PAGE })]);
    const graph = graphOf([]);
    const may = (op: keyof typeof SCREEN_LEVELS | "card.move") =>
      viewMay(rights, graph, [{ ...cardTarget(C("screen")), level: "use", op }]);
    expect([may("screen.open"), may("screen.read"), may("screen.arrange"), may("card.move")]).toEqual([
      "run",
      "run",
      "page",
      "page",
    ]);
  });

  it("forgets a share that ended", () => {
    const wires = [wire("v", onRoom(KITSHN_ROOM_ID), "map", { level: "control", endsAt: 10 })];
    expect(viewRights(graphOf(wires), M("map"), doc, [], 9)).toHaveLength(1);
    expect(viewRights(graphOf(wires), M("map"), doc, [], 10)).toEqual([]);
  });
});

describe("the own page of somebody", () => {
  const map = leaf("map", "view", "kitshn:map");
  const guest = { ...leaf("dana", "person"), guest: true } as const;
  const through = (op: keyof typeof SCREEN_LEVELS, wires: readonly Wire[]) =>
    evaluateViewRule(
      buildGraph(world(wires, { members: [map, guest] })),
      {
        caller: M("dana"),
        passkey: false,
        requirements: [{ ...onCard("doc"), level: SCREEN_LEVELS[op], op }],
        view: M("map"),
        page: { id: "tab", change: "x", yes: null },
      },
      0,
    );
  const may = wire("v", onRoom("work"), "map", { level: "control" });
  it("needs no share to select, open and search, and one to place the shared tiles", () => {
    for (const op of ["screen.read", "screen.select", "screen.open", "screen.search"] as const) {
      expect(through(op, [may]), op).toEqual({ verdict: "run" });
      expect(through(op, []), op).toMatchObject({ verdict: "refuse", lacks: "view", person: null });
      const asks = wire("v", onRoom("work"), "map", { level: "control", asks: AT_PAGE });
      expect(through(op, [asks]), op).toEqual({ verdict: "run" });
      const approval = wire("v", onRoom("work"), "map", { level: "control", asks: "alice" });
      expect(through(op, [approval]).verdict, op).not.toBe("run");
    }
    expect(through("screen.arrange", [may])).toMatchObject({ verdict: "refuse", lacks: "person" });
  });
  it("has a name for each request", () => {
    for (const names of Object.values(VIEW_REQUESTS)) expect(names.length).toBeGreaterThan(0);
  });
});

describe("the tiles of a Screen", () => {
  const sees = (id: string) => (target: { readonly targetId: string }) => target.targetId === id;
  const tiles = patchTiles(EMPTY_TILES, {
    rooms: { work: { x: 1, y: 2, cols: 4 }, home: { x: 3, y: 4, cols: 4 } },
    slots: { "card:doc": { col: 0, row: 0, w: 2, h: 1 }, "room:work": { col: 1, row: 1, w: 1, h: 1 } },
    windows: { work: { x: 0, y: 0, cols: 3, rows: 3 } },
    display: { "card:doc": { showAddress: true } },
  });
  it("show somebody the places of what they see, and nothing else", () => {
    expect(tilesSeen(tiles, sees("work"))).toEqual({
      ...EMPTY_TILES,
      rooms: { work: tiles.rooms["work"] },
      slots: { "room:work": tiles.slots["room:work"] },
      windows: tiles.windows,
    });
    expect(JSON.stringify(tilesSeen(tiles, sees("doc")))).not.toMatch(/work|home/);
  });
  it("take a change only of what somebody sees, and no key that means nothing", () => {
    expect(patchSeen({ rooms: { work: null } }, sees("work"))).toBe(true);
    expect(patchSeen({ rooms: { work: null, home: null } }, sees("work"))).toBe(false);
    for (const key of ["doc", "__proto__", "wire:x", ""])
      expect(
        patchSeen({ slots: { [key]: null } }, () => true),
        key,
      ).toBe(false);
  });
});

it("asks before a call that hands out something to keep, and not before what kitshn shows of a card", () => {
  const given = [
    "secrets.read",
    "secrets.read.TOKEN",
    "clipboard.read",
    "site.export",
    "site.upload_read",
    "site.sql",
  ];
  expect(given.filter((op) => !asksBefore(op))).toEqual([]);
  const shown = [
    "state.read",
    "secrets.names",
    "values.read",
    "jobs.list",
    "jobs.output",
    "site.rows_list",
    "site.kv_get",
    "compose.logs",
    "cf-app.logs",
  ];
  expect(shown.filter(asksBefore)).toEqual([]);
});
