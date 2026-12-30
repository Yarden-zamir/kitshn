import { describe, expect, it } from "vitest";
import { buildGraph, validateGraph } from "./build.ts";
import { compileAccess, daemonGrants } from "./compile.ts";
import { approverProblem, mayHoldDuty } from "./guest.ts";
import { checkK105 } from "./k105.ts";
import { AT_PAGE, callerLeaves, type GraphInput, type Level, type Wire } from "./model.ts";
import { decodeOpInput } from "./ops.ts";
import { refusalSentence } from "./refusal.ts";
import {
  evaluateAnswer,
  evaluateRule,
  evaluateWireSet,
  mayAskThemselves,
  type PageOfCall,
  type Requirement,
} from "./rule.ts";
import { C, M, card, identity, leaf, onCard, onRoom, set, wire, world } from "./testkit.ts";
import { evaluateViewRule, viewRefusal, type ViewRefuse } from "./view-rule.ts";
import { buildWirePolicy } from "./wire-policy.ts";
import { firstAsked, ordinaryConditions, parseWireRequirements } from "./wire-requirements.ts";

const map = leaf("map", "view", "kitshn:map");
const dana = { ...leaf("dana", "person"), guest: true } as const;
const graphOf = (wires: readonly Wire[], more: Partial<GraphInput> = {}) =>
  buildGraph(world(wires, { ...more, members: [map, dana, ...(more.members ?? [])] }));
const need = (level: Level, op: string | null = "card.move", target = onCard("doc")) => ({
  ...target,
  level,
  op,
});
const PAGE = { id: "tab-1", change: "move doc", yes: null };
const YES = { ...PAGE, yes: { id: "tab-1", change: "move doc" } };
type ViewPage = Omit<PageOfCall, "person" | "passkey">;
interface Setup extends Partial<GraphInput> {
  readonly page?: ViewPage;
  readonly now?: number;
  readonly passkey?: boolean;
  readonly needs?: readonly Requirement[];
}
const through = (
  wires: readonly Wire[],
  caller = "alice",
  { page = PAGE, now = 0, passkey = false, needs = [need("control")], ...more }: Setup = {},
) =>
  evaluateViewRule(
    graphOf(wires, more),
    { caller: M(caller), passkey, requirements: needs, view: M("map"), page },
    now,
  );
const control = (id: string, who: string, options = {}) =>
  wire(id, onRoom("work"), who, { level: "control", ...options });

describe("access/view: the Member of a view", () => {
  it("holds only its own Wires, so what everybody gets makes it no stronger", () => {
    const graph = graphOf([
      wire("open", onRoom("work"), "everyone", { level: "use" }),
      control("own", "alice"),
    ]);
    expect([...callerLeaves(graph, M("map"))]).toEqual(["map"]);
    expect(
      through(
        [wire("open", onRoom("work"), "everyone", { level: "use" }), control("own", "alice")],
        "alice",
        {
          needs: [need("use", "files.read")],
        },
      ),
    ).toMatchObject({ verdict: "refuse", lacks: "view" });
  });

  it("joins no set and no account, and no Wire makes it an owner or an approver", () => {
    for (const home of [set("group", "map"), identity("account", "map")])
      expect(validateGraph(world([], { members: [map, home] })).map(({ issue }) => issue)).toEqual([
        "oauth-membership",
      ]);
    const top = wire("top", onRoom("kitshn"), "map", { level: "control" });
    expect(checkK105(graphOf([top]), 0)).toEqual({ ok: false, reason: "no-permanent-owner" });
    expect(mayHoldDuty(map)).toBe(false);
    expect(approverProblem(map)).toBe("A view cannot approve requests.");
    // A Wire that asks it, from wherever that came, asks nobody.
    const asks = graphOf([control("asks", "alice", { asks: "map" }), top]);
    expect(
      evaluateRule(asks, { caller: M("alice"), passkey: false, requirements: [need("control")] }, 0),
    ).toMatchObject({ verdict: "refuse" });
    const ask = { caller: M("ci"), passkey: false, approverId: M("map"), requirements: [need("control")] };
    expect(evaluateAnswer(asks, { approver: M("map"), passkey: true, ask, grant: null }, 0)).toEqual({
      verdict: "refuse",
      reason: "not-an-approver",
    });
  });

  it("proves no passkey itself and opens no address, also in a Pause", () => {
    const site = card("site", "work", { placeId: "place-edge" });
    const edge = card("place-edge", "home", {
      capabilities: { place: { version: 1, config: { kind: "edge" }, grantedBy: null } },
    });
    const wires = [control("w", "map"), control("k", "map", { needsPasskey: true })];
    const graph = graphOf(wires, { cards: [site, edge] });
    for (const mode of ["off", "pause", "lockdown"] as const) {
      expect(compileAccess(graph, C("site"), 0, mode)).toMatchObject({ allow: [], bypass: false });
      expect(daemonGrants(graph, C("app"), 0, mode).rows).toEqual([]);
    }
    const locked = graphOf([control("k", "map", { needsPasskey: true })]);
    // Without a person at a page there is no passkey, whatever the call says.
    const alone = { caller: M("map"), passkey: true, requirements: [need("control")] };
    expect(evaluateRule(locked, alone, 0)).toMatchObject({ verdict: "refuse", passkeyHelps: false });
    const at = { ...PAGE, person: M("ci"), passkey: true };
    expect(evaluateRule(locked, { ...alone, page: at }, 0)).toMatchObject({
      verdict: "refuse",
      passkeyHelps: false,
    });
  });

  it("comes from no call of member.set or wire.share", () => {
    const member = { kind: "leaf", memberId: null, name: "View: Mine", verifier: "view", externalId: "mine" };
    expect(() => decodeOpInput("member.set", member)).toThrow();
    const share = {
      ...onCard("doc"),
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
      who: [{ create: { verifier: "view", externalId: "mine@example.com" } }],
    };
    expect(() => decodeOpInput("wire.share", share)).toThrow();
  });
});

describe("access/view: the smaller of two", () => {
  it("runs only where both may, and says which of the two may not", () => {
    const both = [control("a", "alice"), control("v", "map")];
    expect(through(both)).toEqual({ verdict: "run" });
    // The view has more rights than its person, and the reverse.
    expect(through([control("v", "map")])).toMatchObject({ verdict: "refuse", lacks: "person", view: [] });
    expect(through([control("a", "alice")])).toEqual({
      verdict: "refuse",
      lacks: "view",
      person: null,
      view: [need("control")],
      passkeyHelps: false,
    });
    expect(through([])).toMatchObject({ verdict: "refuse", lacks: "both" });
    const levels = [control("a", "alice", { level: "use" }), control("v", "map")];
    expect(through(levels)).toMatchObject({ lacks: "person" });
    expect(through(levels, "alice", { needs: [need("use")] })).toEqual({ verdict: "run" });
  });

  it("names no Wire that the view would need, and gives the person the same refusal as without a view", () => {
    const wires = [control("secret", "bob"), control("v", "map", { level: "view" })];
    const refused = through(wires);
    const alone = evaluateRule(
      graphOf(wires),
      { caller: M("alice"), passkey: false, requirements: [need("control")] },
      0,
    );
    expect(refused).toEqual({
      verdict: "refuse",
      lacks: "both",
      person: alone,
      view: [need("control")],
      passkeyHelps: false,
    });
    for (const [lacks, says] of [
      ["person", 'You may not do this, but "View: Map" may.'],
      ["view", 'You may do this, but "View: Map" may not.'],
      ["both", 'This needs a share that "View: Map" does not have.'],
    ] as const)
      expect(refusalSentence(viewRefusal({ lacks, passkeyHelps: false }, "View: Map"))).toContain(says);
  });

  it("looks at each need, and lets an expired Wire count for neither", () => {
    const wires = [control("a", "alice"), wire("v", onCard("doc"), "map", { level: "control" })];
    const needs = [need("control"), need("control", "card.move", onRoom("work"))];
    expect(through(wires, "alice", { needs })).toMatchObject({ lacks: "view", view: [needs[1]] });
    const timed = [control("a", "alice", { endsAt: 10 }), control("v", "map", { endsAt: 20 })];
    expect(through(timed, "alice", { now: 9 }).verdict).toBe("run");
    expect(through(timed, "alice", { now: 10 })).toMatchObject({ lacks: "person" });
    expect(through(timed, "alice", { now: 20 })).toMatchObject({ lacks: "both" });
  });

  it("works for a guest, and for a person in a group", () => {
    const wires = [control("d", "dana"), control("t", "team"), control("v", "map")];
    expect(through(wires, "dana").verdict).toBe("run");
    expect(through(wires, "bob").verdict).toBe("run");
    expect(through(wires, "ci")).toMatchObject({ lacks: "person" });
    // No group can hold a guest, so what a group gets never reaches one.
    expect(validateGraph(world([], { members: [dana, set("mixed", "dana")] }))).toHaveLength(1);
  });

  it("takes only a Member that is a view, and gives nothing for one that is gone", () => {
    const graph = graphOf([control("a", "alice"), control("b", "bob"), control("v", "map")]);
    for (const view of ["bob", "team", "alice", "everyone", "gone"])
      expect(
        evaluateViewRule(
          graph,
          { caller: M("alice"), passkey: false, requirements: [need("control")], view: M(view), page: YES },
          0,
        ),
      ).toEqual({
        verdict: "refuse",
        lacks: "view",
        person: null,
        view: [need("control")],
        passkeyHelps: false,
      });
  });

  it("counts the passkey of the person for a Wire of the view that needs one", () => {
    const wires = [control("a", "alice"), control("v", "map", { needsPasskey: true })];
    expect(through(wires, "alice", { passkey: true })).toEqual({ verdict: "run" });
    const without = through(wires);
    expect(without).toMatchObject({ verdict: "refuse", lacks: "view", person: null, passkeyHelps: true });
    expect(refusalSentence(viewRefusal(without as ViewRefuse, "View: Map"))).toContain(
      "needs a passkey login",
    );
    // The reverse: only the Wire of the person needs it.
    const theirs = [control("a", "alice", { needsPasskey: true }), control("v", "map")];
    expect(through(theirs)).toMatchObject({ lacks: "person", passkeyHelps: true });
    expect(through(theirs, "alice", { passkey: true })).toEqual({ verdict: "run" });
    // A passkey opens nothing that nobody holds, and no token has one.
    expect(through([wires[1]!], "alice", { passkey: true })).toMatchObject({ lacks: "person" });
    expect(through([wires[0]!])).toMatchObject({ lacks: "view", passkeyHelps: false });
    const token = [control("c", "ci"), control("v", "map", { needsPasskey: true })];
    expect(through(token, "ci", { passkey: true })).toMatchObject({ lacks: "view", passkeyHelps: false });
    // Together with the question at the page, both count.
    const both = [control("a", "alice"), control("v", "map", { needsPasskey: true, asks: AT_PAGE })];
    expect(through(both, "alice", { page: YES })).toMatchObject({ lacks: "view", passkeyHelps: true });
    expect(through(both, "alice", { passkey: true })).toMatchObject({ verdict: "ask", pending: [] });
    expect(through(both, "alice", { passkey: true, page: YES })).toEqual({ verdict: "run" });
  });

  it("keeps the approvers of each apart, and the person of a view never approves where they may not", () => {
    const own = control("a", "alice", { asks: "bob" });
    const pending = (approvers: string[]) => [{ requirement: need("control"), approvers }];
    expect(through([own, control("v", "map")])).toEqual({ verdict: "ask", pending: pending(["bob"]) });
    expect(
      through([own, control("v", "map", { asks: "carol" })], "alice", {
        members: [leaf("carol", "person")],
      }),
    ).toEqual({ verdict: "ask", pending: [...pending(["bob"]), ...pending(["carol"])] });
    // For a request of the view, the person who uses it is the one who asks.
    const self = [control("a", "alice"), control("v", "map", { asks: "alice", self: false })];
    expect(through(self)).toMatchObject({ verdict: "refuse", lacks: "view" });
    expect(through([control("a", "alice"), control("v", "map", { asks: "alice" })])).toEqual({
      verdict: "ask",
      pending: pending(["alice"]),
    });
    expect(mayAskThemselves(graphOf([]), M("map"), M("alice"))).toBe(true);
  });

  it("passes on no more than either of the two holds", () => {
    const giving = (wires: readonly Wire[], page: ViewPage = PAGE, asks: string | null = null) => {
      const grant = {
        ...onCard("doc"),
        level: "control",
        ops: null,
        needsPasskey: false,
        endsAt: null,
      } as const;
      return evaluateViewRule(
        graphOf(wires),
        {
          caller: M("alice"),
          passkey: false,
          requirements: [need("control", "wire.set")],
          view: M("map"),
          page,
          grant: { ...grant, asks: asks === null ? null : M(asks) },
        },
        0,
      );
    };
    const scoped = { ops: ["wire.set"] };
    expect(giving([control("a", "alice"), control("v", "map")])).toEqual({ verdict: "run" });
    // A view that may only write Wires gives itself or somebody else nothing beyond that.
    expect(giving([control("a", "alice"), control("v", "map", scoped)])).toMatchObject({ lacks: "view" });
    expect(giving([control("a", "alice", scoped), control("v", "map")])).toMatchObject({
      lacks: "person",
      person: { reason: "grant-above-caller" },
    });
    // What it holds only with a yes at the page, it passes on with that yes.
    const asks = [control("a", "alice"), control("v", "map", scoped), control("p", "map", { asks: AT_PAGE })];
    expect(giving(asks)).toMatchObject({ verdict: "ask", pending: [], atPage: [need("control", null)] });
    expect(giving(asks, YES)).toEqual({ verdict: "run" });
    const named = [control("a", "alice"), control("v", "map", scoped), control("n", "map", { asks: "bob" })];
    expect(giving(named, YES)).toMatchObject({ lacks: "view" });
  });
});

describe("the person at the page as the approver of a Wire", () => {
  const asking = [control("a", "alice"), control("v", "map", { asks: AT_PAGE })];

  it("asks them, and one yes counts for one page and one change", () => {
    expect(through(asking)).toEqual({ verdict: "ask", pending: [], atPage: [need("control")] });
    expect(through(asking, "alice", { page: YES })).toEqual({ verdict: "run" });
    for (const other of [
      { ...YES, id: "tab-2" },
      { ...YES, change: "delete doc" },
      { ...YES, yes: { id: "tab-2", change: "move doc" } },
    ])
      expect(through(asking, "alice", { page: other })).toMatchObject({ verdict: "ask" });
  });

  it("lets a guest confirm what they may do themselves, and nobody anything else", () => {
    const wires = [control("d", "dana"), control("v", "map", { asks: AT_PAGE })];
    expect(through(wires, "dana", { page: YES })).toEqual({ verdict: "run" });
    expect(through([wires[1]!], "dana", { page: YES })).toMatchObject({ lacks: "person", view: [] });
  });

  it("never takes the place of the yes of a named approver", () => {
    const wires = [control("a", "alice", { asks: "bob" }), control("v", "map", { asks: AT_PAGE })];
    const pending = [{ requirement: need("control"), approvers: ["bob"] }];
    expect(through(wires)).toEqual({ verdict: "ask", pending, atPage: [need("control")] });
    expect(through(wires, "alice", { page: YES })).toEqual({ verdict: "ask", pending });
  });

  it("refuses a call without a page and says why, unless another Wire helps", () => {
    const graph = graphOf([control("w", "ci", { asks: AT_PAGE })]);
    const call = { caller: M("ci"), passkey: false, requirements: [need("control")] };
    expect(evaluateRule(graph, call, 0)).toMatchObject({
      verdict: "refuse",
      missing: [{ atPage: "none" }],
    });
    expect(refusalSentence({ reason: "no-page" })).toMatch(/person at the page .* has no page/);
    const helped = graphOf([control("w", "ci", { asks: AT_PAGE }), control("b", "ci", { asks: "bob" })]);
    expect(evaluateRule(helped, call, 0)).toMatchObject({
      verdict: "ask",
      pending: [{ approvers: ["bob"] }],
    });
    // A request can wait for days, and no page waits with it.
    const input = world([control("w", "ci", { asks: AT_PAGE })]);
    const policy = buildWirePolicy(input, { defaultAgeMs: 600_000, methods: () => [] });
    const none = () => false;
    const asked = {
      ...call,
      verified: none,
      answerVerified: none,
      signedCheck: () => "unavailable" as const,
    };
    expect(policy.evaluate(asked, 0)).toEqual({ verdict: "refuse", reason: "no-page" });
  });

  it("asks for an agent on the page of a person, who confirms what they may do", () => {
    const at = (person: string, wires: readonly Wire[], yes = YES.yes as PageOfCall["yes"]) =>
      evaluateRule(
        graphOf([control("w", "ci", { asks: AT_PAGE }), ...wires]),
        {
          caller: M("ci"),
          passkey: false,
          requirements: [need("control")],
          page: { ...PAGE, person: M(person), passkey: false, yes },
        },
        0,
      );
    expect(at("alice", [control("a", "alice")])).toEqual({ verdict: "run" });
    expect(at("alice", [control("a", "alice")], null)).toMatchObject({ verdict: "ask", atPage: [{}] });
    expect(at("alice", [])).toMatchObject({ verdict: "refuse", missing: [{ atPage: "cannot" }] });
    // What needs somebody else for them needs that here too.
    expect(at("alice", [control("a", "alice", { asks: "bob" })])).toEqual({
      verdict: "ask",
      pending: [{ requirement: need("control"), approvers: ["bob"] }],
    });
    // Whoever is in front of it confirms, with whatever login opened it. The kernel says which logins open a page.
    expect(at("gh", [control("g", "gh")])).toEqual({ verdict: "run" });
    expect(at("gone", [])).toMatchObject({ verdict: "refuse" });
  });

  it("is a condition like the others: nobody passes it on without, and it makes no owner", () => {
    const top = {
      ...onRoom("kitshn"),
      level: "control" as const,
      ops: null,
      needsPasskey: false,
      endsAt: null,
    };
    const graph = graphOf([wire("o", onRoom("kitshn"), "alice", { level: "control", asks: AT_PAGE })]);
    const give = (asks: Wire["asks"]) =>
      evaluateWireSet(graph, { caller: M("alice"), passkey: false, wire: { ...top, asks } }, 0).verdict;
    expect(give(null)).toBe("refuse");
    expect(give(M("bob"))).toBe("refuse");
    expect(give(AT_PAGE)).toBe("run");
    expect(checkK105(graph, 0).ok).toBe(false);
  });

  it("stays a row of its own, which an unknown field or a second approver cannot weaken", () => {
    const page = { kind: "page" } as const;
    const bob = { kind: "approval", memberId: M("bob"), self: true } as const;
    expect(parseWireRequirements([page, page])).toEqual([page]);
    expect(() => parseWireRequirements([{ ...page, memberId: "bob" }])).toThrow();
    expect(ordinaryConditions({ requirements: [page] }, 0)).toEqual({ asks: AT_PAGE, needsPasskey: false });
    // Both have to say yes, and the ordinary kernel can ask only one, so there the Wire gives nothing.
    expect(ordinaryConditions({ requirements: [bob, page] }, 0)).toBeNull();
    expect(firstAsked([page, bob])).toBe("bob");
    expect(firstAsked([page])).toBe(AT_PAGE);
  });
});
