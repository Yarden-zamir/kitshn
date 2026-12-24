import { buildGraph } from "@kitshn/core";
import { expect, it } from "vitest";
import { onRoom, wire, world } from "../../../core/src/testkit.ts";
import { grantChanges } from "./MatrixDiff.tsx";
import { tierDiff } from "./impact.ts";
import { conditions } from "./sharing.ts";

it("says on the map who never approves their own request, and when that changes", () => {
  const graph = buildGraph(world());
  const share = (self?: false) =>
    wire("ask", onRoom("home"), "alice", { asks: "bob", ...(self === false && { self }) });
  expect(conditions(graph, share(false))).toContain("Approval by bob, never for their own request");
  expect(conditions(graph, share())).not.toContain("never");
  expect(grantChanges(graph, share(), share(false))).toEqual(["never for their own request now"]);
  expect(grantChanges(graph, share(false), share())).toEqual(["also for their own request now"]);
});

it("shows a change of only this choice, as less or more access", () => {
  const graph = (self?: false) =>
    buildGraph(
      world([wire("ask", onRoom("home"), "alice", { asks: "bob", ...(self === false && { self }) })]),
    );
  const [yes, no] = [graph(), graph(false)];
  const cards = [...yes.cards.values()].filter((card) => card.roomId === "home");
  const tones = (before: typeof yes, after: typeof yes) =>
    tierDiff(before, after, cards, 0).tiers.view.map(({ tone }) => tone);
  expect(tones(yes, no)).toEqual(["narrower"]);
  expect(tones(no, yes)).toEqual(["wider"]);
  expect(tones(no, no)).toEqual(["same"]);
});
