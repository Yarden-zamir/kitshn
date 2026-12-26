import { describe, expect, it } from "vitest";
import { buildGraph, UNSEEN_APPROVER, UNSEEN_RECIPIENT, type OpInput, type Wire } from "@kitshn/core";
import { C, M, W, card, leaf, onCard, onRoom, set, wire, world } from "../../../../core/src/testkit.ts";
import { previewWire } from "./wire-preview.ts";
import { reviewKey, encodeSpec, proposedEffects, type AskSpec } from "./asks.ts";

const owner = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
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
const graphOf = (...extra: Wire[]) =>
  buildGraph(
    world([owner, wire("reading", onRoom("work"), "everyone"), ...extra], {
      cards: [journal("first"), journal("second")],
      members: [leaf("private-person", "person"), set("authors", "bob", "private-person")],
    }),
  );
const context = {
  preview: false,
  plugin: null,
  memberId: M("alice"),
  passkey: false,
  pauseMode: "off",
  now: 100,
} as const;
const propose = (changes: Partial<OpInput<"wire.set">> = {}) => ({
  op: "wire.set" as const,
  input: {
    ...onCard("first"),
    wireId: null,
    who: M("bob"),
    level: "use",
    ops: null,
    asks: null,
    endsAt: null,
    needsPasskey: false,
    ...changes,
  } as OpInput<"wire.set">,
});
const withdraw = (id: string) => ({ op: "wire.delete" as const, input: { wireId: W(id) } });
const spec: AskSpec = {
  op: "wire.set",
  text: "request",
  requirements: [],
  pending: [],
  usedAt: null,
  intent: null,
  requestedDuration: "once",
  answer: null,
  requestedWire: propose().input,
  applies: true,
};

describe("read-only Wire preview", () => {
  it("offers a Wire to Anyone who signs in on a Site on Cloudflare only (access/signed-in)", () => {
    const who = M("all:signed-in");
    const graph = buildGraph(
      world([owner], {
        cards: [journal("first"), card("plain", "work", { capabilities: {} })],
        members: [set(who)],
      }),
    );
    const bad = { kind: "blocked", reason: "invalid-wire" };
    const at = (changes: Partial<OpInput<"wire.set">>) =>
      previewWire(graph, propose({ who, ...changes }), context);
    expect(at({})).not.toMatchObject(bad);
    for (const changes of [
      { level: "control" },
      { ops: ["card.read"] },
      { needsPasskey: true },
      { asks: M("bob") },
      { who: M("bob"), asks: who },
      onCard("plain"),
      onRoom("work"),
    ] as Partial<OpInput<"wire.set">>[])
      expect(at(changes), JSON.stringify(changes)).toMatchObject(bad);
  });

  it.each(["wire.set", "wire.delete"] as const)(
    "binds %s approval to nested Cards and the Wire that it replaces, and to nothing else of them (#786)",
    (op) => {
      const review = (cards: ReturnType<typeof card>[], extra: Wire[] = []) =>
        reviewKey(
          buildGraph(world([owner, ...extra], { cards })),
          { argsHash: "test", caller: "bob", approver: "alice" },
          { ...spec, op, wire: "old", requirements: [{ ...onRoom("work"), level: "control", op }] },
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
  it("includes nested Everyone grants and keeps explicit public Site policy separate from scoped access", () => {
    const graph = buildGraph(
      world([owner], {
        cards: [journal("first")],
        members: [set("open", "everyone"), set("crew", "open", "bob")],
      }),
    );
    const preview = previewWire(
      graph,
      propose({ ...onRoom("work"), who: M("crew"), level: "view" }),
      context,
    );
    if (preview.kind !== "direct") throw Error("expected direct");
    const site = preview.targets.find((t) => t.target.targetId === "first");
    expect(site?.current.site?.public).toBe(false);
    expect(site?.resulting.site).toMatchObject({
      public: true,
      collections: [{ publicRead: true }, { publicRead: false }],
    });
    expect(site?.resulting.grants).toContainEqual(
      expect.objectContaining({ who: "crew", leafId: "everyone", inherited: true }),
    );
    const scoped = previewWire(
      graph,
      propose({ ...onRoom("work"), who: M("crew"), ops: ["files.write"] }),
      context,
    );
    if (scoped.kind !== "direct") throw Error("expected scoped");
    expect(scoped.targets.find((t) => t.target.targetId === "first")?.resulting.site?.public).toBe(false);
  });
  it("keeps the two public journals independent and shares the Ask's effects", () => {
    const graph = graphOf();
    const first = previewWire(graph, propose(), context);
    const second = previewWire(
      graph,
      propose({
        ...onCard("second"),
        ops: ["files.write"],
        needsPasskey: true,
        asks: M("alice"),
        endsAt: 200,
      }),
      context,
    );
    expect(first).toMatchObject({
      kind: "direct",
      partial: false,
      targets: [
        {
          target: onCard("first"),
          resulting: {
            site: {
              public: true,
              queries: [
                { name: "totals", level: "view", publicRead: true },
                { name: "staff", level: "control", publicRead: false },
              ],
              plainLogin: expect.arrayContaining(["bob"]),
              collections: [
                { name: "posts", publicRead: true, rules: { update: "author | control" } },
                { name: "drafts", publicRead: false },
              ],
            },
          },
        },
      ],
    });
    if (first.kind !== "direct" || second.kind !== "direct") throw Error("expected direct grants");
    expect(proposedEffects(graph, spec, 100).lines.map((line) => line.text)).toEqual([...first.effects]);
    expect(first.effects[0]).toContain("can use");
    expect(second.targets).toHaveLength(1);
    expect(second.targets[0]?.target).toEqual(onCard("second"));
    expect(second.targets[0]?.resulting.site?.plainLogin).not.toContain("bob");
    expect(second.targets[0]?.resulting.grants.find((g) => g.leafId === "bob")).toMatchObject({
      wireId: null,
      ops: ["files.write"],
      asks: "alice",
      needsPasskey: true,
      endsAt: 200,
    });
    expect(graph.wires.size).toBe(2);
  });

  it("shows inherited Site changes for both journals on Room withdrawal", () => {
    const review = previewWire(graphOf(), withdraw("reading"), context);
    if (review.kind !== "direct") throw Error("expected direct");
    expect(
      review.targets
        .filter((t) => t.current.site)
        .map((t) => [t.target.targetId, t.current.site?.public, t.resulting.site?.public]),
    ).toEqual([
      ["first", true, false],
      ["second", true, false],
    ]);
    for (const target of review.targets.filter((t) => t.current.site)) {
      expect(target.current.site?.queries[0]?.publicRead).toBe(true);
      expect(target.resulting.site?.queries[0]?.publicRead).toBe(false);
    }
    expect(review.effects.join(" ")).toContain("Remove");
  });
  it("distinguishes a removed Wire from a Wire outside a partial view", () => {
    const expectedWire = wire("gone", onCard("first"), "bob");
    expect(previewWire(graphOf(), withdraw("gone"), { ...context, expectedWire })).toEqual({
      kind: "blocked",
      reason: "stale",
    });
    expect(
      previewWire(graphOf(), withdraw("gone"), { ...context, memberId: M("bob"), expectedWire }),
    ).toEqual({ kind: "unavailable" });
  });
  it("shows the approval still required after caller proof", () => {
    const graph = graphOf(
      wire("ask-key", onCard("first"), "bob", {
        level: "control",
        ops: ["wire.set"],
        asks: "alice",
        needsPasskey: true,
      }),
    );
    expect(previewWire(graph, propose(), { ...context, memberId: M("bob") })).toMatchObject({
      kind: "caller-proof",
      afterProof: { kind: "approval", approverId: "alice", oneUse: true },
    });
  });
  it("names a person by their address only to somebody who manages all Members", () => {
    const dana = { ...leaf("dana", "person", "dana@example.com"), name: "dana@example.com" };
    const graph = buildGraph(
      world(
        [
          owner,
          wire("kims", onRoom("work"), "kim", { level: "control" }),
          wire("sees", onRoom("kitshn"), "kim", { level: "control", ops: ["state.read"] }),
        ],
        {
          cards: [journal("first")],
          members: [leaf("kim", "person"), dana, set("friends", "dana", "kim")],
        },
      ),
    );
    const effects = (memberId: string) => {
      const preview = previewWire(graph, propose({ who: M("dana") }), { ...context, memberId: M(memberId) });
      return "effects" in preview ? preview.effects.join(" ") : preview.kind;
    };
    expect(effects("alice")).toContain("dana@example.com can use first");
    expect(effects("kim")).toContain("dana can use first");
  });
  it("lists a login once even with overlapping grants and explains replacement", () => {
    const graph = graphOf(wire("edit", onCard("first"), "bob", { level: "use" }));
    const review = previewWire(graph, propose({ needsPasskey: true, level: "control" }), context);
    if (review.kind !== "direct") throw Error("expected direct");
    expect(review.targets[0]?.resulting.site?.plainLogin.filter((id) => id === "bob")).toHaveLength(1);
    expect(previewWire(graph, propose({ wireId: W("edit"), level: "view" }), context)).toMatchObject({
      effects: expect.arrayContaining([expect.stringContaining("Replace")]),
    });
  });

  it("withdraws only the exact Wire and keeps inherited public reading and the other grant", () => {
    const direct = wire("editor", onCard("first"), "bob", { level: "use" });
    const graph = graphOf(direct, wire("shared", onRoom("work"), "bob"));
    const preview = previewWire(graph, withdraw("editor"), { ...context, expectedWire: direct });
    if (preview.kind !== "direct") throw Error("expected withdrawal");
    const impact = preview.targets[0]!;
    expect(impact.current.site?.plainLogin).toContain("bob");
    expect(impact.resulting.site?.plainLogin).not.toContain("bob");
    expect(impact.resulting.site?.collections[0]?.publicRead).toBe(true);
    expect(impact.resulting.grants.filter((g) => g.leafId === "bob")).toMatchObject([
      { wireId: "shared", inherited: true, level: "view" },
    ]);
    expect(
      previewWire(graph, withdraw("editor"), { ...context, expectedWire: { ...direct, endsAt: 123 } }),
    ).toEqual({ kind: "blocked", reason: "stale" });
    expect(previewWire(graphOf(), withdraw("editor"), context)).toEqual({ kind: "unavailable" });
  });

  it("checks the actual approver, caller coverage and exact pending proposal without exposing other requests", () => {
    const ask = wire("agent", onCard("first"), "ci", { level: "control", ops: ["wire.set"], asks: "alice" });
    const known = wire("visible", onCard("first"), "bob");
    const caller = { ...context, memberId: M("ci") };
    const pending = {
      caller: "ci",
      state: "pending",
      expiresAt: 200,
      id: "match",
      spec: encodeSpec(spec),
    } as const;
    const graph = graphOf(
      ask,
      known,
      wire("map", onRoom("kitshn"), "ci", { level: "control", ops: ["state.read"] }),
    );
    expect(
      previewWire(graph, propose(), {
        ...caller,
        pending: [
          pending,
          { ...pending, id: "other", caller: "bob" },
          { ...pending, id: "past", expiresAt: 100 },
        ],
      }),
    ).toMatchObject({ kind: "approval", oneUse: true, approverId: "alice", pendingProposals: ["match"] });
    expect(previewWire(graph, propose({ wireId: known.id }), caller)).toEqual({
      kind: "blocked",
      reason: "above-caller",
    });
    expect(previewWire(graphOf({ ...ask, asks: M("bob") }), propose(), caller)).toEqual({
      kind: "blocked",
      reason: "no-approver",
    });
    expect(previewWire(graphOf({ ...ask, asks: null }), propose({ who: M("ci") }), caller)).toEqual({
      kind: "blocked",
      reason: "above-caller",
    });
  });

  it("does not identify hidden members, Wires, targets or set contents in partial views", () => {
    const caller = { ...context, memberId: M("bob") };
    const graph = graphOf(
      wire("controller", onCard("first"), "bob", { level: "control" }),
      wire("group", onCard("first"), "authors"),
      wire("hidden", onCard("box"), "private-person"),
    );
    const result = previewWire(graph, propose({ who: M("authors") }), caller);
    expect(result).toMatchObject({
      kind: "direct",
      partial: true,
      effects: [],
      targets: [{ current: { site: null }, resulting: { site: null } }],
    });
    expect(JSON.stringify(result)).not.toMatch(/private-person|person:|hidden|owner|externalId|totals|staff/);
    for (const call of [
      withdraw("hidden"),
      withdraw("missing"),
      propose(onCard("box")),
      propose(onCard("missing")),
    ])
      expect(previewWire(graph, call, caller)).toEqual({ kind: "unavailable" });
    for (const [field, note] of [
      ["who", UNSEEN_RECIPIENT],
      ["asks", UNSEEN_APPROVER],
    ] as const) {
      const [hidden, missing] = ["private-person", "missing"].map((id) => {
        const view = previewWire(graph, propose({ [field]: M(id) }), caller);
        expect(view).toMatchObject({ kind: "direct", effects: [note] });
        return JSON.stringify(view)
          .replaceAll(id, "x")
          .replace(/"impactId":"[^"]*"/, "");
      });
      expect(hidden).toBe(missing);
    }
  });

  it("keeps approver proof separate from the caller's and checks the login projection for an op filter alone", () => {
    const graph = graphOf(
      wire("ask", onCard("first"), "bob", { level: "control", ops: ["wire.set"], asks: "private-person" }),
      wire("prove", onCard("first"), "private-person", { level: "control", needsPasskey: true }),
    );
    expect(previewWire(graph, propose(), { ...context, memberId: M("bob"), passkey: true })).toMatchObject({
      kind: "approval",
      oneUse: true,
      approverNeedsPasskey: true,
    });
    const narrow = previewWire(graph, propose({ ops: ["files.write"] }), context);
    if (narrow.kind !== "direct") throw Error("expected direct grant");
    expect(narrow.targets[0]?.resulting.site?.plainLogin).not.toContain("bob");
    const keyed = previewWire(graph, propose({ needsPasskey: true }), context);
    if (keyed.kind !== "direct") throw Error("expected direct grant");
    expect(keyed.targets[0]?.resulting.site?.passkeyLogin).toContain("bob");
  });

  it("withholds results for sessions whose extra restrictions are outside the graph", () => {
    for (const restricted of [
      { preview: true },
      { plugin: { name: "example", placeId: C("box") } },
      { memberId: M("everyone") },
    ])
      expect(previewWire(graphOf(), propose(), { ...context, ...restricted })).toEqual({
        kind: "unavailable",
      });
  });

  it("shows both targets for an exact replacement and drops ineligible passkey recipients", () => {
    const existing = wire("editor", onCard("first"), "bob", { level: "use" });
    const graph = graphOf(existing);
    const result = previewWire(
      graph,
      propose({ ...onCard("second"), wireId: existing.id, who: M("ci"), needsPasskey: true }),
      context,
    );
    if (result.kind !== "direct") throw Error("expected direct edit");
    expect(result.effects).toEqual(["Replace the Wire of bob: can use first, with no end"]);
    expect(result.targets.map((t) => t.target.targetId)).toEqual(["second", "first"]);
    for (const target of result.targets)
      expect(target.resulting.grants.some((g) => g.wireId === existing.id)).toBe(false);
  });

  it("rechecks expiry, caller proof, Pause and the last owner", () => {
    const graph = graphOf(
      wire("key", onCard("first"), "bob", { level: "control", needsPasskey: true, endsAt: 200 }),
    );
    const caller = { ...context, memberId: M("bob") };
    const grant = propose({ endsAt: 150 });
    expect(previewWire(graph, propose(), caller)).toMatchObject({ kind: "blocked", reason: "above-caller" });
    expect(previewWire(graph, grant, caller)).toMatchObject({
      kind: "caller-proof",
      afterProof: { kind: "direct" },
    });
    expect(previewWire(graph, grant, { ...caller, passkey: true }).kind).toBe("direct");
    expect(previewWire(graph, grant, { ...caller, now: 150 })).toMatchObject({ reason: "invalid-expiry" });
    expect(previewWire(graph, propose(), { ...context, pauseMode: "lockdown" })).toMatchObject({
      reason: "paused",
    });
    expect(previewWire(graph, withdraw("owner"), context)).toEqual({
      kind: "blocked",
      reason: "owner-lockout",
    });
    expect(previewWire(graph, withdraw("key"), { ...context, pauseMode: "lockdown" })).toMatchObject({
      kind: "direct",
      targets: [
        { resulting: { site: { public: false, queries: [{ publicRead: false }, { publicRead: false }] } } },
      ],
    });
  });
});
