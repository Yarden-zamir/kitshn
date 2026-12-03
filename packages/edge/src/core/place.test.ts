import { describe, expect, it } from "vitest";
import { applyChanges, invert, resolveEdits } from "./changes.ts";
import {
  type Circle,
  type Point,
  type Resource,
  type State,
  circlesHolding,
  membershipsFromGeometry,
} from "./model.ts";
import { CARD_BOX, circleForCards, enclosingCircle } from "./place.ts";

/** K-529: "New circle for these" places one new circle around the selected cards and keeps every card's circles. */

const circle = (id: string, x: number, y: number, r: number): Circle => ({
  id,
  name: id,
  color: "#6C5CE7",
  level: "view",
  members: [],
  match: "any",
  needsPasskey: false,
  endsAt: null,
  x,
  y,
  r,
});
const card = (id: string): Resource => ({
  id,
  kind: "file",
  name: id,
  addresses: [],
  status: "running",
  group: null,
  machine: null,
});

function world(
  circles: ReadonlyArray<Circle>,
  places: Record<string, Point>,
  stacks: Record<string, Array<string>> = {},
): State {
  const circleMap = new Map(circles.map((each) => [each.id, each]));
  const placeMap = new Map(Object.entries(places));
  return {
    circles: circleMap,
    resources: new Map(Object.keys(places).map((id) => [id, card(id)])),
    places: placeMap,
    memberships: membershipsFromGeometry(circleMap, placeMap),
    shareSettings: new Map(),
    ends: new Map(),
    stacks: new Map(Object.entries(stacks).map(([id, members]) => [id, { id, name: id, members }])),
    paused: null,
    machines: new Map(),
    actors: new Map(),
  };
}

const template = {
  id: "new",
  name: "New circle",
  color: "#14B8A6",
  level: "view",
  members: [],
  match: "any",
  needsPasskey: false,
  endsAt: null,
} as const;

const overlap = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) < 2 * CARD_BOX.half && Math.abs(a.y - b.y) < CARD_BOX.above + CARD_BOX.below;

/** Applies the edits as the server does, and checks the rule of K-529 for every card of the map. */
function apply(state: State, selected: ReadonlyArray<string>) {
  const plan = circleForCards(state, selected, template);
  if ("refused" in plan) throw new Error(plan.refused);
  const changes = resolveEdits(state, plan.edits);
  const after = applyChanges(state, changes);
  const made = after.circles.get("new");
  if (!made) throw new Error("no new circle");
  // A selected card takes its stack along (K-521).
  const chosen = new Set(selected);
  for (const stack of state.stacks.values())
    if (stack.members.some((id) => chosen.has(id))) for (const id of stack.members) chosen.add(id);
  for (const id of state.places.keys()) {
    const before = circlesHolding(state, id)
      .map((each) => each.id)
      .sort();
    const now = circlesHolding(after, id)
      .map((each) => each.id)
      .filter((each) => each !== "new")
      .sort();
    expect(now, `${id} keeps its circles`).toEqual(before);
    expect(
      circlesHolding(after, id).some((each) => each.id === made.id),
      `${id} is in the new circle only when selected`,
    ).toBe(chosen.has(id));
  }
  return { plan, changes, after, made };
}

describe("New circle for these (K-529)", () => {
  it("draws the smallest circle around the cards and moves nothing when no other card is inside", () => {
    const state = world([circle("her", 0, 0, 600)], {
      a: { x: -100, y: 0 },
      b: { x: 100, y: 0 },
      far: { x: 0, y: 500 },
    });
    const { plan, made } = apply(state, ["a", "b"]);
    expect(plan.moved).toBe(0);
    expect(made).toMatchObject({ x: 0, y: 0, members: [] });
  });

  it("never moves an unselected card and adds only selected cards to the new circle", () => {
    const state = world([circle("her", 0, 0, 800)], {
      a: { x: -200, y: 0 },
      b: { x: 200, y: 0 },
      middle: { x: 0, y: 0 },
    });
    const { plan, after } = apply(state, ["a", "b"]);
    expect(plan.moved).toBe(0);
    expect(after.places.get("middle")).toEqual({ x: 0, y: 0 });
    expect(circlesHolding(after, "middle").map((c) => c.id)).toEqual(["her"]);
  });

  it("adds explicit membership for spread cards without moving any card", () => {
    const others = Object.fromEntries([-500, -350, 350, 500].map((x) => [`o${x}`, { x, y: 0 }]));
    const state = world([circle("her", 0, 0, 1000)], {
      a: { x: -700, y: 0 },
      b: { x: 700, y: 0 },
      ...others,
    });
    const { plan, after } = apply(state, ["a", "b"]);
    expect(plan.moved).toBe(0);
    for (const id of Object.keys(others)) expect(after.places.get(id)).toEqual(state.places.get(id));
  });

  it("never refuses for crowding or far-apart circles under explicit membership (K-204)", () => {
    const crowded = world([circle("small", 0, 0, 150)], {
      a: { x: -60, y: 0 },
      b: { x: 60, y: 0 },
      trapped: { x: 0, y: 60 },
    });
    apply(crowded, ["a", "b"]);
    const farApart = world([circle("left", -2000, 0, 100), circle("right", 2000, 0, 100)], {
      a: { x: -2000, y: 0 },
      b: { x: 2000, y: 0 },
    });
    apply(farApart, ["a", "b"]);
  });

  it("is undone as one change: every moved card goes back and the circle goes", () => {
    const state = world([circle("her", 0, 0, 800)], {
      a: { x: -200, y: 0 },
      b: { x: 200, y: 0 },
      middle: { x: 0, y: 0 },
    });
    const { changes, after } = apply(state, ["a", "b"]);
    const undone = applyChanges(after, invert(changes));
    expect(undone.circles.has("new")).toBe(false);
    expect([...undone.places]).toEqual([...state.places]);
  });

  it("finds the smallest enclosing circle", () => {
    expect(enclosingCircle([{ x: 0, y: 0 }])).toEqual({ x: 0, y: 0, r: 0 });
    expect(
      enclosingCircle([
        { x: -1, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 0.5 },
      ]),
    ).toMatchObject({ x: 0, y: 0, r: 1 });
    const triangle = enclosingCircle([
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 0, y: 3 },
    ]);
    expect(triangle.r).toBeCloseTo(2.5);
  });
});

/** A small seeded random generator (mulberry32), so the property test is the same on every run. */
function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("New circle for these on random maps (K-529)", () => {
  it("keeps every card's circles, holds exactly the selection, and adds no overlap", () => {
    const random = seeded(529);
    const between = (low: number, high: number) => Math.round(low + random() * (high - low));
    let made = 0;
    for (let layout = 0; layout < 300; layout++) {
      const circles = Array.from({ length: between(1, 4) }, (_, i) =>
        circle(`c${i}`, between(-800, 800), between(-800, 800), between(200, 800)),
      );
      const places: Record<string, Point> = {};
      const count = between(3, 9);
      for (let i = 0; i < count; i++) places[`k${i}`] = { x: between(-1000, 1000), y: between(-1000, 1000) };
      const stacks: Record<string, Array<string>> = {};
      if (random() < 0.3) {
        places["k1"] = places["k0"] as Point;
        stacks["st"] = ["k0", "k1"];
      }
      const state = world(circles, places, stacks);
      const selected = Object.keys(places).filter(() => random() < 0.4);
      if (selected.length < 2) continue;
      const plan = circleForCards(state, selected, template);
      if ("refused" in plan) continue;
      made++;
      const { after } = apply(state, selected);
      const stackOf = (id: string) => (stacks["st"]?.includes(id) ? "st" : id);
      const names = Object.keys(places);
      for (const one of names)
        for (const other of names) {
          if (one >= other || stackOf(one) === stackOf(other)) continue;
          if (overlap(places[one] as Point, places[other] as Point)) continue;
          expect(
            overlap(after.places.get(one) as Point, after.places.get(other) as Point),
            `layout ${layout}: ${one} and ${other}`,
          ).toBe(false);
        }
    }
    // Most layouts make a circle, so the checks above ran on real plans.
    expect(made).toBeGreaterThan(100);
  });
});
