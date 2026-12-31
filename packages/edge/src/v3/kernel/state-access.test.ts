import { afterEach, describe, expect, it, vi } from "vitest";
import { KERNEL_SETS, buildGraph, type Graph, type Wire } from "@kitshn/core";
import { M, card, onCard, onRoom, set, wire, world } from "../../../../core/src/testkit.ts";
import { createRegistry } from "../plugins/registry.ts";
import * as graph from "./graph.ts";
import { introspectionPlugins, type IntrospectSource } from "./introspect.ts";
import { NO_ASK_HINT, runOp } from "./op.ts";

const owner = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
const inherited = wire("reading", onRoom("work"), "bob");
const direct = wire("editing", onCard("app"), "bob", {
  level: "use",
  ops: ["files.write"],
  asks: "alice",
  needsPasskey: true,
  endsAt: 200,
});
const { id, ...held } = direct;
afterEach(() => vi.restoreAllMocks());

function graphIs(next: Graph) {
  vi.spyOn(graph, "loadGraph").mockReturnValue(next);
  vi.spyOn(graph, "wholeGraph").mockReturnValue(next);
}

function fixture(extra: Wire[] = [], pause = "off") {
  graphIs(buildGraph(world([owner, inherited, direct, ...extra])));
  const sql = {
    exec(query: string, key: string) {
      if (query.startsWith("SELECT value FROM meta") && key === "pause_mode")
        return { toArray: () => [{ value: pause }] };
      throw new Error("Unexpected database access");
    },
  } as unknown as SqlStorage;
  const registry = createRegistry(introspectionPlugins({ sql } as IntrospectSource));
  const run = async (input: object, viewer = "alice", passkey = false) => {
    const outcome = await runOp(
      {
        sql,
        transactionSync() {
          throw new Error("Unexpected write");
        },
      },
      { memberId: M(viewer), preview: false, passkey, ask: NO_ASK_HINT, plugin: null },
      "state.access",
      { _passive: true, ...input },
      100,
      { registry, passive: true, body: null },
    );
    expect(outcome.events).toEqual([]);
    if (!outcome.result.ok) throw new Error(JSON.stringify(outcome.result));
    return outcome.result.data;
  };
  return { run, registry };
}

describe("passive state.access", () => {
  it("limits Room access and impact to the original visible descendants, even through a Folder", async () => {
    const { run } = fixture();
    expect(await run({ roomId: "private" })).toMatchObject({ canInvite: false, canRemove: false });
    expect(await run({ roomId: "work" })).toMatchObject({
      kind: "room",
      canInvite: true,
      canRemove: true,
      canEnroll: true,
      partial: false,
      descendants: [{ target: onRoom("proj") }, { target: onCard("app") }, { target: onCard("doc") }],
    });
    graphIs(buildGraph(world([owner, direct])));
    const limited = await run({ roomId: "work" }, "bob");
    expect(limited).toMatchObject({
      kind: "room",
      canInvite: false,
      canRemove: false,
      canEnroll: false,
      partial: true,
      descendants: [{ target: onRoom("proj") }, { target: onCard("app"), site: null }],
    });
    expect(JSON.stringify(limited)).not.toMatch(/"doc"|"owner"/);
    expect(await run({ roomId: "home" }, "bob")).toEqual(await run({ roomId: "missing" }, "bob"));
    const control = wire("manage", onRoom("work"), "bob", { level: "control" });
    graphIs(buildGraph(world([owner, control, direct])));
    const theirs = await run({ roomId: "work" }, "bob");
    expect(theirs).toMatchObject({
      canInvite: true,
      partial: true,
      descendants: [{ target: onRoom("proj") }, { target: onCard("app") }, { target: onCard("doc") }],
    });
    expect(JSON.stringify(theirs)).not.toContain('"owner"');
  });

  it("reports named query audiences only in a full view", async () => {
    const { run } = fixture();
    const app = card("reportsite", "work", {
      capabilities: {
        workload: { version: 1, config: { driver: "site", file: "reportsite" }, grantedBy: null },
        data: {
          version: 1,
          config: { queries: { privatecount: { sql: "SELECT 1 AS secretcolumn", level: "use" } } },
          grantedBy: null,
        },
      },
    });
    graphIs(
      buildGraph(
        world([owner, inherited, wire("public", onCard("reportsite"), "everyone", { level: "use" })], {
          cards: [app],
        }),
      ),
    );
    const full = await run({ cardId: "reportsite" });
    expect(full).toMatchObject({
      site: { queries: [{ name: "privatecount", level: "use", publicRead: true }] },
    });
    expect(JSON.stringify(full)).not.toContain("secretcolumn");
    const partial = await run({ cardId: "reportsite" }, "bob");
    expect(partial).toMatchObject({ partial: true, site: null });
    expect(JSON.stringify(partial)).not.toContain("privatecount");
  });
  it("names whoever signs in only in the Wires, where kitshn show looks for it", async () => {
    const { run } = fixture();
    const site = card("site", "work", {
      capabilities: { workload: { version: 1, config: { driver: "site" }, grantedBy: null } },
    });
    const open = wire("logins", onCard("site"), KERNEL_SETS.signedIn.id);
    graphIs(
      buildGraph(world([owner, inherited, open], { cards: [site], members: [set(KERNEL_SETS.signedIn.id)] })),
    );
    const full = (await run({ cardId: "site" })) as { wires: Wire[]; grants: object[]; partial: boolean };
    expect(full.partial).toBe(false);
    expect(full.wires.map(({ who }) => who)).toEqual([KERNEL_SETS.signedIn.id]);
    expect(JSON.stringify(full.grants)).not.toContain(KERNEL_SETS.signedIn.id);
  });

  it("requires an explicit passive marker and answers no question about a call", () => {
    const { registry } = fixture();
    for (const input of [
      { cardId: "app" },
      { _passive: false, cardId: "app" },
      { _passive: true, call: { op: "wire.set", input: { ...held, wireId: null } } },
      { _passive: true, call: { op: "wire.delete", input: { wireId: id } } },
    ])
      expect(() => registry.prepare("state.access", input)).toThrow();
  });
  it("says what each kind of share opens on a public Site, also through a group in a group", async () => {
    const { run } = fixture();
    const site = card("site", "work", {
      capabilities: {
        workload: { version: 1, config: { driver: "site", file: "site" }, grantedBy: null },
        data: {
          version: 1,
          config: { collections: { posts: {}, drafts: { rules: { read: "author" } } } },
          grantedBy: null,
        },
      },
    });
    const look = async (...shares: Wire[]) => {
      const members = [set("open", "everyone"), set("crew", "open", "bob")];
      graphIs(buildGraph(world([owner, ...shares], { cards: [site], members })));
      return (await run({ cardId: "site" })) as { site: Record<string, unknown>; grants: object[] };
    };
    const open = await look(wire("all", onRoom("work"), "crew"));
    expect(open.site).toMatchObject({
      public: true,
      collections: [{ publicRead: true }, { publicRead: false }],
    });
    expect(open.grants).toContainEqual(
      expect.objectContaining({ who: "crew", leafId: "everyone", inherited: true }),
    );
    const scoped = await look(wire("all", onRoom("work"), "crew", { ops: ["files.write"] }));
    expect(scoped.site).toMatchObject({ public: false, plainLogin: expect.not.arrayContaining(["bob"]) });
    const keyed = await look(wire("key", onCard("site"), "bob", { level: "use", needsPasskey: true }));
    expect(keyed.site).toMatchObject({ public: false, passkeyLogin: expect.arrayContaining(["bob"]) });
  });
  it("returns complete visible Wires, their active grants and the exact card only", async () => {
    const hidden = wire("private", onCard("app"), "ci");
    const { run } = fixture([hidden]);
    const lookup = { cardId: "app" };
    expect(await run(lookup)).toMatchObject({
      kind: "card",
      caller: "alice",
      partial: false,
      wires: [direct, hidden],
      inheritedWires: [inherited, owner],
    });
    const mine = await run(lookup, "bob");
    expect(mine).toMatchObject({
      kind: "card",
      caller: "bob",
      partial: true,
      directWiresComplete: false,
      cardId: "app",
      wires: [direct],
      inheritedWires: [inherited],
      site: null,
      grants: expect.arrayContaining([
        expect.objectContaining({
          wireId: id,
          inherited: false,
          ops: direct.ops,
          asks: "alice",
          endsAt: 200,
          needsPasskey: true,
        }),
        expect.objectContaining({ wireId: "reading", inherited: true }),
      ]),
    });
    expect(JSON.stringify(mine)).not.toContain("private");
    for (const cardId of ["box", "absent"])
      expect(await run({ cardId }, "bob")).toEqual({ kind: "unavailable", caller: "bob", partial: true });
  });
  it("keeps group membership private even for the card controller", async () => {
    const { run } = fixture([
      wire("manage", onCard("app"), "bob", { level: "control" }),
      wire("group", onCard("app"), "team"),
    ]);
    const data = await run({ cardId: "app" }, "bob");
    expect(data).toMatchObject({
      partial: true,
      directWiresComplete: true,
      grants: expect.arrayContaining([expect.objectContaining({ leafId: "bob", who: "team" })]),
    });
    expect(JSON.stringify(data)).not.toContain('"leafId":"alice"');
  });
  it("does not offer proof-only actions to a token", async () => {
    const { run } = fixture([
      wire("read", onRoom("kitshn"), "ci", { ops: ["state.read"] }),
      wire("proof", onRoom("kitshn"), "ci", { level: "control", needsPasskey: true }),
    ]);
    expect(await run({ cardId: "app" }, "ci")).toMatchObject({
      canInvite: false,
      canRemove: false,
      canEnroll: false,
    });
  });
  it("does not offer a removal requiring approval while paused", async () => {
    const { run } = fixture(
      [wire("ask", onCard("app"), "bob", { level: "control", asks: "alice" })],
      "pause",
    );
    expect(await run({ cardId: "app" }, "bob")).toMatchObject({ canRemove: false });
  });
  it("uses the current Pause without mutating or spending consent", async () => {
    const { run } = fixture([], "lockdown");
    expect(await run({ cardId: "app" })).toMatchObject({
      canInvite: false,
      canRemove: true,
      canEnroll: false,
    });
  });
});
