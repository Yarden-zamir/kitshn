import { describe, expect, it } from "vitest";
import { KITSHN_ROOM_ID, type GraphInput, type Wire } from "./model.ts";
import { compareExports, isReady, renderReport, type StateExport } from "./top-room-check.ts";
import { card, onCard, onRoom, set, wire, world } from "./testkit.ts";

/** A graph input in the shape of `kitshn state --json`. */
function exportOf(input: GraphInput): StateExport {
  const wiresOn = (kind: Wire["targetKind"], id: string) =>
    input.wires.filter((each) => each.targetKind === kind && each.targetId === id);
  return {
    admin: true,
    rooms: input.rooms.map((each) => ({ ...each, wires: wiresOn("room", each.id) })),
    cards: input.cards.map((each) => ({ ...each, title: each.id, wires: wiresOn("card", each.id) })),
    members: input.members.map((member) =>
      member.kind === "leaf" ? { ...member, memberIds: [] } : { ...member, verifier: null, externalId: null },
    ),
  };
}

// An export from before the old admin card is deleted: alice owns the top Room with a passkey, the agents set (the
// token ci) manages through `ops: ["*"]`, bob views `work`, and the old admin card still holds its full Wires.
const more = {
  cards: [card("secret", "private"), card("old-admin", "home", { kind: "admin" })],
  members: [set("agents", "ci")],
};
const topWires = [
  wire("top-own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", needsPasskey: true }),
  wire("top-agents", onRoom(KITSHN_ROOM_ID), "agents", { level: "control", ops: ["*"] }),
  wire("bob", onRoom("work"), "bob"),
];
const oldWires = [wire("agents", onCard("old-admin"), "agents", { level: "control" })];
const before = exportOf(world([...topWires, ...oldWires], more));
const after = exportOf(world(topWires, { ...more, cards: [card("secret", "private")] }));

describe("top-room-check", () => {
  it("shows no change when the old admin card goes, and names the card", () => {
    const report = compareExports(before, after, 0);
    expect(report.owners).toEqual(["person:alice"]);
    expect(report.access).toEqual([]);
    expect(report.verdicts).toEqual([]);
    expect(report.onlyBefore).toEqual(["card:old-admin"]);
    expect(report.onlyAfter).toEqual([]);
    expect(isReady(report)).toBe(true);
    const text = renderReport(report, after);
    expect(text).toContain("Rule verdicts, first export → second export: no change");
    expect(text).toContain("  - card:old-admin");
    expect(text).toContain("Ready: person:alice hold the Room kitshn.");
  });

  it("shows each verdict that a lost Wire changes", () => {
    // The Wire of the agents on the top Room is gone in the second export.
    const lost = exportOf(
      world(
        topWires.filter((each) => each.id !== "top-agents"),
        more,
      ),
    );
    const report = compareExports(before, lost, 0);
    expect(new Set(report.verdicts.map((change) => change.check.caller))).toEqual(new Set(["ci"]));
    expect(report.verdicts.every((change) => change.from === "run" && change.to === "refuse")).toBe(true);
    expect(report.verdicts.some((change) => change.check.op === "card.move")).toBe(true);
    expect(isReady(report)).toBe(false);
    expect(renderReport(report, lost)).toContain("Not ready:");
  });

  it("is not ready while the top Room holds no owner Wire", () => {
    const none = exportOf(world(oldWires, more));
    const report = compareExports(none, none, 0);
    expect(report.owners).toEqual([]);
    expect(isReady(report)).toBe(false);
    expect(renderReport(report, none)).toContain("Not ready: no person holds");
    // An ops, asks or timed Wire does not make it ready (K-105).
    for (const options of [{ ops: ["*"] }, { asks: "bob" }, { endsAt: 10 }]) {
      const weak = wire("weak", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", ...options });
      expect(compareExports(none, exportOf(world([...oldWires, weak], more)), 0).owners).toEqual([]);
    }
  });

  it("refuses an export that is not of an owner", () => {
    expect(() => compareExports({ ...before, admin: false }, after, 0)).toThrow("not of an owner");
  });
});
