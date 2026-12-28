// `?demo=view`: the demo map with a card that brings a view, for scripts/card-view.ts. Its page is examples/views/machines.
import {
  buildGraph,
  cardView,
  PLACE_EDGE_ID,
  VIEW_MEMBER_PREFIX,
  viewMemberId,
  viewReads,
  type CardId,
  type GraphInput,
  type RoomId,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import type { RoomsSnapshot, RoomsSource } from "./source.ts";

export const VIEW_CARD = "machine-table" as CardId;

export function viewDemoGraph(now: number): GraphInput {
  const graph = demoGraph(now);
  const config = (value: object) => ({ version: 1, config: value as never, grantedBy: null });
  const reads = (id: string, room: string): Wire => ({
    id: id as WireId,
    targetKind: "room",
    targetId: room as RoomId,
    who: viewMemberId(VIEW_CARD),
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  return {
    ...graph,
    cards: [
      ...graph.cards,
      {
        id: VIEW_CARD,
        placeId: PLACE_EDGE_ID,
        roomId: "office" as RoomId,
        name: "",
        icon: null,
        notes: "",
        links: [],
        tags: [],
        capabilities: {
          workload: config({ driver: "site", status: "online", address: "machines.example.com" }),
          view: config({ name: "Machine table" }),
        },
      },
    ],
    members: [
      ...graph.members,
      {
        kind: "set",
        id: viewMemberId(VIEW_CARD),
        name: `${VIEW_MEMBER_PREFIX}Machine table`,
        memberIds: [],
        managedBy: { plugin: "kernel", key: viewMemberId(VIEW_CARD) },
      },
    ],
    wires: [...graph.wires, reads("w-table-machines", "machines"), reads("w-table-home", "home-lab")],
  };
}

/** What the Worker answers beside the map. You see the whole demo map, so the shares of the view decide alone. */
export function demoViews(input: GraphInput): NonNullable<RoomsSnapshot["views"]> {
  const graph = buildGraph(input);
  return Object.fromEntries(
    input.cards.flatMap((card) => (cardView(card) ? [[card.id, viewReads(graph, card.id, Date.now())]] : [])),
  );
}

export function viewDemoSource(options: { latencyMs?: number; live?: boolean } = {}): RoomsSource {
  const source = demoRoomsSource({
    ...options,
    map: { graph: viewDemoGraph(Date.now()), layout: EMPTY_LAYOUT },
  });
  return {
    ...source,
    load: async () => {
      const snapshot = await source.load();
      return { ...snapshot, views: demoViews(snapshot.graph) };
    },
  };
}
