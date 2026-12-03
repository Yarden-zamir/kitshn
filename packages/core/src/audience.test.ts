import { describe, expect, it } from "vitest";
import { effectiveAudience } from "./audience.ts";
import { buildGraph } from "./model.ts";
import { card, onCard, onRoom, room, set, wire, world } from "./testkit.ts";

const leavesIn = (audience: ReturnType<typeof effectiveAudience>) =>
  audience.grants.map((g) => g.leafId).sort();

describe("effectiveAudience", () => {
  it("expands each Wire to its leaves and names the source", () => {
    const graph = buildGraph(world([wire("w", onRoom("work"), "team", { level: "use" })]));
    const audience = effectiveAudience(graph, onCard("app"), 0);
    expect(leavesIn(audience)).toEqual(["alice", "bob"]);
    expect(audience.grants[0]).toMatchObject({
      level: "use",
      verifier: "person",
      source: { wireId: "w", who: "team", on: { targetKind: "room", targetId: "work" } },
    });
    expect(audience.publicView).toBe(false);
  });

  it("drops a timed Wire at its end", () => {
    const graph = buildGraph(world([wire("w", onCard("doc"), "alice", { endsAt: 100 })]));
    expect(effectiveAudience(graph, onCard("doc"), 99).grants).toHaveLength(1);
    expect(effectiveAudience(graph, onCard("doc"), 100).grants).toHaveLength(0);
  });

  it("gives tokens, repos and places nothing from a passkey Wire", () => {
    const graph = buildGraph(
      world([wire("w", onCard("doc"), "all", { needsPasskey: true })], {
        members: [set("all", "alice", "ci", "gh", "box")],
      }),
    );
    expect(leavesIn(effectiveAudience(graph, onCard("doc"), 0))).toEqual(["alice"]);
  });

  it("reports public view from any Room above", () => {
    const graph = buildGraph(world([], { rooms: [room("pub", null, true)], cards: [card("p", "pub")] }));
    expect(effectiveAudience(graph, onCard("p"), 0).publicView).toBe(true);
  });
});
