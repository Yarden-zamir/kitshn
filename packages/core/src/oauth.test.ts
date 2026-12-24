import { describe, expect, expectTypeOf, it } from "vitest";
import { buildGraph, validateGraph } from "./build.ts";
import { effectiveAudience } from "./audience.ts";
import { compileAccess, daemonGrants, doorProjection } from "./compile.ts";
import { checkK105 } from "./k105.ts";
import { callerLeaves, canUsePasskey, VERIFIERS, type Wire } from "./model.ts";
import { decodeOpInput, type OpInput } from "./ops.ts";
import { evaluateAnswer, evaluateOAuthRule, evaluateRule, holdsGrant } from "./rule.ts";
import { C, M, identity, leaf, onCard, onRoom, set, wire, world } from "./testkit.ts";

const client = leaf("client", "oauth");
const graphWith = (...wires: Wire[]) => buildGraph(world(wires, { members: [client] }));
const doc = onCard("doc");
const read = { ...doc, level: "view", op: "card.read" } as const;
const request = { caller: client.id, passkey: false, requirements: [read] };
const grant = wire("read", doc, client.id, { ops: [read.op], endsAt: 10 });

describe("OAuth Members", () => {
  it("recognizes stored leaves but excludes them from manual creation and membership", () => {
    expect(VERIFIERS).toContain(client.verifier);
    type Manual = Extract<OpInput<"member.set">, { kind: "leaf" }>;
    expectTypeOf<"oauth">().not.toExtend<Manual["verifier"]>();
    expect(() =>
      decodeOpInput("member.set", {
        kind: "leaf",
        memberId: null,
        name: client.name,
        externalId: client.externalId,
        verifier: client.verifier,
      }),
    ).toThrow();
    for (const group of [identity("group", client.id), set("group", client.id)])
      expect(validateGraph(world([], { members: [client, group] }))).toEqual([
        { issue: "oauth-membership", memberId: group.id, leafId: client.id },
      ]);
  });

  it("allows only the exact direct read until expiry, outside ordinary calls", () => {
    const graph = graphWith(grant);
    expect(evaluateOAuthRule(graph, request, 9).verdict).toBe("run");
    expect(evaluateRule(graph, request, 9)).toMatchObject({
      verdict: "refuse",
      missing: [{ conferredBy: [] }],
    });
    expect(evaluateRule(graph, { ...request, caller: M("ci") }, 9)).toMatchObject({
      verdict: "refuse",
      missing: [{ conferredBy: [] }],
    });
    expect(evaluateOAuthRule(graph, request, 10).verdict).toBe("refuse");
    for (const caller of ["alice", "everyone", "team", "missing"])
      expect(evaluateOAuthRule(graph, { ...request, caller: M(caller) }, 9).verdict).toBe("refuse");
    for (const requirements of [
      [],
      [read, { ...read, ...onCard("app") }],
      [{ ...read, op: null }],
      [{ ...read, op: "state.read" }],
    ])
      expect(evaluateOAuthRule(graph, { ...request, requirements }, 9).verdict).toBe("refuse");
    expect(evaluateOAuthRule(graph, { ...request, passkey: true }, 9).verdict).toBe("refuse");
  });

  it("rejects broader, inherited, conditional and anonymous grants", () => {
    for (const change of [
      { ops: null },
      { ops: ["*"] },
      { ops: ["card.*"] },
      { ops: [read.op, "secrets.read.key"] },
      { endsAt: null },
      { level: "control" },
      { level: "use" },
      { asks: M("alice") },
      { needsPasskey: true },
      { who: M("everyone") },
      onRoom("work"),
      onRoom("kitshn"),
    ] as const)
      expect(evaluateOAuthRule(graphWith({ ...grant, ...change }), request, 1).verdict).toBe("refuse");
  });

  it("never grants reach, ownership, approval or delegation, even with public control", () => {
    const top = wire("admin", onRoom("kitshn"), client.id, { level: "control" });
    const graph = graphWith(top, grant);
    expect(canUsePasskey(client.verifier)).toBe(false);
    expect(effectiveAudience(graph, doc, 1).grants).toEqual([]);
    expect(compileAccess(graph, C("doc"), 1)).toMatchObject({ allow: [], bypass: false });
    expect(daemonGrants(graph, C("doc"), 1).rows).toEqual([]);
    expect(doorProjection(graph, C("doc"), 1)).toMatchObject({ openToAll: false, people: [] });
    expect(checkK105(graph, 1).ok).toBe(false);

    const shared = graphWith(top, wire("public", doc, "everyone", { level: "control" }));
    expect(callerLeaves(shared, client.id).size).toBe(0);
    expect(evaluateRule(shared, request, 1)).toMatchObject({ verdict: "refuse", passkeyHelps: false });
    expect(evaluateRule(shared, { ...request, caller: M("ci") }, 1).verdict).toBe("run");
    expect(holdsGrant(shared, client.id, true, grant, 1)).toBe(false);
    expect(
      evaluateAnswer(
        shared,
        {
          approver: M("alice"),
          passkey: false,
          grant,
          ask: { caller: client.id, passkey: false, approverId: M("alice"), requirements: [read] },
        },
        1,
      ).verdict,
    ).toBe("refuse");
    expect(
      evaluateAnswer(
        shared,
        {
          approver: client.id,
          passkey: true,
          grant: null,
          ask: { caller: M("alice"), passkey: false, approverId: M("everyone"), requirements: [read] },
        },
        1,
      ).verdict,
    ).toBe("refuse");
  });
});
