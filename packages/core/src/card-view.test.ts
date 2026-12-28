import { describe, expect, it } from "vitest";
import { buildGraph } from "./build.ts";
import {
  cutForView,
  readViewRequest,
  viewConfigProblem,
  viewGrantProblem,
  viewMemberId,
  viewReads,
} from "./card-view.ts";
import type { AskId, CardId, MemberId, RoomId, Wire } from "./model.ts";
import { onCard, onRoom, wire, world } from "./testkit.ts";
import type { ViewCard, ViewPending, ViewRequest, ViewRoom, ViewState } from "./view-contract.ts";

const id = <T extends string>(value: string) => value as T;
/** Every text about something that the view may not see says so. */
const HIDDEN = "hidden";
const pending = (kind: ViewPending["kind"]): ViewPending => ({
  kind,
  toRoomId: id<RoomId>("hidden-room"),
  waits: "approval",
  label: `Moves to ${HIDDEN}, waits for ${HIDDEN} person`,
  askId: id<AskId>("hidden-request"),
  mayAnswer: true,
});
const card = (name: string, roomId: string, more: Partial<ViewCard> = {}): ViewCard => ({
  id: id<CardId>(name),
  roomId: id<RoomId>(roomId),
  name,
  icon: { symbol: "globe", tint: null, text: null, image: "/hidden/image.png" },
  kind: "Static site",
  health: "ok",
  on: { cardId: id<CardId>("hidden-machine"), name: `${HIDDEN} machine` },
  line: `${name}.example.com`,
  running: { label: `npm run ${HIDDEN}`, state: "active" },
  isPublic: false,
  isAlone: false,
  main: { kind: "action", name: `${HIDDEN}-action`, title: `${HIDDEN} action`, gate: "none" },
  pending: pending("move"),
  ...more,
});
const room = (name: string, more: Partial<ViewRoom> = {}): ViewRoom => ({
  id: id<RoomId>(name),
  name,
  parentId: null,
  isPrivate: false,
  isPublic: false,
  color: 1,
  pending: pending("rename"),
  ...more,
});
const state: ViewState = {
  contract: 1,
  rooms: [
    room("lab"),
    room("hidden-room"),
    room("folder", { parentId: id<RoomId>("hidden-room") }),
    room("inner", { parentId: id<RoomId>("lab") }),
  ],
  cards: [
    card("nas", "lab", { main: { kind: "visit", url: "https://nas.example.com" } }),
    card("disk", "lab", { on: { cardId: id<CardId>("nas"), name: "nas" } }),
    card("wiki", "folder"),
    card("hidden-card", "hidden-room"),
    card("hidden-neighbour", "lab"),
  ],
  selected: [id<CardId>("nas"), id<CardId>("hidden-card")],
  openCard: id<CardId>("hidden-card"),
  search: { text: `${HIDDEN} words`, cards: [id<CardId>("hidden-card"), id<CardId>("disk")] },
  show: { cardId: id<CardId>("hidden-card"), roomId: id<RoomId>("hidden-room"), turn: 3 },
  paused: null,
  look: { dark: true, phone: false, touch: false, stillness: true, covered: { right: 10, bottom: 0 } },
};
const reads = {
  cards: ["nas", "disk", "wiki"].map((each) => id<CardId>(each)),
  rooms: ["lab", "inner"].map((each) => id<RoomId>(each)),
};

describe("cutForView", () => {
  const cut = cutForView(state, reads);
  it("holds no name of anything that the view may not read", () => {
    expect(JSON.stringify(cut)).not.toContain(HIDDEN);
    // The test hides something in each field that can name another thing.
    expect(JSON.stringify(state).split(HIDDEN).length).toBeGreaterThan(30);
  });
  it("keeps what it may read", () => {
    expect(cut.cards.map((each) => each.id)).toEqual(["nas", "disk", "wiki"]);
    expect(cut.cards[1]!.on).toEqual({ cardId: "nas", name: "nas" });
    expect(cut.cards[0]!.main).toEqual({ kind: "visit", url: "https://nas.example.com" });
    expect(cut.rooms.map((each) => [each.id, each.parentId])).toEqual([
      ["lab", null],
      ["folder", null],
      ["inner", "lab"],
    ]);
    expect(cut.selected).toEqual(["nas"]);
    expect(cut.search).toEqual({ text: null, cards: ["disk"] });
    expect([cut.openCard, cut.show]).toEqual([null, null]);
    expect(cut.cards.map((each) => each.pending?.mayAnswer)).toEqual([false, false, false]);
    expect(cut.look).toEqual(state.look);
  });
  it("leaves out a field that nobody decided about", () => {
    const later = { ...state, owner: HIDDEN, cards: [{ ...state.cards[0]!, note: HIDDEN }] };
    expect(JSON.stringify(cutForView(later, reads))).not.toContain(HIDDEN);
  });
  it("is empty without a share", () => {
    expect(cutForView(state, { cards: [], rooms: [] })).toMatchObject({
      rooms: [],
      cards: [],
      search: { cards: [] },
    });
  });
});

describe("readViewRequest", () => {
  const got = cutForView(state, reads);
  const nas = id<CardId>("nas");
  const at = { x: 1, y: 2 };
  const taken: ViewRequest[] = [
    { ask: "open-card", cardId: nas },
    { ask: "select", cardIds: [] },
    { ask: "choose-room", cardIds: [nas] },
    { ask: "main", cardId: nas },
    { ask: "menu", of: { cardId: nas }, at },
    { ask: "menu", of: { roomId: id<RoomId>("lab") }, at },
    { ask: "new", what: "card", roomId: null },
    { ask: "clear-search" },
  ];
  it.each(taken)("takes $ask, without anything else in it", (request) => {
    expect(readViewRequest({ ...request, passkey: true }, got)).toEqual(request);
  });
  const hidden = id<CardId>("hidden-card");
  it.each([
    { ask: "open-card", cardId: hidden },
    { ask: "open-card", cardId: "nothing-there" },
    { ask: "select", cardIds: [nas, hidden] },
    { ask: "choose-room", cardIds: [] },
    { ask: "main", cardId: id<CardId>("disk") },
    { ask: "menu", of: { roomId: "hidden-room" }, at },
    { ask: "menu", of: { cardId: nas }, at: { x: Number.NaN, y: 0 } },
    { ask: "new", what: "card", roomId: "hidden-room" },
    { ask: "new", what: "folder", roomId: "lab" },
    { ask: "move-cards", cardIds: [nas], roomId: "lab" },
    { ask: "move-folder", folderId: "inner", roomId: "lab" },
    { ask: "open-request", askId: "hidden-request" },
  ])("refuses %j", (request) => {
    expect(readViewRequest(request, got)).toBe("refused");
  });
  it.each([null, "open-card", {}, { ask: "delete-everything" }, []])("does not know %j", (request) => {
    expect(readViewRequest(request, got)).toBe("unknown");
  });
});

describe("the shares of a view", () => {
  const who = viewMemberId(id<CardId>("app"));
  const reads = (...wires: readonly Wire[]) => {
    const base = world(wires);
    const view = { kind: "set" as const, id: who, name: "View: Table", memberIds: [] };
    return viewReads(buildGraph({ ...base, members: [...base.members, view] }), id<CardId>("app"), 10);
  };
  it("reads what a share of its own names, and what is in it", () => {
    const all = reads(wire("w", onRoom("work"), who, {}));
    expect(all.cards).toContain("app");
    expect(all.rooms).toContain("work");
    expect(reads(wire("w", onCard("doc"), who, {}))).toEqual({ cards: ["doc"], rooms: [] });
  });
  it("reads nothing by the shares of others, not even of Everyone, and nothing after the end", () => {
    const none = { cards: [], rooms: [] };
    expect(reads(wire("w", onRoom("work"), "everyone", {}), wire("v", onRoom("work"), "alice", {}))).toEqual(
      none,
    );
    expect(reads(wire("w", onRoom("work"), who, { endsAt: 10 }))).toEqual(none);
  });
  it("takes full view and nothing else", () => {
    const good = { who, level: "view", ops: null, asks: null, needsPasskey: false } as const;
    expect(viewGrantProblem(good)).toBeNull();
    for (const more of [
      { level: "use" },
      { ops: ["state.read"] },
      { asks: id<MemberId>("alice") },
      { needsPasskey: true },
      { who: id<MemberId>("alice"), asks: who },
    ] as const)
      expect(viewGrantProblem({ ...good, ...more }), JSON.stringify(more)).not.toBeNull();
    expect(viewGrantProblem({ ...good, who: id<MemberId>("alice"), level: "control" })).toBeNull();
  });
});

it("a view has a name, a page on its own address, and named websites", () => {
  expect(viewConfigProblem({ name: "Machines" })).toBeNull();
  expect(viewConfigProblem({ name: "Machines", path: "/v/?a=1#b", loads: ["cdn.example.com"] })).toBeNull();
  for (const bad of [
    {},
    { name: "" },
    { name: " Machines" },
    { name: "a\u202eb" },
    { name: "x".repeat(41) },
    { name: "M", path: "//evil.example.com" },
    { name: "M", path: "/\\evil.example.com" },
    { name: "M", path: "https://evil.example.com" },
    { name: "M", loads: ["*"] },
    { name: "M", loads: ["https://cdn.example.com"] },
    { name: "M", loads: ["a.b; script-src *"] },
    { name: "M", icon: "globe" },
  ])
    expect(viewConfigProblem(bad), JSON.stringify(bad)).not.toBeNull();
});
