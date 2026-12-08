import { describe, expect, it } from "vitest";
import { effectiveAudience } from "./audience.ts";
import { buildGraph, validateGraph } from "./build.ts";
import { compileAccess } from "./compile.ts";
import { checkK105 } from "./k105.ts";
import { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, MissingError, leavesOf, principalOf } from "./model.ts";
import { evaluateRule } from "./rule.ts";
import { C, M, identity, leaf, onCard, onRoom, set, wire, world } from "./testkit.ts";

// `yarden` is one person behind an email (alice) and a phone token (phone).
const phone = leaf("phone", "token");
const yarden = identity("yarden", "alice", "phone");

describe("identity invariants", () => {
  it("accepts an identity of leaves, and an identity inside a set", () => {
    expect(validateGraph(world([], { members: [phone, yarden, set("family", "yarden", "bob")] }))).toEqual(
      [],
    );
  });

  it("refuses a set, another identity or everyone inside an identity, and a missing leaf", () => {
    const issues = validateGraph(
      world([], {
        members: [
          phone,
          identity("inner", "phone"),
          identity("outer", "team", "inner", EVERYONE_MEMBER_ID, "ghost"),
        ],
      }),
    );
    expect(issues).toEqual(
      expect.arrayContaining([
        { issue: "identity-holds-non-leaf", identityId: "outer", memberId: "team" },
        { issue: "identity-holds-non-leaf", identityId: "outer", memberId: "inner" },
        { issue: "identity-holds-non-leaf", identityId: "outer", memberId: EVERYONE_MEMBER_ID },
        { issue: "missing-reference", noun: "member", id: "outer", field: "leafIds", ref: "ghost" },
      ]),
    );
  });

  it("keeps a leaf in at most one identity", () => {
    expect(
      validateGraph(world([], { members: [phone, yarden, identity("other", "phone", "bob")] })),
    ).toContainEqual({ issue: "leaf-in-two-identities", leafId: "phone", identityIds: ["yarden", "other"] });
  });

  it("expands an identity to its leaves, also through a set", () => {
    const graph = buildGraph(world([], { members: [phone, yarden, set("family", "yarden", "bob")] }));
    expect([...leavesOf(graph, M("yarden"))].sort()).toEqual(["alice", "phone"]);
    expect([...leavesOf(graph, M("family"))].sort()).toEqual(["alice", "bob", "phone"]);
  });
});

describe("principalOf", () => {
  const graph = buildGraph(world([], { members: [phone, yarden] }));

  it("names the identity of a leaf that sits in one, and the identity itself", () => {
    const named = { id: "yarden", name: "yarden", kind: "identity" };
    expect(principalOf(graph, M("phone"))).toEqual(named);
    expect(principalOf(graph, M("alice"))).toEqual(named);
    expect(principalOf(graph, M("yarden"))).toEqual(named);
  });

  it("names a leaf with no identity as itself, and refuses a set or an unknown id", () => {
    expect(principalOf(graph, M("bob"))).toEqual({ id: "bob", name: "bob", kind: "leaf" });
    expect(() => principalOf(graph, M("team"))).toThrow("is a set");
    expect(() => principalOf(graph, M("ghost"))).toThrow(MissingError);
  });
});

describe("Wires on an identity", () => {
  const members = [phone, yarden, set("family", "yarden")];

  it("reach every leaf of the identity in the audience and in Access", () => {
    const graph = buildGraph(world([wire("w", onCard("app"), "yarden", { level: "use" })], { members }));
    expect(
      effectiveAudience(graph, onCard("app"), 0)
        .grants.map((grant) => grant.leafId)
        .sort(),
    ).toEqual(["alice", "phone"]);
    expect(compileAccess(graph, C("app"), 0).allow.map((entry) => entry.leafId)).toEqual(["alice", "phone"]);
  });

  it("let a leaf run through a Wire on itself, on its identity, or on a set that holds the identity", () => {
    const need = [{ ...onCard("doc"), level: "use" as const, op: null }];
    for (const who of ["phone", "yarden", "family"]) {
      const graph = buildGraph(world([wire("w", onCard("doc"), who, { level: "use" })], { members }));
      expect(evaluateRule(graph, { caller: M("phone"), passkey: false, requirements: need }, 0)).toEqual({
        verdict: "run",
      });
      expect(evaluateRule(graph, { caller: M("bob"), passkey: false, requirements: need }, 0)).toMatchObject({
        verdict: "refuse",
      });
    }
  });

  it("count a person leaf of an owner identity for K-105, and never its token", () => {
    const owner = wire("owner", onRoom(KITSHN_ROOM_ID), "yarden", { level: "control" });
    expect(checkK105(buildGraph(world([owner], { members })), 0)).toEqual({ ok: true, owners: ["alice"] });
    // The identity holds only the phone token now: nobody owns the top Room.
    const tokenOnly = [phone, identity("yarden", "phone")];
    expect(checkK105(buildGraph(world([owner], { members: tokenOnly })), 0)).toEqual({
      ok: false,
      reason: "no-permanent-owner",
    });
  });
});
