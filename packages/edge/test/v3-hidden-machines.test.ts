// `map/hidden-machine`: the map opens for everybody, also for who has an app and not the card of its machine.
import {
  HIDDEN_PLACE_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  buildGraph,
  isMachineCard,
  type Card,
  type GraphInput,
} from "@kitshn/core";
import { expect, it } from "vitest";
import { RANDOM_NOW, card, random, randomGraph, room } from "../../core/src/testkit.ts";
import { decodeState, graphOf } from "../../ui/src/lib/state.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { inDb } from "./kernel.ts";

/** A random map with what a real one has too: the edge in the Private room, Sites on it, and links to machines. */
function randomMap(seed: number) {
  const rng = random(seed + 1_000_000);
  const { rooms, cards, members, wires } = randomGraph(seed);
  const machines = cards.filter(isMachineCard);
  const shown = (each: Card): Card => {
    const placed =
      !isMachineCard(each) && each.placeId === null && rng.chance(0.5)
        ? { ...each, placeId: PLACE_EDGE_ID }
        : each;
    const to = machines.length > 0 && rng.chance(0.3) ? rng.pick(machines) : each;
    return to.id === each.id
      ? placed
      : { ...placed, links: [{ relation: "uses", toCardId: to.id, config: {} }] };
  };
  const input: GraphInput = {
    rooms: rooms.some(({ id }) => id === PRIVATE_ROOM_ID) ? rooms : [...rooms, room(PRIVATE_ROOM_ID)],
    cards: [...cards.map(shown), card(PLACE_EDGE_ID, PRIVATE_ROOM_ID, { place: true })],
    members,
    wires,
  };
  return buildGraph(input);
}

it("opens a random map for everybody, and tells an unseen machine from the edge and from no place", async () => {
  const seen = { unseen: 0, edge: 0, machine: 0, nowhere: 0, whole: 0 };
  await inDb(crypto.randomUUID(), (sql) => {
    for (let seed = 0; seed < 600; seed++) {
      const graph = randomMap(seed);
      for (const viewer of graph.members.values()) {
        if (viewer.kind !== "leaf") continue;
        const where = `seed ${seed}, ${viewer.id}`;
        // What the browser does with the answer of `/api/state`.
        const answer: unknown = JSON.parse(JSON.stringify(readState(sql, graph, viewer.id, RANDOM_NOW)));
        const state = decodeState(answer);
        const map = buildGraph(graphOf(state));
        for (const each of map.cards.values()) {
          const { placeId } = graph.cards.get(each.id)!;
          const visible = placeId === null || placeId === PLACE_EDGE_ID || map.cards.has(placeId);
          expect(each.placeId, where).toBe(visible ? placeId : HIDDEN_PLACE_ID);
          if (!visible) seen.unseen++;
          else if (placeId === null) seen.nowhere++;
          else if (placeId !== PLACE_EDGE_ID) seen.machine++;
          else if (!map.cards.has(PLACE_EDGE_ID)) seen.edge++;
        }
        if (state.admin) {
          seen.whole++;
          expect([...map.cards.values()], where).toEqual([...graph.cards.values()]);
        }
      }
    }
  });
  // The maps hold each case that the rule is about.
  for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(50);
});
