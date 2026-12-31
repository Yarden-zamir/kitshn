import { atLeast, buildGraph, evaluateRule, LEVELS, type Wire } from "@kitshn/core";
import { expect, it } from "vitest";
import { M, onCard, onRoom, wire, world } from "../../../../core/src/testkit.ts";
import { siteLevel } from "./content.ts";

const OP = "site.rows_list";
/** Each kind of share that can lie on the card or on its Room. */
const shares: Wire[] = LEVELS.flatMap((level) =>
  [null, [OP], ["site.*"], ["site.rows_mutate"]].flatMap((ops) =>
    [null, "alice"].flatMap((asks) =>
      [false, true].flatMap((needsPasskey) =>
        [null, 50].flatMap((endsAt) =>
          (
            [
              ["bob", onCard("app")],
              ["everyone", onRoom("work")],
            ] as const
          ).flatMap(([who, on]) =>
            who === "everyone" && needsPasskey
              ? []
              : [wire("one", on, who, { level, ops, asks, needsPasskey, endsAt } as never)],
          ),
        ),
      ),
    ),
  ),
);
const others = [
  [],
  [wire("two", onCard("app"), "bob", { level: "view" })],
  [wire("two", onRoom("work"), "bob", { level: "use", ops: [OP] })],
];

it("is the highest level at which the rule lets the caller run this op", () => {
  let named = 0;
  for (const one of shares)
    for (const more of others)
      for (const passkey of [false, true]) {
        const graph = buildGraph(world([one, ...more]));
        const runs = LEVELS.filter((level) => {
          const requirements = [{ ...onCard("app"), level, op: OP }];
          return evaluateRule(graph, { caller: M("bob"), passkey, requirements }, 100).verdict === "run";
        });
        const best = runs.reduce<(typeof LEVELS)[number] | null>(
          (top, level) => (top === null || atLeast(level, top) ? level : top),
          null,
        );
        const said = siteLevel(graph, onCard("app").targetId as never, M("bob"), passkey, false, 100, OP);
        expect(said, JSON.stringify([one, more, passkey])).toBe(best);
        if (said !== null && one.ops !== null) named += 1;
        // The page of the Site shows a level only where it holds for all of it.
        const all = siteLevel(graph, onCard("app").targetId as never, M("bob"), passkey, false, 100);
        if (one.ops !== null && more.every(({ ops }) => ops !== null)) expect(all).toBeNull();
      }
  expect(named).toBeGreaterThan(50);
});
