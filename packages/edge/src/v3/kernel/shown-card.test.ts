import { expect, it } from "vitest";
import { buildGraph } from "@kitshn/core";
import { M, card, onCard, wire, world } from "../../../../core/src/testkit.ts";
import { shownCard } from "./state.ts";

it("names the stores behind an old setting only to a viewer who sees them", () => {
  const graph = buildGraph(world([wire("reading", onCard("app"), "bob")]));
  const drift = { since: 1, stores: ["seen", "hidden"] };
  const app = card("app", "work", {
    capabilities: {
      workload: { version: 1, grantedBy: null, config: { driver: "compose", configDrift: drift } },
    },
  });
  const shown = (cards: readonly string[]) =>
    shownCard(graph, M("bob"), app, 100, new Set(cards)).capabilities.workload?.config["configDrift"];
  expect(shown(["app", "seen"])).toEqual({ since: 1, stores: ["seen"] });
  expect(shown(["app"])).toEqual({ since: 1, stores: [] });
  expect(shown(["app", "seen", "hidden"])).toEqual(drift);
});

it("names the cards that a machine keeps on its local network only to a viewer who sees them", () => {
  const graph = buildGraph(world([wire("reading", onCard("box"), "bob")]));
  const config = { kind: "machine", ingress: "lan", lanCards: ["seen", "hidden"] };
  const box = card("box", "work", { capabilities: { place: { version: 1, grantedBy: null, config } } });
  const shown = shownCard(graph, M("bob"), box, 100, new Set(["box", "seen"]));
  expect(shown.capabilities.place?.config).toEqual({ ...config, lanCards: ["seen"] });
});
