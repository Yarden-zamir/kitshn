import {
  buildGraph,
  cardTarget,
  roomTarget,
  EVERYONE_MEMBER_ID,
  type CardId,
  type MemberId,
  type WireId,
} from "@kitshn/core/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AccessMatrix } from "./AccessMatrix.tsx";
import { extraction, roomPlan, sharedWires } from "./batch.ts";
import { demoGraph } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { wireTargetDiff } from "./impact.ts";
import { resolveLens } from "./lenses.ts";
import { memberAccessView, reachedTargets } from "./who-model.ts";

const store = { run: vi.fn(), runBatch: vi.fn(), setNotice: vi.fn(), trackAction: vi.fn() };
const now = Date.now();
const demo = demoGraph(now);
const who = "calendar" as MemberId;
const cards = ["docs" as CardId, "config" as CardId];
const target = cardTarget(cards[0]!);
const app = {
  kind: "leaf",
  id: who,
  name: "Calendar",
  verifier: "oauth",
  externalId: "oauth:fixture",
} as const;
const reads = cards.map(
  (id) =>
    ({
      ...cardTarget(id),
      id: `read-${id}` as WireId,
      who,
      level: "view",
      ops: ["card.read"],
      needsPasskey: false,
      asks: null,
      endsAt: now + 60000,
    }) as const,
);
const ordinary = reads.map((wire) => ({
  ...wire,
  who: "sam" as MemberId,
  id: `sam-${wire.targetId}` as WireId,
}));
const input = { ...demo, members: [...demo.members, app], wires: [...demo.wires, ...reads, ...ordinary] };
const graph = buildGraph(input);

it("reaches what its Wires, its groups and Everyone give, like every Member", () => {
  const open = buildGraph({
    ...input,
    wires: [
      ...input.wires,
      { ...reads[0]!, id: "public-read" as WireId, who: EVERYONE_MEMBER_ID, ops: null, endsAt: null },
    ],
  });
  const lens = resolveLens(
    {
      graph: open,
      now,
      lens: { id: "access", memberId: who },
      overlays: { pendingMoves: false, envAlerts: false },
      override: null,
      recipeNeeds: {},
      levels: new Map(),
      checks: new Map(),
      activity: new Map(),
    },
    null,
  );
  expect(lens.tiles.get(cards[0]!)).toMatchObject({ tier: "view" });
  const room = graph.cards.get(cards[0]!)!.roomId;
  const wire = { ...reads[0]!, ...roomTarget(room) };
  const after = buildGraph({ ...input, wires: [...demo.wires, wire] });
  expect(memberAccessView(after, who, now).rooms).toHaveLength(1);
  expect(reachedTargets(after, who, now)).toHaveLength(1);
  // An app proves no passkey, so such a Wire gives it nothing.
  const keyed = buildGraph({ ...input, wires: [...demo.wires, { ...reads[0]!, needsPasskey: true }] });
  const { diff } = wireTargetDiff(buildGraph(demo), keyed, target, now, true);
  expect(diff.tiers.view.some((chip) => chip.member.id === who)).toBe(false);
});

it("moves with the other Wires into a Room", () => {
  const shared = sharedWires(graph, cards, now).find((group) => group.fields.who === who)!;
  expect(shared.wires).toHaveLength(2);
  const move = extraction(roomPlan(graph, cards, now), "New", true);
  expect(move.wires.map((w) => w.who).sort()).toEqual(["calendar", "sam"]);
});

it("offers the same menu for its Wire as for the one of a person", async () => {
  render(
    <AccessMatrix
      graph={graph}
      snapshot={{
        graph: input,
        pauseMode: "off",
        viewer: "you" as MemberId,
        admin: true,
        layout: EMPTY_LAYOUT,
        recipeNeeds: {},
        cardHealth: {},
        cardAlerts: {},
        siteReleases: {},
      }}
      target={target}
      now={now}
      store={store}
      runCall={vi.fn()}
      dropTier={null}
      highlight={null}
    />,
  );
  const menu = async (name: RegExp) => {
    fireEvent.contextMenu(screen.getByRole("button", { name }));
    const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    fireEvent.keyDown(document, { key: "Escape" });
    return items;
  };
  expect(await menu(/^Calendar/)).toEqual(await menu(/^sam/));
});
