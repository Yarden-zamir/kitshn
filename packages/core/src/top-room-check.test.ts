import { describe, expect, it } from "vitest";
import { KITSHN_ROOM_ID, type GraphInput, type Wire } from "./model.ts";
import { compareExports, isReady, renderReport, type StateExport } from "./top-room-check.ts";
import { card, onCard, onRoom, room, set, wire, world } from "./testkit.ts";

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

// alice owns admin with a passkey; the agents set (the token ci) manages through admin; bob views `work`.
const more = {
  rooms: [room(KITSHN_ROOM_ID)],
  cards: [card("secret", "private")],
  members: [set("agents", "ci")],
};
const beforeWires = [
  wire("own", onCard("admin"), "alice", { level: "control", needsPasskey: true }),
  wire("agents", onCard("admin"), "agents", { level: "control" }),
  wire("bob", onRoom("work"), "bob"),
];
const before = exportOf(world(beforeWires, more));
const topWires = [
  wire("top-own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", needsPasskey: true }),
  wire("top-agents", onRoom(KITSHN_ROOM_ID), "agents", { level: "control", ops: ["*"] }),
];
const after = exportOf(world([...beforeWires, ...topWires], more));

describe("top-room-check", () => {
  it("shows that only the owner gains card reach, and that the rule without the admin path keeps the owner", () => {
    const report = compareExports(before, after, 0);
    expect(report.owners).toEqual(["person:alice"]);
    // Every card but admin, which alice held, gains alice with a passkey. Nothing else changes in Access.
    expect(report.access.map((change) => change.cardId).sort()).toEqual(["app", "box", "doc", "secret"]);
    for (const change of report.access) {
      expect(change.lost).toEqual([]);
      expect(change.bypass).toBeNull();
      expect(change.gained.map((entry) => [entry.leafId, entry.needsPasskey])).toEqual([["alice", true]]);
    }
    const callers = (changes: typeof report.verdicts) => [
      ...new Set(changes.map((change) => change.check.caller)),
    ];
    // The Wires on the top Room change no verdict of today's rule: the admin path gave all of it before.
    expect(report.verdicts).toEqual([]);
    // Without the admin path, alice and bob keep every verdict. The agents keep every op and lose only the full
    // level, which `ops: ["*"]` never gives.
    expect(callers(report.withoutAdmin)).toEqual(["ci"]);
    expect(report.withoutAdmin.every((change) => change.check.op === null && change.to === "refuse")).toBe(
      true,
    );
    expect(report.losses).toEqual([]);
    expect(isReady(report)).toBe(true);
    expect(renderReport(report, after)).toContain("Ready: person:alice hold the Room kitshn.");
  });

  it("is not ready while a Member with a Wire on admin has none on the top Room", () => {
    // bob also manages through admin, and the owner forgot to copy that Wire to the top Room.
    const bobAdmin = wire("bob-admin", onCard("admin"), "bob", { level: "control", needsPasskey: true });
    const forgot = exportOf(world([...beforeWires, ...topWires, bobAdmin], more));
    const report = compareExports(exportOf(world([...beforeWires, bobAdmin], more)), forgot, 0);
    expect(report.owners).toEqual(["person:alice"]);
    expect(new Set(report.losses.map((change) => change.check.caller))).toEqual(new Set(["bob"]));
    expect(report.losses.every((change) => change.check.op !== null && change.check.passkey)).toBe(true);
    expect(isReady(report)).toBe(false);
    expect(renderReport(report, forgot)).toContain("Not ready: without the admin path");
    expect(renderReport(report, forgot)).not.toContain("Ready:");
  });

  it("is not ready, and shows the lockout, while the top Room holds no owner Wire", () => {
    const report = compareExports(before, before, 0);
    expect(report.owners).toEqual([]);
    expect(report.access).toEqual([]);
    expect(report.verdicts).toEqual([]);
    expect(
      report.withoutAdmin.some((change) => change.check.caller === "alice" && change.to === "refuse"),
    ).toBe(true);
    // An ops, asks or timed Wire does not make it ready (K-105).
    for (const options of [{ ops: ["*"] }, { asks: "bob" }, { endsAt: 10 }]) {
      const weak = wire("weak", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", ...options });
      expect(compareExports(before, exportOf(world([...beforeWires, weak], more)), 0).owners).toEqual([]);
    }
  });

  it("refuses an export that is not of an owner", () => {
    expect(() => compareExports({ ...before, admin: false }, after, 0)).toThrow("not of an owner");
  });
});
