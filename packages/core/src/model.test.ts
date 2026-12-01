import { describe, expect, it } from "vitest";
import {
  GraphError,
  MissingError,
  buildGraph,
  effectiveWires,
  getCard,
  isPublic,
  leavesOf,
  validateGraph,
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

  it("rejects a place that is not a place card, and a second admin card", () => {
    expect(issuesOf(world([], { cards: [card("x", "home", { placeId: "doc" })] }))).toContain(
      "place-not-a-place",
    );
    expect(issuesOf(world([], { cards: [card("admin2", "home", { kind: "admin" })] }))).toContain(
      "many-admin-cards",
    );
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
    // The world has no full-control Wire on admin, so Private gets nothing from it.
    expect(ids(effectiveWires(graph, onRoom("private")))).toEqual([]);
  });

  it("gives the Private room and its cards the full-control Wires of admin", () => {
    const owned = buildGraph(
      world(
        [
          wire("own", onCard("admin"), "alice", { level: "control" }),
          wire("homeOwn", onRoom("home"), "team", { level: "control", endsAt: 50 }),
          wire("look", onCard("admin"), "bob"),
          wire("scoped", onCard("admin"), "bob", { level: "control", ops: ["a.x"] }),
          wire("asked", onCard("admin"), "bob", { level: "control", asks: "alice" }),
          wire("mine", onCard("secret"), "ci"),
        ],
        { cards: [card("secret", "private")] },
      ),
    );
    expect(ids(effectiveWires(owned, onRoom("private")))).toEqual(["homeOwn", "own"]);
    expect(ids(effectiveWires(owned, onCard("secret")))).toEqual(["homeOwn", "mine", "own"]);
    expect(ids(effectiveWires(owned, onCard("doc")))).toEqual([]);
    // The admin card in Private keeps each of its Wires once.
    const moved = buildGraph({
      ...world([wire("own", onCard("admin"), "alice", { level: "control" })]),
      cards: [card("admin", "private", { kind: "admin" })],
    });
    expect(ids(effectiveWires(moved, onCard("admin")))).toEqual(["own"]);
  });

  it("makes cards public through a public Room above them", () => {
    const open = buildGraph(
      world([], {
        rooms: [room("pub", null, true), room("pubFolder", "pub")],
        cards: [card("p", "pubFolder")],
      }),
    );
    expect(isPublic(open, onCard("p"))).toBe(true);
    expect(isPublic(open, onCard("doc"))).toBe(false);
    expect(isPublic(open, onRoom("pubFolder"))).toBe(true);
  });

  it("throws on an unknown target", () => {
    expect(() => effectiveWires(graph, onCard("nope"))).toThrow(MissingError);
    expect(() => getCard(graph, C("nope"))).toThrow(MissingError);
  });
});
