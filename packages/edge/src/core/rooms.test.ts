import { describe, expect, it } from "vitest";
import { applyChanges, resolveEdits, summarize, undoTarget } from "./changes.ts";
import { demo } from "./demo.ts";
import { EVERYONE_CIRCLE_ID, OWNER_CIRCLE_ID, type State } from "./model.ts";
import { seed } from "./seed.ts";
import {
  PRIVATE_ROOM_KEY,
  cardBoxInRooms,
  cardLayoutKey,
  deriveRooms,
  roomLayoutKey,
  roomSignature,
  roomsBounds,
} from "./rooms.ts";

function makeDemoState(): State {
  const initial = seed(["owner@example.com"], "example.com");
  const extra = demo();
  return {
    circles: new Map([...initial.circles, ...extra.circles].map((circle) => [circle.id, circle])),
    resources: new Map([...initial.resources, ...extra.resources].map((card) => [card.id, card])),
    places: new Map([...initial.places, ...extra.places]),
    memberships: new Map([...initial.memberships, ...extra.memberships]),
    layout: new Map(),
    shareSettings: new Map(),
    ends: new Map(),
    stacks: new Map(),
    paused: null,
    machines: new Map(),
    actors: new Map([...initial.actors, ...extra.actors].map((actor) => [actor.id, actor])),
  };
}

describe("rooms derivation (K-204, K-518)", () => {
  it("groups cards into Private, single-circle rooms, and combination rooms", () => {
    const base = makeDemoState();
    // Add one combination-room card holding both agents and everyone.
    const comboCard = {
      id: "combo-site",
      kind: "site.static" as const,
      name: "Combo Site",
      addresses: ["combo.example.com"],
      machine: null,
      group: null,
      status: "running" as const,
    };
    const state: State = {
      ...base,
      resources: new Map([...base.resources, [comboCard.id, comboCard]]),
      memberships: new Map([...base.memberships, [comboCard.id, [EVERYONE_CIRCLE_ID, "agents"]]]),
    };

    const rooms = deriveRooms(state);
    expect(rooms[0]?.signature).toBe(PRIVATE_ROOM_KEY);
    expect(rooms[0]?.isPrivate).toBe(true);
    expect(rooms.some((room) => room.signature === OWNER_CIRCLE_ID)).toBe(true);

    const comboSig = roomSignature(["agents", EVERYONE_CIRCLE_ID]);
    const comboRoom = rooms.find((room) => room.signature === comboSig);
    expect(comboRoom).toBeDefined();
    expect(comboRoom?.title).toBe("Agents + Everyone");
    expect(comboRoom?.cardCount).toBe(1);
    expect(comboRoom?.items.some((item) => item.kind === "card" && item.id === "combo-site")).toBe(true);
  });

  it("includes empty circles as single-circle rooms so cards can be dropped into them", () => {
    const base = makeDemoState();
    const emptyCircle = {
      id: "fresh",
      name: "Fresh",
      color: "#6ee7a0",
      level: "view" as const,
      members: [],
      match: "any" as const,
      needsPasskey: false,
      endsAt: null,
      x: 0,
      y: 0,
      r: 200,
    };
    const state: State = {
      ...base,
      circles: new Map([...base.circles, [emptyCircle.id, emptyCircle]]),
    };

    const rooms = deriveRooms(state);
    const freshRoom = rooms.find((room) => room.signature === "fresh");
    expect(freshRoom).toBeDefined();
    expect(freshRoom?.title).toBe("Fresh");
    expect(freshRoom?.cardCount).toBe(0);
    expect(freshRoom?.cols).toBe(2);
  });

  it("honours saved map_layout room coordinates and card spans via layout edits and undo", () => {
    const state = makeDemoState();
    const edits = [
      {
        _tag: "layout" as const,
        id: roomLayoutKey(OWNER_CIRCLE_ID),
        after: { _tag: "room" as const, x: 420, y: 180, cols: 5, rows: 3 },
      },
      {
        _tag: "layout" as const,
        id: cardLayoutKey("kitshn-admin"),
        after: { _tag: "card" as const, col: 1, row: 1, w: 2, h: 2 },
      },
    ];
    const changes = resolveEdits(state, edits);
    expect(changes).toHaveLength(2);
    const next = applyChanges(state, changes);
    expect(summarize(state, next, changes)).toBe("Arranged 2 cards");

    const rooms = deriveRooms(next);
    const ownerRoom = rooms.find((room) => room.signature === OWNER_CIRCLE_ID);
    expect(ownerRoom?.x).toBe(420);
    expect(ownerRoom?.y).toBe(180);
    expect(ownerRoom?.cols).toBe(5);
    expect(ownerRoom?.rows).toBe(3);

    const adminItem = ownerRoom?.items.find((item) => item.kind === "card" && item.id === "kitshn-admin");
    expect(adminItem).toMatchObject({ col: 1, row: 1, w: 2, h: 2 });
    expect(cardBoxInRooms(rooms, "kitshn-admin")).not.toBeNull();
    expect(roomsBounds(rooms)).not.toBeNull();

    // Undo cleanly reverses layout edits.
    const target = undoTarget(
      next,
      [
        {
          id: 1,
          actor: { _tag: "person", email: "owner@example.com" },
          summary: "Arranged",
          changes,
          undoes: null,
        },
      ],
      { _tag: "person", email: "owner@example.com" },
      { revision: 1 },
    );
    expect(target.changes).toHaveLength(2);
  });

  it("groups user stacks inside their room cleanly", () => {
    const base = makeDemoState();
    const state: State = {
      ...base,
      memberships: new Map([...base.memberships, ["ci-times", ["her"]], ["slides", ["her"]]]),
      stacks: new Map([["s1", { id: "s1", name: "Reading", members: ["ci-times", "slides"] }]]),
    };
    const rooms = deriveRooms(state);
    const herRoom = rooms.find((room) => room.signature === "her");
    const stackItem = herRoom?.items.find((item) => item.kind === "stack");
    expect(stackItem?.kind).toBe("stack");
    if (stackItem?.kind === "stack") {
      expect(stackItem.title).toBe("Reading");
      expect(stackItem.members.map((m) => m.id)).toEqual(["ci-times", "slides"]);
    }
  });
});
