import { describe, expect, it } from "vitest";
import {
  afterOf,
  buildGraph,
  execOps,
  kernelOps,
  type Aftermath,
  type OpInput,
  type Requirement,
  type Wire,
} from "@kitshn/core";
import { M, W, card, leaf, onCard, onRoom, set, wire, world } from "../../../../core/src/testkit.ts";
import { machineOps } from "../../../../daemon/src/v3/driver-contracts.ts";
import { actionsPlugin } from "../plugins/actions.ts";
import { cfAppPlugin } from "../plugins/cf-app.ts";
import { callOp, type Plugin } from "../plugins/contract.ts";
import { filesPlugin } from "../plugins/files.ts";
import { githubPlugin } from "../plugins/github.ts";
import { createRegistry } from "../plugins/registry.ts";
import { sitePlugin } from "../plugins/site.ts";
import { valuesPlugins } from "../plugins/stores.ts";
import {
  accessOf,
  classified,
  decisionOf,
  grantOrigin,
  grantStatus,
  proposedEffects,
  reviewKey,
  type AskSpec,
} from "./asks.ts";
import { devicePlugin } from "./devices.ts";

const NOW = 100;
const owner = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
const specOf = (
  op: string,
  requirements: readonly Requirement[] = [],
  more: Partial<AskSpec> = {},
): AskSpec => ({
  op,
  text: op,
  requirements,
  pending: [],
  usedAt: null,
  intent: null,
  requestedDuration: "once",
  answer: null,
  ...more,
});
const need = (target: ReturnType<typeof onCard>, op: string): Requirement => ({
  ...target,
  level: "control",
  op,
});
const grant = (
  changes: Partial<Pick<Wire, "who" | "needsPasskey">> & { wireId?: Wire["id"] } = {},
): OpInput<"wire.set"> => ({
  ...onCard("first"),
  wireId: null,
  who: M("bob"),
  level: "use",
  ops: null,
  asks: null,
  endsAt: null,
  needsPasskey: false,
  ...changes,
});
const graphOf = (...wires: Wire[]) => mapOf([card("first", "work"), card("second", "private")], ...wires);
const mapOf = (cards: readonly ReturnType<typeof card>[], ...wires: Wire[]) =>
  buildGraph(
    world([owner, ...wires], {
      cards: [...cards],
      members: [set("nested", "everyone"), set("crew", "nested")],
    }),
  );
const kinds = (lines: readonly { text: string; kind: string }[], kind: string) =>
  lines.filter((line) => line.kind === kind).map((line) => line.text);

describe("the kind of each effect line", () => {
  it.each([
    ["everyone", "Anyone on the internet"],
    ["crew", "crew"],
  ])("says that an edited Wire of %s opens to the internet", (who, name) => {
    const graph = graphOf(wire("kept", onCard("first"), "bob"));
    const spec = specOf("wire.set", [need(onCard("first"), "wire.set")], { wire: "kept" });
    // No `requestedWire`: the approval counts for the call, not for one new Wire.
    const { headline, lines } = proposedEffects(graph, spec, NOW, grant({ wireId: W("kept"), who: M(who) }));
    expect(headline).toBe(`${name} gets use on first, without an end.`);
    expect(kinds(lines, "public")).toContain("Anyone on the internet gains use on first.");
    expect(lines.map(({ text }) => text)).toContain("bob loses view on first.");
  });
  it("keeps a Wire of Everyone that asks for a passkey closed", () => {
    const { lines } = proposedEffects(
      graphOf(),
      specOf("wire.set"),
      NOW,
      grant({ who: M("everyone"), needsPasskey: true }),
    );
    expect(kinds(lines, "public")).toEqual([]);
  });

  const open = wire("open", onRoom("work"), "everyone");
  it("says that a card opens when the Room that it moves to is open", () => {
    const spec = specOf("card.move", [
      need(onCard("second"), "card.move"),
      need(onRoom("work"), "card.move"),
    ]);
    const after = mapOf([card("first", "work"), card("second", "work")], open);
    const { headline, lines, gained } = proposedEffects(graphOf(open), spec, NOW, undefined, after);
    expect(headline).toBe("Move second → work");
    expect(kinds(lines, "public")).toEqual([
      expect.stringMatching(/^Anyone on the internet gains view on second/),
    ]);
    expect(accessOf(gained)).toBe("forever");
  });
  it("says that a new card in an open Room opens", () => {
    const spec = specOf("card.create", [need(onRoom("work"), "card.create")]);
    const after = mapOf([card("first", "work"), card("second", "private"), card("third", "work")], open);
    const { lines } = proposedEffects(graphOf(open), spec, NOW, undefined, after);
    expect(kinds(lines, "public")).toEqual([
      expect.stringMatching(/^Anyone on the internet gains view on third/),
    ]);
  });
  it("names no new access when a card moves between Rooms with the same access", () => {
    const both = [wire("a", onRoom("work"), "bob"), wire("b", onRoom("home"), "bob")];
    const graph = mapOf([card("first", "work")], ...both);
    const spec = specOf("card.move", [need(onCard("first"), "card.move"), need(onRoom("home"), "card.move")]);
    const after = mapOf([card("first", "home")], ...both);
    const { lines, gained } = proposedEffects(graph, spec, NOW, undefined, after);
    expect(lines.map(({ text }) => text)).toEqual(["Move first → home"]);
    expect(gained).toEqual([]);
    expect(accessOf(gained)).toBe("none");
    expect(kinds(lines, "public")).toEqual([]);
  });
  it("reads the longest end of the access that a move gives", () => {
    const until = (id: string, who: string, endsAt: number) => wire(id, onRoom("home"), who, { endsAt });
    const spec = specOf("card.move", [need(onCard("first"), "card.move"), need(onRoom("home"), "card.move")]);
    const wires = [until("a", "bob", 200), until("b", "ci", 300)];
    const after = mapOf([card("first", "home"), card("second", "private")], ...wires);
    const { gained } = proposedEffects(graphOf(...wires), spec, NOW, undefined, after);
    expect(accessOf(gained)).toEqual({ until: 300 });
  });
  it("gives no access with a Wire that goes", () => {
    const spec = specOf("wire.delete", [need(onRoom("work"), "wire.delete")], { wire: "open" });
    const { headline, lines, gained } = proposedEffects(graphOf(open), spec, NOW);
    expect(headline).toBe("Anyone on the internet loses this share: view on the Room work and all in it.");
    expect(accessOf(gained)).toBe("none");
    expect(kinds(lines, "public")).toEqual([]);
  });
  it("says that the data of a Site goes after its time in History", () => {
    const spec = specOf("card.delete", [need(onCard("first"), "card.delete")]);
    const after = mapOf([card("second", "private")]);
    const { lines } = proposedEffects(graphOf(), spec, NOW, undefined, after);
    expect(kinds(lines, "final")).toEqual([]);
    expect(kinds(lines, "decides")).toEqual([
      "Undo restores this Site for 7 days. Then its data goes for good.",
    ]);
  });
});

describe("a request that nobody classified", () => {
  it("counts each line as final, and leaves undo and access unknown", () => {
    expect(decisionOf({ effects: ["Move the card"] })).toEqual({
      headline: null,
      lines: [{ text: "Move the card", kind: "final" }],
      undo: null,
      access: null,
    });
  });
  it("stores nothing for what the op does not state", () => {
    expect(classified([], { undo: null, access: null })).toEqual({ effects: [], kinds: [] });
  });
});

describe("what each operation leaves behind", () => {
  const inert = {} as never;
  const registry = createRegistry([
    actionsPlugin(inert),
    cfAppPlugin(inert),
    devicePlugin({ storage: {} } as never),
    filesPlugin(inert),
    githubPlugin({ verify: { ownerIds: ["1"], audiences: ["web"] } } as never),
    sitePlugin(inert),
    ...valuesPlugins({ apps: {} } as never),
  ] as Plugin[]);
  const ops: Record<string, { readonly after?: unknown }> = {
    ...kernelOps,
    ...execOps,
    ...machineOps,
    ...Object.fromEntries([...registry.ops].map(([name, { op }]) => [name, op])),
  };
  const after = (name: string, input: unknown): Aftermath =>
    afterOf(ops[name]!.after as Aftermath, input as never);

  // The type of the kernel ops ties `after` to `ask`, so only the ops of the plugins and machines need a walk.
  it("is stated by every operation that can ask", () => {
    const silent = Object.entries(ops).filter(
      ([name, op]) =>
        !(name in kernelOps) &&
        op.after === undefined &&
        !("read" in op && op.read === "caller") &&
        !("gate" in op && op.gate === "handler"),
    );
    expect(silent.map(([name]) => name)).toEqual([]);
  });
  it("cannot be forgotten in a new plugin operation", () => {
    // @ts-expect-error `after` is missing
    callOp({
      input: undefined as never,
      output: undefined as never,
      description: "",
      level: "use",
      requires: () => [],
      run: async () => ({}) as never,
    });
  });

  it.each([
    ["site.import", {}],
    ["site.rows_mutate", { action: "delete" }],
    ["site.export", {}],
    ["site.upload_read", {}],
    ["secrets.set", {}],
    ["cf-app.teardown", {}],
  ])("%s cannot be undone", (name, input) => {
    expect(after(name, input).undo).toMatchObject({ lost: expect.stringMatching(/\.$/) });
  });
  it("leaves a harmless operation harmless, and a variant that something can take back", () => {
    expect(after("values.read", {})).toEqual({ undo: "nothing", access: "none" });
    expect(after("site.rows_mutate", { action: "insert" }).undo).toBe("call");
  });

  const DAY = 86_400_000;
  it.each([
    ["device.invite", {}, { ms: 365 * DAY }],
    ["machine.join", {}, "forever"],
    ["member.set", {}, "graph"],
    ["card.create", {}, "graph"],
    ["actions.webhook_token", {}, "forever"],
    ["wire.set", { endsAt: null }, "forever"],
    ["wire.set", { endsAt: 200 }, { until: 200 }],
    ["wire.delete", {}, "none"],
    ["client.grant", { duration: "7d" }, { ms: 7 * DAY }],
  ])("%s %j states its access", (name, input, access) => {
    expect(after(name, input).access).toEqual(access);
  });
});

it("counts who still has access through another share, and says it once for all of them", () => {
  const many = Array.from({ length: 12 }, (_, n) => leaf(`guest-${n}`, "person"));
  const spec = specOf("wire.set", [], {
    answer: { grants: [grantOrigin(wire("given", onCard("first"), "guests"))] } as never,
  });
  const graph = buildGraph(
    world(
      [
        owner,
        wire("other", onRoom("work"), "guests"),
        wire("one", onCard("first"), "guest-3", { level: "use" }),
      ],
      {
        cards: [card("first", "work")],
        members: [...many, set("guests", ...many.map(({ id }) => id))],
      },
    ),
  );
  expect([...(grantStatus(graph, M("alice"), spec, NOW)?.remaining ?? [])].sort()).toEqual([
    "Independent · 12 people still have view on first through guests on work",
    "Independent · guest-3 still has use on first through a share of their own",
  ]);
});

it("puts whoever gets the most first, however many groups get less", () => {
  const groups = Array.from({ length: 8 }, (_, n) => `group-${n}`);
  const people = groups.map((_, n) =>
    Array.from({ length: 30 }, (_, i) => leaf(`guest-${n}-${i}`, "person")),
  );
  const members = [
    leaf("helper", "token"),
    ...people.flat(),
    ...groups.map((id, n) => set(id, ...people[n]!.map((each) => each.id))),
  ];
  // The share of the helper is the last one, so its place in the map does not help it.
  const wires = [
    owner,
    wire("old", onRoom("home"), "group-0", { level: "control" }),
    ...groups.map((id, n) => wire(id, onRoom("work"), id, { level: n % 2 ? "use" : "view" })),
    wire("part", onRoom("work"), "group-7", { level: "control", ops: ["exec.run"] }),
    wire("helper", onRoom("work"), "helper", { level: "control", asks: M("alice") }),
  ];
  const at = (room: string) => buildGraph(world(wires, { cards: [card("first", room)], members }));
  const spec = specOf("card.move", [need(onCard("first"), "card.move")]);
  const { headline, lines } = proposedEffects(at("home"), spec, NOW, undefined, at("work"));
  const open = lines.filter(({ kind }) => kind === "change").map(({ text }) => text);
  expect(open.slice(0, 3)).toEqual([
    headline,
    "30 people can now run any command on first through group-7",
    "helper gains control on first, after a yes.",
  ]);
  expect(open.findIndex((text) => text.includes("gain use"))).toBeLessThan(
    open.findIndex((text) => text.includes("gain view")),
  );
  expect(open.at(-1)).toBe("30 people go from control to view on first.");
});

const journal = (id: string) =>
  card(id, "work", {
    capabilities: {
      workload: { version: 1, config: { driver: "site", file: id }, grantedBy: null },
      data: {
        version: 1,
        config: {
          collections: { posts: {}, drafts: { rules: { read: "author" } } },
          queries: {
            totals: { sql: "SELECT COUNT(*) FROM rows" },
            staff: { sql: "SELECT id FROM rows", level: "control" },
          },
        },
        grantedBy: null,
      },
    },
  });

it.each(["wire.set", "wire.delete"] as const)(
  "binds %s approval to nested Cards and the Wire that it replaces, and to nothing else of them (#786)",
  (op) => {
    const review = (cards: ReturnType<typeof card>[], extra: Wire[] = []) =>
      reviewKey(
        buildGraph(world([owner, ...extra], { cards })),
        { argsHash: "test", caller: "bob", approver: "alice" },
        {
          ...specOf(op),
          oneUse: true,
          requestedDuration: "once",
          wire: "old",
          requirements: [{ ...onRoom("work"), level: "control", op }],
        },
        100,
      );
    const old = wire("old", onCard("app"), "bob");
    expect(review([])).not.toBe(review([card("new", "proj")]));
    expect(review([], [old])).not.toBe(review([], [{ ...old, level: "control" }]));
    expect(review([], [old])).not.toBe(review([]));
    expect(review([card("site", "work")])).toBe(review([journal("site")]));
    expect(review([])).toBe(review([], [wire("new", onCard("app"), "bob")]));
    expect(review([])).toBe(review([card("outside", "home")]));
  },
);
