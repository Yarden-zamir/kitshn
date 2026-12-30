// `?demo=view`: the demo map with two cards that bring a view, for scripts/card-view.ts. Their pages are the examples in
// examples/views, which the script serves.
import {
  KITSHN_ROOM_ID,
  needWire,
  PLACE_EDGE_ID,
  roomTarget,
  startScreenId,
  viewMemberName,
  viewNeeds,
  viewOfCard,
  type Card,
  type CardId,
  type GraphInput,
  type Member,
  type MemberId,
  type RoomId,
  type ViewWants,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import type { RoomsSource } from "./source.ts";

const VIEWS: readonly {
  readonly id: string;
  readonly name: string;
  readonly wants: readonly ViewWants<string>[];
}[] = [
  {
    id: "machine-table",
    name: "Machine table",
    wants: [
      { on: "machines", may: "view" },
      { on: "home-lab", may: "view" },
      { on: "home-lab", may: "compose.restart" },
      { may: "screen.open" },
    ],
  },
  {
    id: "second-map",
    name: "Second map",
    wants: [
      { on: KITSHN_ROOM_ID, may: "control", asks: false },
      { may: ["screen.read", "screen.select", "screen.open", "screen.arrange"], asks: false },
    ],
  },
];

export function viewDemoGraph(now: number): GraphInput {
  const graph = demoGraph(now);
  const config = (value: object) => ({ version: 1, config: value as never, grantedBy: null });
  const screen = startScreenId(graph.cards);
  const made = VIEWS.map(({ id, name, wants }) => {
    const needs = wants.flatMap((want) => {
      const needs = viewNeeds(want, (room) => roomTarget(room as RoomId));
      if ("problem" in needs) throw new Error(needs.problem);
      return needs;
    });
    const member = `member-of-${id}` as MemberId;
    return {
      card: {
        id: id as CardId,
        placeId: PLACE_EDGE_ID,
        roomId: "office" as RoomId,
        name: "",
        icon: null,
        notes: "",
        links: [],
        tags: [],
        capabilities: {
          workload: config({ driver: "site", status: "online", address: `${id}.example.com` }),
          view: config({ name, needs }),
        },
      } satisfies Card,
      member: {
        kind: "leaf",
        verifier: "view",
        id: member,
        name: viewMemberName(name),
        externalId: viewOfCard(id as CardId),
      } satisfies Member,
      wires: needs.map((need, index): Wire => ({
        ...needWire(need, screen)!,
        id: `w-${id}-${index}` as WireId,
        who: member,
      })),
    };
  });
  return {
    ...graph,
    cards: [...graph.cards, ...made.map(({ card }) => card)],
    members: [...graph.members, ...made.map(({ member }) => member)],
    wires: [...graph.wires, ...made.flatMap(({ wires }) => wires)],
  };
}

export function viewDemoSource(options: { latencyMs?: number; live?: boolean } = {}): RoomsSource {
  const source = demoRoomsSource({
    ...options,
    map: { graph: viewDemoGraph(Date.now()), layout: EMPTY_LAYOUT },
  });
  const { stats } = source.panels;
  return {
    ...source,
    // The operations of the example.
    operate: async (name, input) => {
      const { cardId, window } = input as { cardId: CardId; window: "1h" };
      if (name === "place.stats") return { ok: true, data: await stats.place(cardId, window) };
      if (name === "compose.restart") return source.apps.restart(cardId);
      return { ok: false, error: { code: "not-found", message: `The demo has no ${name}.` } };
    },
  };
}
