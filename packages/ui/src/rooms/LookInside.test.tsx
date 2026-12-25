import { buildGraph, cardTarget, lookWireId, type CardId, type MemberId } from "@kitshn/core/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { insideOf, LookInside } from "./LookInside.tsx";
import { demoGraph } from "./demo.ts";
import { tierCounts } from "./AccessMatrix.tsx";
import { WireTags } from "./MatrixDiff.tsx";
import { hoistToParentPlan, sharedWires } from "./batch.ts";

const now = Date.now();
const input = demoGraph(now);
const you = "you" as MemberId;
const card = input.cards.find(({ id }) => id === "minecraft")!;
const options = { complete: true };
afterEach(() => vi.unstubAllGlobals());

it("names only what the viewer has to ask for, and nothing once the share is there", () => {
  const graph = buildGraph(input);
  // `games` reaches you through a Wire that asks dana.
  const look = insideOf(graph, you, card, now, options)!;
  expect(look.gate.approverName).toBe("dana");
  // The share of your family shows the use and the logs already.
  expect(look.ops).toEqual(["diagnostics.read", "jobs.list", "jobs.get", "jobs.output", "actions.schedules"]);
  expect(insideOf(graph, you, graph.cards.get("riffle" as CardId)!, now, options)).toBeNull();
  const share = {
    id: "hour",
    targetKind: "card",
    targetId: card.id,
    who: you,
    level: "control",
    ops: look.ops,
    needsPasskey: false,
    asks: null,
    endsAt: now + 1000,
  };
  const open = buildGraph({ ...input, wires: [...input.wires, share as never] });
  expect(insideOf(open, you, card, now, options)).toBeNull();
  expect(insideOf(open, you, card, now + 2000, options)).not.toBeNull();
});

it("asks once for all of it, and only after a tap", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ ok: true, data: { wireId: "w", endsAt: now + 1000, changeId: "1" } }),
  );
  vi.stubGlobal("fetch", fetch);
  const look = insideOf(buildGraph(input), you, card, now, options)!;
  render(<LookInside card={card} look={look} />);
  await screen.findByText("Jobs and problems, for an hour. dana approves.");
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const [url, { body }] = fetch.mock.calls[0]!;
  expect(url).toContain("/op/card.look");
  expect(JSON.parse(body as string)).toEqual({ cardId: "minecraft", ops: look.ops });
});

it("shows as a look at the lowest tier, and goes into no Room", () => {
  const wire = {
    id: lookWireId("request"),
    ...cardTarget(card.id),
    who: you,
    level: "control",
    ops: ["jobs.list", "jobs.output"],
    needsPasskey: false,
    asks: null,
    endsAt: now + 3_600_000,
  } as const;
  const graph = buildGraph({ ...input, wires: [...input.wires, wire] });
  const { container } = render(<WireTags graph={graph} wire={wire} via={null} now={now} />);
  expect(container.textContent).toContain("looks inside");
  expect(container.textContent).not.toContain("ops");
  expect(tierCounts([wire])).toBe("VIEW 1");
  expect(JSON.stringify(hoistToParentPlan(graph, [card.id], now))).not.toContain(wire.id);
  // Taking everything away from a selection takes it too.
  expect(JSON.stringify(sharedWires(graph, [card.id], now))).toContain(wire.id);
});
