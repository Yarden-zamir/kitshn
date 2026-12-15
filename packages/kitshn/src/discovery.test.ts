import { expect, expectTypeOf, it } from "vitest";
import { choicesFor, describeTarget, findTargets, type DiscoveryParam } from "kitshn/discovery";
import { opClient } from "./v3/client.ts";
import { readState } from "./v3/remote.ts";
import { ACTION_TEXT_MAX, type ActionParam } from "./v3/recipe.ts";

it("discovers Groceries inputs identically from state.read and the CLI projection without further calls", async () => {
  const params = {
    product: { type: "enum", values: ["tea", "coffee"] },
    quantity: { type: "int", min: 0, max: 6 },
    note: { type: "string", pattern: "[a-z ]+" },
  } as const;
  const state = {
    rooms: [{ id: "r", name: "Home" }],
    cards: [
      {
        id: "c",
        name: "Groceries",
        roomId: "r",
        placeId: "m",
        look: "compose",
        capabilities: {
          actions: {
            version: 1,
            grantedBy: null,
            config: {
              set: {
                title: "Set quantity",
                level: "use",
                params,
                run: ["groceries", "{product}", "{quantity}", "{note}"],
              },
              search: { title: "Search shop", level: "use", run: ["search"] },
              sync: { hidden: true, title: "Sync", level: "control", run: ["sync"] },
            },
          },
          workload: {
            version: 1,
            grantedBy: null,
            config: { driver: "compose", hostname: "list.example.test" },
          },
        },
      },
    ],
    places: [{ placeId: "m", name: "Kitchen", connected: true, protocol: "v3" }],
    myAsks: [{ id: "pending", op: "action.set" }],
  } as const;
  const calls: string[] = [];
  const client = opClient(
    "https://example.test",
    async () => ({}),
    async (url) => {
      calls.push(url.pathname);
      return Response.json({ ok: true, data: state });
    },
  );
  const projected = await readState(client);
  const search = { kind: "card", text: "list.example.test" } as const;
  expect(findTargets(projected, search)).toEqual(findTargets(state, search));
  const match = findTargets(projected, search).exact;
  expect(match).toMatchObject({ id: "c", label: "Groceries", place: { label: "Kitchen" } });
  const card = describeTarget(projected, "c");
  expect(card).toEqual(describeTarget(state, "c"));
  expect(card?.kind === "card" && card.actions.map((a) => a.id)).toEqual(["set", "search"]);
  const ref = { kind: "action", cardId: "c", id: "set" } as const;
  const action = describeTarget(projected, ref);
  expect(action).toEqual(describeTarget(state, ref));
  if (action?.kind !== "action") throw Error("Missing Action");
  expectTypeOf<DiscoveryParam>().toEqualTypeOf<ActionParam>();
  expect(action.params).toEqual(params);
  expect(Object.values(action.params).map((p) => choicesFor(p, {}, projected))).toEqual([
    { kind: "enum", values: ["tea", "coffee"] },
    { kind: "int", min: 0, max: 6 },
    { kind: "string", pattern: "[a-z ]+", maxLength: ACTION_TEXT_MAX },
  ]);
  expect(calls).toEqual(["/op/state.read"]);
});
