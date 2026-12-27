import { APP_DAYS, buildGraph, type Wire } from "@kitshn/core";
import { expect, it } from "vitest";
import { C, leaf, M, onCard, onRoom, wire, world } from "../../../../core/src/testkit.ts";
import { appWires, DAY_MS, everyoneSees, mayGive, offeredCards } from "./consent.ts";

const NOW = 1_000_000;
const graphOf = (...wires: Wire[]) =>
  buildGraph(world(wires, { members: [{ ...leaf("visitor", "person"), guest: true }] }));
const top = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
const cards = (graph: ReturnType<typeof graphOf>, who: string, several = false) =>
  offeredCards(graph, M(who), NOW, () => several);

it("makes ordinary Wires of a choice, each with the same end", () => {
  const choice = { cardIds: [C("doc")], mode: "ask", endsAt: 9 } as const;
  const wires = appWires(choice, M("alice"));
  expect(wires).toEqual([
    { ...onCard("doc"), level: "view", ops: null, asks: null, needsPasskey: false, endsAt: 9 },
    { ...onCard("doc"), level: "control", ops: ["wire.set"], asks: "alice", needsPasskey: false, endsAt: 9 },
  ]);
  expect(appWires({ ...choice, mode: "see" }, M("alice"))).toEqual(wires.slice(0, 1));
  expect(mayGive(graphOf(top), M("alice"), wires, false, NOW)).toBe("yes");
  expect(mayGive(graphOf(top), M("bob"), wires, false, NOW)).toBe("no");
});

it("offers what a person holds, for as long as they hold it", () => {
  const doc = (more: object) =>
    graphOf(top, wire("bob", onCard("doc"), "bob", { level: "control", ...more }));
  const daysOf = (more: object) => cards(doc(more), "bob").map(({ days }) => days);
  expect(daysOf({})).toEqual([{ see: APP_DAYS, ask: APP_DAYS }]);
  expect(daysOf({ endsAt: NOW + 8 * DAY_MS })).toEqual([{ see: [1, 7], ask: [1, 7] }]);
  // Only an operation, only a look, or nothing: there is nothing to give on.
  expect(daysOf({ ops: ["jobs.list"] })).toEqual([]);
  expect(daysOf({ level: "view" })).toEqual([]);
  expect(cards(doc({}), "ci")).toEqual([]);
  expect(cards(doc({ needsPasskey: true }), "bob")).toMatchObject([{ others: false }]);
});

it("names a card on which others decide, and offers no choice for it", () => {
  const asks = graphOf(top, wire("bob", onCard("doc"), "bob", { level: "control", asks: M("alice") }));
  const none = { days: { see: [], ask: [] }, others: true };
  expect(cards(asks, "bob")).toMatchObject([{ cardId: "doc", ...none }]);
  // Combined approvals: the ordinary rule does not see such a Wire at all.
  expect(cards(graphOf(top), "bob", true).every((card) => card.others && card.days.see.length === 0)).toBe(
    true,
  );
  // Whoever can also give it alone just chooses it.
  expect(cards(graphOf(top), "alice", true).every((card) => !card.others)).toBe(true);
});

it("never lets an app ask a guest, who decides nothing for others", () => {
  const graph = graphOf(top, wire("visitor", onCard("doc"), "visitor", { level: "control" }));
  expect(cards(graph, "visitor")).toMatchObject([{ days: { see: APP_DAYS, ask: [] } }]);
});

it("counts the cards that every app sees", () => {
  expect(everyoneSees(graphOf(top), NOW)).toBe(0);
  expect(everyoneSees(graphOf(top, wire("all", onCard("doc"), "everyone", { level: "view" })), NOW)).toBe(1);
});
