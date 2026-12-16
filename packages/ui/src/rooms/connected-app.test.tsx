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
import {
  grantAll,
  extraction,
  hoistable,
  hoistCalls,
  hoistToParentPlan,
  roomPlan,
  sharedWires,
} from "./batch.ts";
import { demoGraph } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { wireTargetDiff } from "./impact.ts";
import { resolveLens } from "./lenses.ts";
import { isLit, sumWires } from "./model.ts";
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

it("shows only the app's timed, scoped read even when Everyone can also view the card", () => {
  const publicGraph = buildGraph({
    ...input,
    wires: [
      ...input.wires,
      { ...reads[0]!, id: "public-read" as WireId, who: EVERYONE_MEMBER_ID, ops: null, endsAt: null },
    ],
  });
  const lens = resolveLens(
    {
      graph: publicGraph,
      now,
      lens: { id: "access", memberId: who },
      overlays: { pendingMoves: false, envAlerts: false },
      override: null,
      recipeNeeds: {},
      cardHealth: {},
      checks: new Map(),
      activity: new Map(),
    },
    null,
  );
  expect(lens.tiles.get(cards[0]!)).toMatchObject({ tier: "view", pips: ["timed", "ops"] });
});

it("keeps shared app Wires available for revoke only", async () => {
  const room = graph.cards.get(cards[0]!)!.roomId;
  const shared = sharedWires(graph, cards, now).find((group) => group.fields.who === who)!;
  expect(shared.wires).toHaveLength(2);
  expect(await grantAll(store, graph, cards, shared.fields)).toBe(false);
  expect(store.trackAction).not.toHaveBeenCalled();
  expect(hoistCalls(graph, room, shared)).toEqual([]);
  expect(hoistable(graph, room, now).some((group) => group.fields.who === who)).toBe(false);
  const plan = hoistToParentPlan(graph, cards, now);
  expect(plan.kind === "ready" && plan.items.map((item) => item.fields.who)).toEqual(["sam"]);
  const move = extraction(roomPlan(graph, cards, now), "New", true);
  expect(move.wires.map((w) => w.who)).toEqual(["sam"]);
  expect(move.promoteWireIds).not.toContain(reads[0]!.id);
});

it.each([false, true])("counts only managed card reads in impact and Who (byLeaf %s)", (byLeaf) => {
  for (const patch of [
    {},
    { ops: null },
    { endsAt: now },
    { level: "control" as const },
    { needsPasskey: true },
  ]) {
    const wire = { ...reads[0]!, ...patch };
    const after = buildGraph({ ...input, wires: [...demo.wires, wire] });
    const { diff } = wireTargetDiff(buildGraph(demo), after, target, now, byLeaf);
    const expected = Object.keys(patch).length === 0 ? 1 : 0;
    expect(
      Object.values(diff.tiers)
        .flat()
        .filter((chip) => chip.member.id === who),
    ).toHaveLength(expected);
    expect(memberAccessView(after, who, now).rooms).toHaveLength(expected);
    expect(reachedTargets(after, who, now)).toHaveLength(expected);
  }
});

it("ignores app Wires on Rooms and never copies them into a Room sum", () => {
  const room = graph.cards.get(cards[0]!)!.roomId;
  const wire = { ...reads[0]!, ...roomTarget(room) };
  const after = buildGraph({ ...input, wires: [...demo.wires, wire] });
  expect(memberAccessView(after, who, now)).toEqual({ global: [], rooms: [] });
  expect(sumWires(after, room, room, now).some((fields) => fields.who === who)).toBe(false);
  for (const byLeaf of [false, true]) {
    const { diff } = wireTargetDiff(buildGraph(demo), after, target, now, byLeaf);
    expect(diff.tiers.view.some((chip) => chip.member.id === who)).toBe(false);
  }
});

it("lights a card only while its sole managed read is active", () => {
  const only = buildGraph({ ...input, wires: reads });
  expect(isLit(only, cards[0]!, now)).toBe(true);
  expect(isLit(only, cards[0]!, reads[0]!.endsAt)).toBe(false);
});

it("opens revoke without offering drag, hoist or tier changes", async () => {
  const runCall = vi.fn().mockResolvedValue({ ok: true, value: {} });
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
      runCall={runCall}
      dropTier={null}
      highlight={null}
    />,
  );
  const chip = screen.getByRole("button", { name: /^Calendar/ });
  expect(chip.getAttribute("aria-roledescription")).toBeNull();
  expect(screen.queryByRole("button", { name: /Hoist Calendar/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Hoist sam/ })).toBeTruthy();
  fireEvent.contextMenu(chip);
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Delete Wire"]);
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(chip);
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(runCall).toHaveBeenCalledWith({ name: "wire.delete", input: { wireId: reads[0]!.id } });
});
