import { describe, expect, expectTypeOf, it } from "vitest";
import { buildGraph, validateGraph } from "./build.ts";
import { effectiveAudience } from "./audience.ts";
import { compileAccess, daemonGrants, doorProjection } from "./compile.ts";
import { checkK105 } from "./k105.ts";
import { VERIFIERS, type Wire } from "./model.ts";
import { decodeOpInput, type OpInput } from "./ops.ts";
import { evaluateAnswer, evaluateRule } from "./rule.ts";
import { C, M, identity, leaf, onCard, onRoom, set, wire, world } from "./testkit.ts";

const client = leaf("client", "oauth");
const crew = set("crew", client.id);
const graphWith = (...wires: Wire[]) => buildGraph(world(wires, { members: [client, crew] }));
const doc = onCard("doc");
const read = { ...doc, level: "view", op: "state.read" } as const;
const request = { caller: client.id, passkey: false, requirements: [read] };
const verdict = (...wires: Wire[]) => evaluateRule(graphWith(...wires), request, 1).verdict;

describe("a connected app", () => {
  it("runs by the one rule: its own Wires, its groups and what Everyone gets", () => {
    expect(verdict()).toBe("refuse");
    expect(verdict(wire("own", doc, client.id, { level: "view" }))).toBe("run");
    expect(verdict(wire("room", onRoom("kitshn"), client.id, { level: "view" }))).toBe("run");
    expect(verdict(wire("crew", doc, "crew", { level: "view" }))).toBe("run");
    expect(verdict(wire("all", doc, "everyone", { level: "view" }))).toBe("run");
    // Every condition of the Wire counts, and nothing beside it.
    expect(verdict(wire("over", doc, client.id, { level: "view", endsAt: 1 }))).toBe("refuse");
    expect(verdict(wire("other", doc, client.id, { level: "view", ops: ["jobs.list"] }))).toBe("refuse");
    const owner = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
    expect(verdict(owner, wire("asks", doc, client.id, { level: "view", asks: M("alice") }))).toBe("ask");
  });

  it("never gets a Wire that needs a passkey, because it cannot prove one", () => {
    const keyed = graphWith(wire("keyed", doc, client.id, { level: "view", needsPasskey: true }));
    expect(effectiveAudience(keyed, doc, 1).grants).toEqual([]);
    for (const passkey of [false, true])
      expect(evaluateRule(keyed, { ...request, passkey }, 1).verdict).toBe("refuse");
  });

  it("stays out of Access, doors and the rows of a machine, which cannot check its proof", () => {
    const graph = graphWith(wire("top", onRoom("kitshn"), client.id, { level: "control" }));
    expect(effectiveAudience(graph, doc, 1).grants).toMatchObject([{ leafId: client.id }]);
    expect(compileAccess(graph, C("doc"), 1)).toMatchObject({ allow: [], bypass: false });
    expect(daemonGrants(graph, C("doc"), 1).rows).toEqual([]);
    expect(doorProjection(graph, C("doc"), 1)).toMatchObject({ openToAll: false, people: [] });
  });

  it("has no duty: it is no owner and approves nothing, also inside a group", () => {
    const top = wire("top", onRoom("kitshn"), client.id, { level: "control" });
    const graph = graphWith(top, wire("ci", doc, "ci", { level: "view", asks: crew.id }));
    expect(checkK105(graph, 1).ok).toBe(false);
    const ask = { caller: M("ci"), passkey: false, approverId: crew.id, requirements: [read] };
    expect(evaluateRule(graph, ask, 1).verdict).toBe("refuse");
    expect(evaluateAnswer(graph, { approver: client.id, passkey: false, grant: null, ask }, 1).verdict).toBe(
      "refuse",
    );
  });

  it("comes only from its connection, and belongs to no account", () => {
    expect(VERIFIERS).toContain(client.verifier);
    type Manual = Extract<OpInput<"member.set">, { kind: "leaf" }>;
    expectTypeOf<"oauth">().not.toExtend<Manual["verifier"]>();
    const { name, externalId, verifier } = client;
    expect(() =>
      decodeOpInput("member.set", { kind: "leaf", memberId: null, name, externalId, verifier }),
    ).toThrow();
    expect(validateGraph(world([], { members: [client, identity("me", client.id)] }))).toEqual([
      { issue: "oauth-membership", memberId: M("me"), leafId: client.id },
    ]);
  });
});
