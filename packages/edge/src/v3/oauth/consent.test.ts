import { buildGraph, DAY_MS, MAX_SHARED_CARDS, type Wire } from "@kitshn/core";
import { M, world, onCard, wire } from "../../../../core/src/testkit.ts";
import { expect, it } from "vitest";
import { consentCards, stageRead } from "./consent.ts";

const now = 100;
const request = { initiatorId: M("alice") };
const owner = wire("owner", onCard("doc"), "alice", { level: "control" });
const other = wire("other", onCard("app"), "alice", { level: "control", endsAt: now + DAY_MS });
const graphWith = (...wires: Wire[]) => buildGraph(world(wires));
const graph = graphWith(owner, other);
const input = { cardIds: ["doc", "app"], duration: "1d" };
it("shows only shareable Cards and the durations supported by the grantor", () => {
  expect(consentCards(graph, M("alice"), now)).toEqual([
    expect.objectContaining({ cardId: "app", durations: ["1h", "1d"] }),
    expect.objectContaining({ cardId: "doc", durations: ["1h", "1d", "7d"] }),
  ]);
  expect(consentCards(graph, M("bob"), now)).toEqual([]);
  expect(consentCards(graph, M("unknown"), now)).toEqual([]);
  expect(
    consentCards(graphWith({ ...owner, needsPasskey: true }, { ...other, asks: M("bob") }), M("alice"), now),
  ).toEqual([]);
});
it("stages a fixed expiry only for the initiating person and rechecks the whole selection", () => {
  const approve = (g = graph, person = M("alice"), time = now) => stageRead(g, request, person, input, time);
  expect(approve()).toEqual({ grantorId: "alice", cardIds: ["app", "doc"], expiresAt: now + DAY_MS });
  expect(input.cardIds).toEqual(["doc", "app"]);
  expect(approve(graphWith(owner))).toBeNull();
  expect(approve(graphWith(owner, { ...other, needsPasskey: true }))).toBeNull();
  expect(approve(graph, M("alice"), now + 1)).toBeNull();
  expect(approve(graph, M("bob"))).toBeNull();
  expect(approve(graph, M("alice"), Number.MAX_SAFE_INTEGER)).toBeNull();
});
it("rejects empty, repeated, unknown, overlong or expanded selections", () => {
  for (const invalid of [
    null,
    {},
    { ...input, expiresAt: now + DAY_MS },
    { ...input, duration: "7d" },
    { ...input, duration: "forever" },
    { ...input, ops: ["card.read"] },
    ...[
      [],
      ["doc", "doc"],
      ["doc", "missing"],
      Array.from({ length: MAX_SHARED_CARDS + 1 }, (_, i) => "d" + i),
    ].map((cardIds) => ({ ...input, cardIds })),
  ])
    expect(stageRead(graph, request, M("alice"), invalid, now)).toBeNull();
});

it("never offers a duration for invalid or overflowing timestamps", () => {
  for (const time of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    expect(consentCards(graph, M("alice"), time)).toEqual([]);
});
