import { buildGraph, type CardId, type MemberId } from "@kitshn/core/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { insideOf, LookInside } from "./LookInside.tsx";
import { demoGraph } from "./demo.ts";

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
