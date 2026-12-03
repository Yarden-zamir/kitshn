import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  EVERYONE_CIRCLE_ID,
  OWNER_CIRCLE_ID,
  membershipsFromGeometry,
  type Resource,
  type State,
} from "../../core/model.ts";
import { seed } from "../../core/seed.ts";
import { planImport, roomIdOf } from "./import.ts";

const NOW = 1_000;

const page: Resource = {
  id: "notes",
  kind: "page",
  name: "Notes",
  addresses: ["pages.example.com/notes", "pages.example.com/n"],
  status: "running",
  group: null,
  machine: null,
};

/** The v2 seed (Owner at x 0, Everyone at x 760) with one page that sits inside Owner only. */
function v2State(memberships?: State["memberships"]): State {
  const initial = seed(["owner@example.com"], "kit.example.com");
  const circles = new Map(initial.circles.map((circle) => [circle.id, circle]));
  const places = new Map([...initial.places, [page.id, { x: 0, y: 0 }]]);
  return {
    circles,
    resources: new Map([...initial.resources, page].map((resource) => [resource.id, resource])),
    places,
    memberships: memberships ?? membershipsFromGeometry(circles, places),
    shareSettings: new Map(),
    ends: new Map(),
    stacks: new Map(),
    paused: null,
    machines: new Map(),
    actors: new Map(initial.actors.map((actor) => [actor.id, actor])),
  };
}

const cardOf = (state: State) => planImport(state, [], [], NOW).cards.find((card) => card.id === page.id);
const pageWires = (state: State) =>
  planImport(state, [], [], NOW)
    .wires.filter((wire) => wire.targetId === page.id)
    .map((wire) => wire.who);

describe("planImport", () => {
  it("shares a card by the geometry of `places` when the v2 database has no `memberships`", () => {
    // Owner gives `control`, above the top level of a page, so the page stays in Private with a card Wire.
    expect(cardOf(v2State())).toMatchObject({ roomId: PRIVATE_ROOM_ID, public: false });
    expect(pageWires(v2State())).toEqual([roomIdOf(OWNER_CIRCLE_ID)]);
  });

  it("shares a card by its v2 `memberships`, not by a stale position", () => {
    const everyone = v2State(new Map([[page.id, [EVERYONE_CIRCLE_ID]]]));
    expect(cardOf(everyone)).toMatchObject({ roomId: roomIdOf(EVERYONE_CIRCLE_ID) });
    expect(pageWires(everyone)).toEqual([]);
    // A card with no membership row is in no circle, wherever it sits.
    expect(cardOf(v2State(new Map()))).toMatchObject({ roomId: PRIVATE_ROOM_ID, public: false });
    expect(pageWires(v2State(new Map()))).toEqual([]);
  });

  it("writes the title, status and first address of a v2 resource on the card body", () => {
    expect(cardOf(v2State())?.body).toMatchObject({
      name: "Notes",
      title: "Notes",
      status: "online",
      address: "pages.example.com/notes",
    });
    const stopped = v2State();
    const resources = new Map(stopped.resources).set(page.id, { ...page, status: "stopped", addresses: [] });
    const body = cardOf({ ...stopped, resources })?.body as Record<string, unknown>;
    expect(body["status"]).toBe("stopped");
    expect(body).not.toHaveProperty("address");
  });
});
