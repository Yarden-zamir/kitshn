// `map/hidden-machine`: kitshn opens the map for everybody and names no machine to who may not see it.
import {
  HIDDEN_PLACE_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  buildGraph,
  callerLeaves,
  cardTarget,
  effectiveAudience,
  isMachineCard,
  type Card,
  type Graph,
  type GraphInput,
  type Member,
  type MemberId,
} from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { RANDOM_NOW, card, leaf, random, randomGraph, room, set } from "../../core/src/testkit.ts";
import { decodeState, graphOf } from "../../ui/src/lib/state.ts";
import { readStateSummary } from "../src/v3/kernel/introspect.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { READ_MAP, holdsTopRoom } from "../src/v3/kernel/top-room.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { inDb } from "./kernel.ts";

/** A random map with what a real one has too: the edge in the Private room, a name on each machine, an agent on it. */
function randomMap(seed: number): Graph {
  const rng = random(seed + 1_000_000);
  const { rooms, cards, members, wires } = randomGraph(seed);
  const machines = cards.filter(isMachineCard);
  const shown = (each: Card): Card => {
    if (isMachineCard(each)) return { ...each, name: `Machine ${each.id}` };
    const placed = each.placeId === null && rng.chance(0.5) ? { ...each, placeId: PLACE_EDGE_ID } : each;
    const to = machines.length > 0 && rng.chance(0.3) ? rng.pick(machines) : null;
    return to === null ? placed : { ...placed, links: [{ relation: "uses", toCardId: to.id, config: {} }] };
  };
  const agents: Member[] = machines.map(({ id }) => ({
    ...leaf(`agent-${id}`, "place", `${id}/docker:shop`),
    name: `docker:shop on Machine ${id}`,
  }));
  const groups: Member[] = machines.map(({ id }) => ({
    ...set(`group-${id}`, `agent-${id}`),
    name: `${id}/docker:shops`,
  }));
  const input: GraphInput = {
    rooms: rooms.some(({ id }) => id === PRIVATE_ROOM_ID) ? rooms : [...rooms, room(PRIVATE_ROOM_ID)],
    cards: [...cards.map(shown), card(PLACE_EDGE_ID, PRIVATE_ROOM_ID, { place: true })],
    members: [...members, ...agents, ...groups],
    wires: wires.map((wire) =>
      agents.length > 0 && rng.chance(0.2) ? { ...wire, who: rng.pick([...agents, ...groups]).id } : wire,
    ),
  };
  return buildGraph(input);
}

/** Which machines a viewer sees, said once more and apart from the code under test. */
function unseen(graph: Graph, viewer: MemberId): readonly Card[] {
  if (holdsTopRoom(graph, viewer, READ_MAP, RANDOM_NOW)) return [];
  const leaves = callerLeaves(graph, viewer);
  return [...graph.cards.values()].filter(
    (each) =>
      isMachineCard(each) &&
      !effectiveAudience(graph, cardTarget(each.id), RANDOM_NOW).grants.some((grant) =>
        leaves.has(grant.leafId),
      ),
  );
}

describe("a random map with random access", () => {
  it("opens in the browser of everybody and names no machine that they may not see", async () => {
    const seen = { masked: 0, whole: 0, edge: 0 };
    await inDb(crypto.randomUUID(), (sql) => {
      const source = {
        sql,
        registry: () => createRegistry([]),
        deployment: () => null,
        machine: () => ({ online: false, plugins: [] }),
      } as unknown as Parameters<typeof readStateSummary>[0];
      for (let seed = 0; seed < 600; seed++) {
        const graph = randomMap(seed);
        for (const viewer of graph.members.values()) {
          if (viewer.kind !== "leaf") continue;
          const where = `seed ${seed}, ${viewer.id}`;
          const state = readState(sql, graph, viewer.id, RANDOM_NOW);
          const summary = readStateSummary(source, graph, viewer.id, RANDOM_NOW);
          // What the browser does with the answer of `/api/state`.
          const map = buildGraph(graphOf(decodeState(JSON.parse(JSON.stringify(state)))));

          const machines = unseen(graph, viewer.id);
          // Who the viewer is can hold the machine that they run on. That is no secret to them.
          const text = [viewer.externalId, viewer.name].reduce(
            (all, own) => all.replaceAll(JSON.stringify(own), '""'),
            JSON.stringify([state, summary]),
          );
          for (const { id, name } of machines) {
            expect(text, where).not.toMatch(new RegExp(`(?<![\\w-])${id}(?![\\w-])`));
            expect(text, where).not.toContain(name);
          }
          const hidden = new Set<string>(machines.map(({ id }) => id));
          for (const each of map.cards.values()) {
            const real = graph.cards.get(each.id)!.placeId;
            const expected = real !== null && hidden.has(real) ? HIDDEN_PLACE_ID : real;
            expect(each.placeId, where).toBe(expected);
            expect(summary.cards.find(({ id }) => id === each.id)?.placeId, where).toBe(expected);
            if (expected === HIDDEN_PLACE_ID) seen.masked += 1;
            if (expected === PLACE_EDGE_ID && !map.cards.has(PLACE_EDGE_ID)) seen.edge += 1;
          }
          if (state.admin) {
            seen.whole += 1;
            expect(state.cards, where).toEqual([...graph.cards.values()]);
            expect(state.members, where).toEqual([...graph.members.values()]);
          }
        }
      }
    });
    // The maps hold each case that the rule is about.
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(50);
  });
});
