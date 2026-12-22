import { describe, expect, it } from "vitest";
import { checkK105 } from "./k105.ts";
import { buildGraph } from "./build.ts";
import { KITSHN_ROOM_ID, type GraphInput, type Member, type Wire } from "./model.ts";
import { onRoom, wire, world } from "./testkit.ts";

const check = (wires: readonly Wire[], input: GraphInput = world(wires)) => checkK105(buildGraph(input), 0);

describe("checkK105", () => {
  it("passes on a permanent control Wire of a person, also through a set", () => {
    expect(check([wire("w", onRoom(KITSHN_ROOM_ID), "alice", { level: "control" })])).toEqual({
      ok: true,
      owners: ["alice"],
    });
    expect(
      check([wire("w", onRoom(KITSHN_ROOM_ID), "team", { level: "control", needsPasskey: true })]),
    ).toEqual({
      ok: true,
      owners: ["alice", "bob"],
    });
  });

  it("does not count a guest, who leaves with their last share", () => {
    const wires = [wire("w", onRoom(KITSHN_ROOM_ID), "dana", { level: "control" })];
    const input = world(wires);
    const dana = {
      id: "dana",
      kind: "leaf",
      name: "dana",
      verifier: "person",
      externalId: "dana@example.com",
    };
    const members = (guest: object) => [...input.members, { ...dana, ...guest } as Member];
    expect(check(wires, { ...input, members: members({}) })).toEqual({ ok: true, owners: ["dana"] });
    expect(check(wires, { ...input, members: members({ guest: true }) })).toEqual({
      ok: false,
      reason: "no-permanent-owner",
    });
  });

  it("does not count timed, ops-scoped, asks, token or below-control Wires", () => {
    const fails = [
      wire("timed", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", endsAt: 1_000 }),
      wire("ops", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", ops: ["member.set"] }),
      wire("asks", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", asks: "bob" }),
      wire("token", onRoom(KITSHN_ROOM_ID), "ci", { level: "control" }),
      wire("use", onRoom(KITSHN_ROOM_ID), "alice", { level: "use" }),
    ];
    for (const failing of fails)
      expect(check([failing])).toEqual({ ok: false, reason: "no-permanent-owner" });
    expect(check(fails)).toEqual({ ok: false, reason: "no-permanent-owner" });
  });

  it("does not count a Wire on another Room or card: only the top Room reaches everything", () => {
    expect(check([wire("w", onRoom("home"), "alice", { level: "control" })])).toEqual({
      ok: false,
      reason: "no-permanent-owner",
    });
  });

  it("fails without the top Room", () => {
    const input = world();
    expect(check([], { ...input, rooms: input.rooms.filter((room) => room.id !== KITSHN_ROOM_ID) })).toEqual({
      ok: false,
      reason: "no-top-room",
    });
  });
});
