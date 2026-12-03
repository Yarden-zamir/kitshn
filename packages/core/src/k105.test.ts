import { describe, expect, it } from "vitest";
import { checkK105 } from "./k105.ts";
import { buildGraph, type GraphInput, type Wire } from "./model.ts";
import { onCard, onRoom, wire, world } from "./testkit.ts";

const check = (wires: readonly Wire[], input: GraphInput = world(wires)) => checkK105(buildGraph(input), 0);

describe("checkK105", () => {
  it("passes on a permanent control Wire of a person, also through a set or a Room", () => {
    expect(check([wire("w", onCard("admin"), "alice", { level: "control" })])).toEqual({
      ok: true,
      owners: ["alice"],
    });
    expect(check([wire("w", onRoom("home"), "team", { level: "control", needsPasskey: true })])).toEqual({
      ok: true,
      owners: ["alice", "bob"],
    });
  });

  it("does not count timed, ops-scoped, asks, token or below-control Wires", () => {
    const fails = [
      wire("timed", onCard("admin"), "alice", { level: "control", endsAt: 1_000 }),
      wire("ops", onCard("admin"), "alice", { level: "control", ops: ["member.set"] }),
      wire("asks", onCard("admin"), "alice", { level: "control", asks: "bob" }),
      wire("token", onCard("admin"), "ci", { level: "control" }),
      wire("use", onCard("admin"), "alice", { level: "use" }),
    ];
    for (const failing of fails)
      expect(check([failing])).toEqual({ ok: false, reason: "no-permanent-owner" });
    expect(check(fails)).toEqual({ ok: false, reason: "no-permanent-owner" });
  });

  it("fails without an admin card", () => {
    const input = world();
    expect(check([], { ...input, cards: input.cards.filter((card) => card.kind !== "admin") })).toEqual({
      ok: false,
      reason: "no-admin-card",
    });
  });
});
