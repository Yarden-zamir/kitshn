import { describe, expect, it } from "vitest";
import { buildGraph, validateGraph } from "./build.ts";
import {
  GraphError,
  KITSHN_ROOM_ID,
  MissingError,
  effectiveWires,
  getCard,
  inheritanceChain,
  opPatternCovers,
  ownerPlace,
  leavesOf,
  zoneCardId,
  zoneCardIdsOf,
  type GraphInput,
} from "./model.ts";
import { C, M, card, leaf, onCard, onRoom, room, set, wire, world } from "./testkit.ts";

const issuesOf = (input: GraphInput) => validateGraph(input).map((issue) => issue.issue);

describe("graph validation", () => {
  it("accepts the test world", () => {
    expect(validateGraph(world())).toEqual([]);
  });

  it("rejects duplicate ids", () => {
    expect(validateGraph(world([], { rooms: [room("home")] }))).toContainEqual({
      issue: "duplicate-id",
      noun: "room",
      id: "home",
    });
  });

  it("rejects missing references of every kind", () => {
    const input = world([wire("w", onCard("nope"), "ghost", { asks: "ghost2" })], {
      rooms: [room("orphan", "nope")],
      cards: [card("lost", "nope", { placeId: "nope" })],
      members: [set("s", "ghost")],
    });
    const refs = validateGraph(input).flatMap((issue) =>
      issue.issue === "missing-reference" ? [`${issue.noun}.${issue.field}`] : [],
    );
    expect(refs.sort()).toEqual(
      [
        "room.parentRoomId",
        "card.roomId",
        "card.placeId",
        "member.memberIds",
        "wire.targetId",
        "wire.who",
        "wire.asks",
      ].sort(),
    );
  });

  it("keeps Rooms at depth 1: a Folder's parent is a top-level Room", () => {
    expect(validateGraph(world([], { rooms: [room("deep", "proj")] }))).toContainEqual({
      issue: "room-too-deep",
      roomId: "deep",
      parentRoomId: "proj",
    });
    expect(issuesOf(world([], { rooms: [room("loop", "loop")] }))).toContain("room-too-deep");
  });

  it("rejects a place that is not a place card, and loads a card of the old admin kind as a plain card", () => {
    expect(issuesOf(world([], { cards: [card("x", "home", { placeId: "doc" })] }))).toContain(
      "place-not-a-place",
    );
    expect(issuesOf(world([], { cards: [card("old", "home", { capabilities: {} })] }))).toEqual([]);
  });

  it("rejects an empty ops list and a non-finite end", () => {
    expect(
      issuesOf(
        world([
          wire("a", onCard("doc"), "alice", { ops: [] }),
          wire("b", onCard("doc"), "alice", { endsAt: NaN }),
        ]),
      ),
    ).toEqual(["empty-ops", "bad-ends-at"]);
  });

  it("keeps the top Room top-level and without cards or Folders", () => {
    const top = (more: Partial<GraphInput>, parent: string | null = null) =>
      issuesOf(world([], { ...more, rooms: [room(KITSHN_ROOM_ID, parent), ...(more.rooms ?? [])] }));
    expect(top({})).toEqual([]);
    expect(top({}, "home")).toEqual(["bad-top-room"]);
    expect(top({ rooms: [room("inTop", KITSHN_ROOM_ID)] })).toEqual(["bad-top-room"]);
    expect(top({ cards: [card("inTop", KITSHN_ROOM_ID)] })).toEqual(["bad-top-room"]);
  });

  it("detects Member set cycles, also through a self reference", () => {
    const input = world([], { members: [set("a", "b"), set("b", "c"), set("c", "a"), set("me", "me")] });
    const cycles = validateGraph(input).flatMap((issue) =>
      issue.issue === "member-cycle" ? [issue.path] : [],
    );
    expect(cycles).toHaveLength(2);
    expect(cycles).toContainEqual(["me", "me"]);
    expect(cycles.find((path) => path.length === 4)?.toSorted()).toEqual(["a", "a", "b", "c"]);
  });

  it("throws a GraphError with every issue", () => {
    const input = world([], { rooms: [room("deep", "proj")], members: [set("me", "me")] });
    expect(() => buildGraph(input)).toThrow(GraphError);
    try {
      buildGraph(input);
    } catch (error) {
      expect((error as GraphError).issues.map((issue) => issue.issue).sort()).toEqual([
        "member-cycle",
        "room-too-deep",
      ]);
    }
  });
});

describe("Members", () => {
  it("expands sets transitively, with shared and nested members", () => {
    const graph = buildGraph(
      world([], {
        members: [
          leaf("carol", "person"),
          set("outer", "team", "carol", "ci"),
          set("diamond", "team", "outer"),
          set("empty"),
        ],
      }),
    );
    expect([...leavesOf(graph, M("outer"))].sort()).toEqual(["alice", "bob", "carol", "ci"]);
    expect([...leavesOf(graph, M("diamond"))].sort()).toEqual(["alice", "bob", "carol", "ci"]);
    expect([...leavesOf(graph, M("alice"))]).toEqual(["alice"]);
    expect(leavesOf(graph, M("empty")).size).toBe(0);
    expect(() => leavesOf(graph, M("ghost"))).toThrow(MissingError);
  });
});

describe("inheritance", () => {
  const graph = buildGraph(
    world([
      wire("onWork", onRoom("work"), "alice"),
      wire("onProj", onRoom("proj"), "bob"),
      wire("onApp", onCard("app"), "ci"),
      wire("onHome", onRoom("home"), "gh"),
    ]),
  );
  const ids = (wires: readonly { id: string }[]) => wires.map((w) => w.id).sort();

  it("adds parent Room → Folder → Card, and never removes", () => {
    expect(ids(effectiveWires(graph, onCard("app")))).toEqual(["onApp", "onProj", "onWork"]);
    expect(ids(effectiveWires(graph, onRoom("proj")))).toEqual(["onProj", "onWork"]);
    expect(ids(effectiveWires(graph, onRoom("work")))).toEqual(["onWork"]);
    expect(ids(effectiveWires(graph, onCard("doc")))).toEqual(["onWork"]);
    expect(ids(effectiveWires(graph, onRoom("private")))).toEqual([]);
  });

  it("ends every chain at the top Room, Private included, when the graph has one", () => {
    const top = buildGraph(
      world([wire("onTop", onRoom(KITSHN_ROOM_ID), "alice"), wire("onWork", onRoom("work"), "bob")], {
        rooms: [room(KITSHN_ROOM_ID)],
        cards: [card("secret", "private")],
      }),
    );
    const chain = (target: Parameters<typeof inheritanceChain>[1]) =>
      inheritanceChain(top, target).map((link) => link.targetId);
    expect(chain(onRoom(KITSHN_ROOM_ID))).toEqual(["kitshn"]);
    expect(chain(onRoom("private"))).toEqual(["private", "kitshn"]);
    expect(chain(onRoom("work"))).toEqual(["work", "kitshn"]);
    expect(chain(onRoom("proj"))).toEqual(["proj", "work", "kitshn"]);
    expect(chain(onCard("app"))).toEqual(["app", "proj", "work", "kitshn"]);
    expect(chain(onCard("secret"))).toEqual(["secret", "private", "kitshn"]);
    expect(ids(effectiveWires(top, onCard("secret")))).toEqual(["onTop"]);
    expect(ids(effectiveWires(top, onCard("app")))).toEqual(["onTop", "onWork"]);
    // A part of the map without the top Room, as a non-owner sees it, has no such link.
    const input = world();
    const part = buildGraph({ ...input, rooms: input.rooms.filter((each) => each.id !== KITSHN_ROOM_ID) });
    expect(inheritanceChain(part, onCard("app")).map((link) => link.targetId)).toEqual([
      "app",
      "proj",
      "work",
    ]);
  });

  it("matches an ops entry by name, by namespace or for every op", () => {
    expect(opPatternCovers("card.move", "card.move")).toBe(true);
    expect(opPatternCovers("card.move", "card.delete")).toBe(false);
    expect(opPatternCovers("card.*", "card.delete")).toBe(true);
    expect(opPatternCovers("card.*", "cards.read")).toBe(false);
    expect(opPatternCovers("card.*", "cf-app.deploy")).toBe(false);
    expect(opPatternCovers("*", "exec.run")).toBe(true);
    // A pattern as the op of a requirement: only an entry that is as wide covers it.
    expect(opPatternCovers("card.move", "card.*")).toBe(false);
    expect(opPatternCovers("card.*", "*")).toBe(false);
    expect(opPatternCovers("*", "card.*")).toBe(true);
  });

  it("keeps events apart from ops in an ops entry", () => {
    // An op namespace never covers an event of the same plugin.
    expect(opPatternCovers("github.*", "event:github.pushed")).toBe(false);
    expect(opPatternCovers("event:github.*", "event:github.pushed")).toBe(true);
    expect(opPatternCovers("event:github.pushed", "event:github.pushed")).toBe(true);
    expect(opPatternCovers("event:*", "event:github.pushed")).toBe(true);
    expect(opPatternCovers("*", "event:github.pushed")).toBe(true);
    expect(opPatternCovers("event:github.*", "event:githubx.pushed")).toBe(false);
    expect(opPatternCovers("event:place.*", "event:github.pushed")).toBe(false);
    // An event pattern never covers an op.
    expect(opPatternCovers("event:*", "github.dispatch")).toBe(false);
    expect(opPatternCovers("event:github.*", "github.dispatch")).toBe(false);
  });

  it("keeps the everyone verifier to the built-in everyone Member", () => {
    expect(issuesOf(world([], { members: [leaf("anon", "everyone", "anon")] }))).toEqual(["bad-everyone"]);
    expect(
      issuesOf({
        ...world(),
        members: [...world().members.filter((m) => m.id !== "everyone"), set("everyone")],
      }),
    ).toEqual(["bad-everyone"]);
  });

  it("names the place that runs a card: the place card itself, or its placeId", () => {
    expect(ownerPlace(getCard(graph, C("box")))).toBe("box");
    expect(ownerPlace(getCard(graph, C("app")))).toBe("box");
    expect(ownerPlace(getCard(graph, C("doc")))).toBeNull();
  });

  it("throws on an unknown target", () => {
    expect(() => effectiveWires(graph, onCard("nope"))).toThrow(MissingError);
    expect(() => getCard(graph, C("nope"))).toThrow(MissingError);
  });
});

describe("zone cards", () => {
  it("gives each zone one fixed card id, and a hostname its zones from the longest", () => {
    expect(zoneCardId("Example.COM")).toBe("zone-example_com");
    expect(zoneCardId("a-b.c.com")).not.toBe(zoneCardId("a.b-c.com"));
    expect(zoneCardId("")).toBeNull();
    expect(zoneCardId("bad_name.com")).toBeNull();
    expect(zoneCardId(`${"a".repeat(60)}.com`)).toBeNull();
    expect(zoneCardIdsOf("App.dev.example.com")).toEqual([
      "zone-app_dev_example_com",
      "zone-dev_example_com",
      "zone-example_com",
      "zone-com",
    ]);
  });
});
