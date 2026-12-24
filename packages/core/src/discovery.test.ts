import { describe, expect, expectTypeOf, it } from "vitest";
import type { BuiltinInput, BuiltinOutput, Card, Member, Room } from "./client.ts";
import {
  choicesFor,
  describeTarget,
  findTargets,
  named,
  slugOf,
  wordsFor,
  type DiscoveryParam,
  type VisibleState,
} from "./client.ts";

const params = {
  item: { type: "enum", values: ["apples", "pears"] },
  count: { type: "int", min: 0, max: 10 },
  note: { type: "string", pattern: "[a-z ]+" },
} as const;
const actions = {
  set: {
    title: "Set quantity",
    level: "use",
    params,
    run: ["private-script", "{item}", "{count}", "{note}"],
  },
  search: { title: "Search products", level: "use", run: ["private-search"] },
  refresh: { title: "Refresh cart", level: "control", hidden: true, run: ["private-sync"] },
  ping: {
    kind: "http",
    title: "Ping shop",
    level: "use",
    url: "https://private.test",
    headers: { token: "private-token" },
  },
} as const satisfies NonNullable<BuiltinInput<"actions.configure">["actions"]>;

const capability = <T>(config: T) => ({ config, version: 1, grantedBy: "private-member" });
const groceries = {
  id: "list",
  name: "Groceries",
  roomId: "home",
  placeId: "box",
  capabilities: {
    actions: capability(actions),
    workload: capability({ driver: "compose", hostnames: ["list.example.test", "FOOD.example.test"] }),
    "external:shop": capability({
      address: "https://SHOP.example.test/private-path?private-key",
      v2: { addresses: ["old.example.test", "private@secret.example.test", "private.example.test/path"] },
    }),
    values_meta: capability({ keys: { "private-key": {} } }),
  },
} as const;
const shared = {
  ...groceries,
  id: "shared",
  roomId: "office",
  placeId: "unlisted",
  capabilities: { actions: capability(actions) },
};
const visible = {
  cards: [
    groceries,
    shared,
    { id: "box", name: "Laptop", roomId: "home", placeId: null, capabilities: { place: capability({}) } },
  ],
  rooms: [
    { id: "home", name: "Home" },
    { id: "office", name: "Office" },
  ],
  members: [{ id: "shopper", name: "Shopper", externalId: "private-identity" }],
  myAsks: [{ id: "pending", text: "private-intent" }],
  asksToAnswer: [{ id: "unspent", text: "private-approval" }],
} as const;

describe("caller-scoped discovery", () => {
  it("accepts both wire and map contracts and covers the recipe param union", () => {
    expectTypeOf<BuiltinOutput<"state.read">>().toExtend<VisibleState>();
    expectTypeOf<{
      cards: readonly Card[];
      rooms: readonly Room[];
      members: readonly Member[];
    }>().toExtend<VisibleState>();
    type Action = NonNullable<BuiltinInput<"actions.configure">["actions"]>[string];
    expectTypeOf<DiscoveryParam>().toEqualTypeOf<NonNullable<Action["params"]>[string]>();
  });

  it("checks collisions across pages and includes only visible context", () => {
    const query = { kind: "card", text: "Groceries", limit: 1 } as const;
    const first = findTargets(visible, query);
    expect(first).toMatchObject({
      resolution: "ambiguous",
      exact: null,
      cursor: 1,
      matches: [
        {
          id: "list",
          room: { id: "home", label: "Home" },
          place: { id: "box", label: "Laptop" },
          look: "compose",
        },
      ],
    });
    expect(findTargets(visible, { ...query, cursor: first.cursor })).toMatchObject({
      resolution: "ambiguous",
      exact: null,
      cursor: null,
      // It runs on a machine that this caller may not see.
      matches: [{ id: "shared", place: { id: ":hidden" }, room: { label: "Office" } }],
    });
    expect(findTargets(visible, { ...query, roomId: "office" }).exact?.id).toBe("shared");
    expect(findTargets(visible, { ...query, placeId: "box" }).exact?.id).toBe("list");
    expect(findTargets(visible, { ...query, placeId: "unlisted" }).exact).toMatchObject({
      id: "shared",
      place: { label: "a machine that you can't see" },
    });
    expect(findTargets({ ...visible, rooms: [] }, { ...query, roomId: "home" }).exact).toMatchObject({
      id: "list",
      room: null,
    });
    expect(findTargets(visible, { kind: "action", text: "set" }).resolution).toBe("ambiguous");
    expect(findTargets(visible, { kind: "action", text: "set", cardId: "shared" }).exact).toMatchObject({
      cardId: "shared",
      id: "set",
    });
  });

  it("prefers canonical ids and never resolves a partial suggestion or an Action title", () => {
    const state = { ...visible, cards: [{ ...shared, name: "list" }, groceries] };
    expect(findTargets(state, { text: "list", kind: "card", limit: 1 }).exact?.id).toBe("list");
    expect(findTargets(state, { text: "Grocer", kind: "card" })).toMatchObject({
      resolution: "none",
      exact: null,
      matches: [{ id: "list" }],
    });
    expect(findTargets(state, { text: "Set quantity", kind: "action", cardId: "list" }).exact).toBeNull();
    expect(describeTarget(state, "Groceries")).toBeNull();
    expect(describeTarget(state, "absent")).toBeNull();
    expect(findTargets(state, { text: "Shopper", kind: "member" }).exact?.id).toBe("shopper");
    expect(findTargets(state, { text: "Shopper", kind: "room" }).matches).toEqual([]);
  });

  it("matches canonical hosts on workload and external capabilities and loses private URL parts", () => {
    for (const text of ["FOOD.EXAMPLE.TEST", "list.example.test", "shop.example.test", "old.example.test"])
      expect(findTargets(visible, { text, kind: "card" }).exact?.id).toBe("list");
    expect(findTargets(visible, "private.test").matches).toEqual([]);
    expect(describeTarget(visible, "list")).toMatchObject({
      hosts: ["list.example.test", "food.example.test", "shop.example.test", "old.example.test"],
    });
    const conflict = { ...shared, name: "food.example.test" };
    expect(findTargets({ ...visible, cards: [groceries, conflict] }, "food.example.test").resolution).toBe(
      "ambiguous",
    );
  });

  it("caps results, pages only matches and never changes the supplied snapshot", () => {
    const cards = Array.from({ length: 225 }, (_, i) => ({
      ...groceries,
      id: String(i),
      name: i % 2 ? "Other" : "Groceries",
    }));
    const state = { ...visible, cards };
    const before = JSON.stringify(state);
    const query = { kind: "card", text: "Groceries", limit: 1e5 } as const;
    const first = findTargets(state, query);
    expect(first.matches).toHaveLength(100);
    const last = findTargets(state, { ...query, cursor: first.cursor });
    expect(last.matches).toHaveLength(13);
    expect(last.matches[0]?.id).toBe("200");
    expect(last.cursor).toBeNull();
    expect(JSON.stringify(state)).toBe(before);
  });

  it("omits hidden Actions even on an exact search, and describes them only by card and name", () => {
    expect(findTargets(visible, "refresh").matches).toEqual([]);
    const card = describeTarget(visible, "list");
    expect(card?.kind === "card" && card.actions.map((a) => a.id)).toEqual(["set", "search", "ping"]);
    const hidden = { kind: "action", id: "refresh", cardId: "list" } as const;
    expect(describeTarget(visible, hidden)).toMatchObject({
      hidden: true,
      level: "control",
      actionKind: "command",
    });
    expect(describeTarget(visible, { ...hidden, cardId: "missing" })).toBeNull();
    expect(describeTarget(visible, { ...hidden, id: "constructor" })).toBeNull();
    const http = describeTarget(visible, { ...hidden, id: "ping" });
    expect(http).toMatchObject({ actionKind: "http", params: {} });
    expect(JSON.stringify([findTargets(visible), card, http, describeTarget(visible, hidden)])).not.toContain(
      "private",
    );
  });

  it("fails closed on malformed input declarations and never exports extra config keys", () => {
    const withParam = (param: unknown) => ({
      cards: [
        {
          id: "list",
          title: "Groceries",
          look: "actions",
          roomId: "home",
          placeId: null,
          configs: { actions: { set: { ...actions.set, params: { count: param } } } },
        },
      ],
      rooms: [],
    });
    const ref = { kind: "action", id: "set", cardId: "list" } as const;
    const malformed = withParam({ type: "unknown" });
    expect(describeTarget(malformed, ref)).toBeNull();
    expect(describeTarget(malformed, "list")?.actions).toEqual([]);
    expect(findTargets(malformed, { kind: "action", text: "set" })).toMatchObject({
      matches: [],
      exact: null,
    });
    expect(
      findTargets({ ...malformed, cards: [...malformed.cards, shared] }, { kind: "action", text: "set" })
        .exact,
    ).toMatchObject({ cardId: "shared" });
    expect(describeTarget(withParam({ ...params.count, secret: "private" }), ref)).toMatchObject({
      params: { count: params.count },
    });
    expect(
      JSON.stringify(describeTarget(withParam({ ...params.count, secret: "private" }), ref)),
    ).not.toContain("private");
  });
});

describe("a name as a word", () => {
  const things = [
    "Café",
    "רשימת קניות app",
    "日記 2",
    "Straße",
    "🚀 Launch Pad",
    "Photo Library!",
    "Version ½",
  ].map((label, index) => ({ id: `id-${index}`, label }));

  it("never loses a letter or a digit, so a part of a name names nothing", () => {
    for (const part of ["caf", "cafe", "app", "2", "stra-e", "version"])
      expect(named(things, part), part).toEqual([]);
    expect(things.map(({ label }) => slugOf(label))).toEqual([
      "",
      "",
      "",
      "",
      "launch-pad",
      "photo-library",
      "",
    ]);
    // An accent of its own, as macOS writes file names, and a Hebrew point are letters too. A keycap emoji is none.
    expect(["Cafe\u0301", "x\u0302 axis", "İstanbul", "שָׁלוֹם a"].map(slugOf)).toEqual(["", "", "", ""]);
    expect(["1\ufe0f\u20e3 First", "❤️ Likes", "Team 👩‍💻"].map(slugOf)).toEqual(["1-first", "likes", "team"]);
  });

  it("finds each by its whole name in any case, and by the word that stands for it", () => {
    const words = wordsFor(things);
    for (const thing of things)
      for (const word of [thing.label, thing.label.toLowerCase(), words.get(thing)!, thing.id])
        expect(named(things, word), word).toEqual([thing]);
    expect(named(things, "CAFE\u0301")).toEqual([things[0]]);
    expect([...words.values()]).toEqual([
      "Café",
      "רשימת קניות app",
      "日記 2",
      "Straße",
      "launch-pad",
      "photo-library",
      "Version ½",
    ]);
  });
});

describe("input choices", () => {
  it("keeps fixed choices typed and exposes constraints without enumerating ranges or evaluating patterns", () => {
    const item = choicesFor(params.item, {}, null);
    expectTypeOf(item.values).toEqualTypeOf<typeof params.item.values>();
    expect(item).toEqual({ kind: "enum", values: ["apples", "pears"] });
    expect(choicesFor(params.count, {}, null)).toEqual({ kind: "int", min: 0, max: 10 });
    expect(choicesFor(params.note, {}, null)).toEqual({ kind: "string", pattern: "[a-z ]+", maxLength: 256 });
    expect(choicesFor({ ...params.note, maxLength: 20 }, {}, null)).toMatchObject({ maxLength: 20 });
    expect(choicesFor({ type: "path" }, {}, null)).toEqual({ kind: "path" });
  });

  it("uses the current visible parent, never a stale selection, and distinguishes missing sources", () => {
    const input = { type: "target", query: { kind: "action", text: "set" } } as const;
    expect(choicesFor(input, {}, visible)).toEqual({ kind: "unavailable" });
    expect(choicesFor(input, { cardId: "list" }, null)).toEqual({ kind: "unavailable" });
    expect(choicesFor(input, { cardId: "list" }, visible)).toMatchObject({
      kind: "targets",
      exact: { id: "set", cardId: "list" },
    });
    expect(choicesFor(input, { cardId: "box" }, visible)).toMatchObject({
      kind: "targets",
      matches: [],
      exact: null,
    });
    expect(choicesFor({ type: "restricted" }, {}, visible)).toEqual({ kind: "restricted" });
    expect(choicesFor({ type: "target", query: { kind: "member" } }, {}, { cards: [], rooms: [] })).toEqual({
      kind: "unavailable",
    });
  });
});
