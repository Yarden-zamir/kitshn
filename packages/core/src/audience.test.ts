import { describe, expect, it } from "vitest";
import { effectiveAudience, everyoneViews, hasFullControl } from "./audience.ts";
import { buildGraph } from "./build.ts";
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
    expect(everyoneViews(audience)).toBe(false);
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

  it("lets everyone view through a full-level everyone Wire on any Room above, but not a scoped one", () => {
    const graph = buildGraph(
      world(
        [wire("pub", onRoom("pub"), "everyone"), wire("ops", onCard("doc"), "everyone", { ops: ["a.x"] })],
        {
          rooms: [room("pub"), room("pubFolder", "pub")],
          cards: [card("p", "pubFolder")],
        },
      ),
    );
    expect(everyoneViews(effectiveAudience(graph, onCard("p"), 0))).toBe(true);
    expect(everyoneViews(effectiveAudience(graph, onRoom("pubFolder"), 0))).toBe(true);
    expect(everyoneViews(effectiveAudience(graph, onCard("doc"), 0))).toBe(false);
  });
});

describe("hasFullControl", () => {
  it("counts only a control grant with no op list: an op-scoped control Wire is no full control", () => {
    const graph = buildGraph(
      world([
        wire("full", onCard("app"), "alice", { level: "control" }),
        wire("scoped", onCard("app"), "bob", { level: "control", ops: ["secrets.read.API_KEY"] }),
        wire("use", onCard("app"), "ci", { level: "use" }),
      ]),
    );
    const full = effectiveAudience(graph, onCard("app"), 0)
      .grants.filter(hasFullControl)
      .map((grant) => grant.leafId);
    expect(full).toEqual(["alice"]);
  });
});
