import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { useAccessLosses } from "./access-loss.ts";

type Graph = RoomsSnapshot["graph"];

it("counts what somebody could lose by, and nothing new", async () => {
  const first = await demoRoomsSource({ latencyMs: 0, live: false }).load();
  const now = Date.now();
  let snapshot = first;
  const { result, rerender } = renderHook(() => useAccessLosses({ ...snapshot }, now));
  const next = (change: (graph: Graph) => Partial<Graph>, more: Partial<RoomsSnapshot> = {}) => {
    snapshot = { ...snapshot, ...more, graph: { ...snapshot.graph, ...change(snapshot.graph) } };
    act(() => rerender());
    return result.current;
  };
  const [card] = first.graph.cards;
  const [wire] = first.graph.wires;
  expect(result.current).toBe(0);
  expect(next(({ cards }) => ({ cards: [...cards, { ...card!, id: "new" as never }] }))).toBe(0);
  expect(next(({ wires }) => ({ wires: [...wires, { ...wire!, id: "new" as never }] }))).toBe(0);
  // Another name takes nothing away.
  expect(next(({ cards }) => ({ cards: cards.map((each) => ({ ...each, name: "Other" })) }))).toBe(0);
  expect(next(({ wires }) => ({ wires: wires.filter(({ id }) => id !== wire!.id) }))).toBe(1);
  expect(next(({ wires }) => ({ wires: wires.map((each) => ({ ...each, level: "view" as const })) }))).toBe(
    2,
  );
  const [room] = first.graph.rooms;
  expect(
    next(({ cards }) => ({
      cards: cards.map((each) => (each.id === card!.id ? { ...each, roomId: "elsewhere" as never } : each)),
    })),
  ).toBe(3);
  expect(next(({ rooms }) => ({ rooms: rooms.filter(({ id }) => id !== room!.id) }))).toBe(4);
  expect(next(() => ({}), { viewer: "somebody" as never })).toBe(5);
  expect(next(() => ({}))).toBe(5);
});
