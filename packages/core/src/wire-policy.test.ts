import { describe, expect, it } from "vitest";
import { buildGraph } from "./build.ts";
import { Schema } from "effect";
import { ApprovedWireSchema, decodeOpInput } from "./ops.ts";
import { M, W, identity, leaf, onCard, onRoom, set, wire, world } from "./testkit.ts";
import { buildWirePolicy, type PolicyCall, type PolicyWire } from "./wire-policy.ts";
import {
  ACCESS_WINDOW_MS,
  checkWireWrite,
  legacyConditions,
  normalizeWireRequirements,
  ordinaryConditions,
  parseWireRequirements,
  preservesRequirements,
  requirementKey,
  supportsVerification,
  verificationExpiry,
  unionRequirements,
  type VerificationRow,
  type WireRequirement,
} from "./wire-requirements.ts";

const approval = (id: string, self = true) => ({ kind: "approval", memberId: M(id), self }) as const;
const verify = (maxAgeMs: number | null = null, ...methods: string[]): VerificationRow => ({
  kind: "verification",
  methods: methods.length ? methods : ["access-passkey", "trusted-device"],
  maxAgeMs,
});
const check = {
  kind: "signed-check",
  subject: "revision",
  predicate: "tested",
  parameters: { sha: "ab" },
  issuers: ["ci", "gh"],
} as const;
const access = { id: "access-passkey", assurance: "access-session", boundsConfirmed: true } as const;
const device = { id: "trusted-device", assurance: "verified-time", actionBound: true } as const;
const settings = { defaultAgeMs: 600000, methods: () => [access, device] };
const explicit = (...requirements: WireRequirement[]) => ({ requirements });
const app = onCard("app"),
  doc = onCard("doc"),
  work = onRoom("work"),
  top = onRoom("kitshn");
function extended(id: string, who: string, rows: WireRequirement[], target = app): PolicyWire {
  const { asks: _, needsPasskey: __, ...scope } = wire(id, target, who, { level: "control" });
  return { ...scope, requirements: rows };
}
const call: PolicyCall = {
  caller: M("ci"),
  requirements: [{ ...app, level: "view", op: "files.read" }],
  verified: () => false,
  answerVerified: () => false,
  signedCheck: () => "pending",
};
const policy = (...wires: PolicyWire[]) => buildWirePolicy({ ...world(), wires }, settings);
const direct = wire("direct", work, "team", { level: "control" });

it("looks no further once nobody can be asked instead of the people that it found", () => {
  // Two people can give the Room, and only a third one the machine, so no single one is enough.
  const base = world();
  const one = base.cards.find(({ id }) => id === "doc")!;
  /** How often it looks at `gains`: for each choice of shares that it tries, once for each person. */
  const looks = (parts: number) => {
    const docs = Array.from({ length: parts }, (_, i) => "d" + i);
    const input = {
      ...base,
      members: [...base.members, ...["p1", "p2", "p3"].map((id) => leaf(id, "person"))],
      cards: [...base.cards, ...docs.map((id) => ({ ...one, id: id as never }))],
      wires: [
        ...["p1", "p2"].flatMap((id) => [
          extended("h" + id, id, [], work),
          extended("s" + id, "ci", [approval(id)], work),
        ]),
        extended("hp3", "p3", [], onCard("box")),
        extended("sp3", "ci", [approval("p3")], onCard("box")),
      ],
    };
    const requirements = [...docs.map(onCard), onCard("box")].map((target) => ({
      ...target,
      level: "control" as const,
      op: "files.read",
    }));
    let count = 0;
    const counted: PolicyCall = {
      ...call,
      requirements,
      get gains() {
        count++;
        return undefined;
      },
    };
    expect(buildWirePolicy(input, settings).evaluate(counted, 0)).toMatchObject({
      verdict: "pending",
      rows: [approval("p1"), approval("p3")],
    });
    return count;
  };
  const [five, ten] = [looks(5), looks(10)];
  // It grows with the parts, about twice as many here, and not with all their combinations, which are 32 times as many.
  expect(ten).toBeLessThan(five * 4);
});

describe("several shares for each part of a call", () => {
  const both: PolicyCall = {
    ...call,
    requirements: [
      { ...app, level: "view", op: "files.read" },
      { ...doc, level: "view", op: "files.read" },
    ],
  };
  const holders = [
    wire("alices", top, "alice", { level: "control" }),
    wire("bobs", top, "bob", { level: "control" }),
  ];
  const whom = (...wires: PolicyWire[]) => {
    const decision = policy(...holders, ...wires).evaluate(both, 0);
    return "rows" in decision
      ? decision.rows
          .map((row) => ("memberId" in row ? row.memberId : ""))
          .toSorted((a, b) => (a < b ? -1 : 1))
      : decision;
  };
  it("asks the one person who can say yes to all parts, whatever the shares are called", () => {
    for (const [first, second] of [
      ["a", "b"],
      ["b", "a"],
    ]) {
      const app1 = extended("app-" + first, "ci", [approval("alice")]);
      const app2 = extended("app-" + second, "ci", [approval("bob")]);
      expect(whom(app1, app2, extended("doc", "ci", [approval("bob")], doc))).toEqual(["bob"]);
      expect(whom(app1, app2, extended("doc", "ci", [approval("alice")], doc))).toEqual(["alice"]);
      // Either of them could, and one is asked for both parts.
      const doc1 = extended("doc-" + second, "ci", [approval("alice")], doc);
      const doc2 = extended("doc-" + first, "ci", [approval("bob")], doc);
      expect(whom(app1, app2, doc1, doc2)).toHaveLength(1);
    }
  });
  it("still asks two where nobody can say yes to all", () => {
    expect(
      whom(extended("app", "ci", [approval("alice")]), extended("doc", "ci", [approval("bob")], doc)),
    ).toEqual(["alice", "bob"]);
  });
});

describe("Wire conditions", () => {
  it("normalizes both old flags and keeps the legacy decoder closed", () => {
    const legacy = wire("w", app, "alice", { asks: "team", needsPasskey: true });
    const rows = [approval("team"), verify()];
    expect(normalizeWireRequirements(legacy)).toEqual(rows);
    expect(legacyConditions(explicit(...rows))).toEqual({ asks: M("team"), needsPasskey: true });
    const mixed = { ...legacy, requirements: rows };
    expect(() => buildGraph(world([mixed]))).toThrow();
    expect(() => normalizeWireRequirements(mixed as never)).toThrow();
    const { id, ...fields } = legacy;
    expect(decodeOpInput("wire.set", { ...fields, wireId: id })).toMatchObject(fields);
    expect(() => decodeOpInput("wire.set", { ...fields, wireId: id, requirements: rows })).toThrow();
  });
  it("rejects nested extended writes in room creation and deployment", () => {
    const { id: _, targetId: __, targetKind: ___, ...fields } = wire("w", app, "alice");
    const room = { requestId: "first", name: "Games", parentRoomId: null, cards: [], promoteWireIds: [] };
    const organize = (w: unknown) => decodeOpInput("organize.createRoomAndMove", { ...room, wires: [w] });
    expect(organize(fields).wires).toEqual([fields]);
    expect(() => organize({ ...fields, requirements: [check] })).toThrow();
    const { endsAt: ____, ...grant } = fields;
    const approve = Schema.decodeUnknownSync(ApprovedWireSchema);
    const proposed = { ...grant, who: { memberId: "alice" }, expiresIn: null };
    expect(approve(proposed)).toEqual(proposed);
    expect(() => approve({ ...proposed, requirements: [check] })).toThrow();
  });
  it("rejects stale, disabled and lossy edits", () => {
    const current = { conditions: explicit(check), revision: "r1" };
    const next = explicit();
    expect(() => checkWireWrite(current, next)).toThrow();
    const gate = { extendedWrites: true, expectedRevision: "r1" };
    expect(() => checkWireWrite(current, explicit(verify(0)), gate)).toThrow();
    expect(() => checkWireWrite(current, explicit(verify(0)), { ...gate, supported: () => false })).toThrow();
    expect(checkWireWrite(current, explicit(verify(0)), { ...gate, supported: () => true })).toEqual([
      verify(0),
    ]);
    expect(() => checkWireWrite(current, next, { extendedWrites: true, expectedRevision: "r0" })).toThrow();
    expect(() => checkWireWrite(current, next, { extendedWrites: true })).toThrow();
    expect(checkWireWrite(current, next, { extendedWrites: true, expectedRevision: "r1" })).toEqual([]);
    expect(() => checkWireWrite(current, { needsPasskey: false, asks: null })).toThrow();
    expect(checkWireWrite(null, { needsPasskey: false, asks: null })).toEqual([]);
  });
  it("deduplicates equivalent rows and rejects malformed alternatives, claims and ages", () => {
    const reordered = { ...check, issuers: ["gh", "ci", "gh"] };
    expect(requirementKey(check)).toBe(requirementKey(reordered));
    expect(parseWireRequirements([check, reordered])).toEqual([check]);
    for (const bad of [
      null,
      {},
      [{}],
      [{ ...check, unknown: 1 }],
      [{ ...check, parameters: { branch: 4 } }],
      [{ ...check, issuers: [] }],
      [{ ...verify(), methods: [] }],
      [verify(-1)],
      [verify(0.5)],
      [approval(" ")],
      Array.from({ length: 33 }, () => check),
    ])
      expect(() => parseWireRequirements(bad)).toThrow();
  });
  it("caps Access at its signed expiry and every-time at the action", () => {
    const proof = { validUntil: 601000, freshForAction: false };
    expect(verificationExpiry(verify(), access, 600000, proof, 1000)).toBe(601000);
    expect(verificationExpiry(verify(), access, 600000, proof, 601000)).toBeNull();
    expect(verificationExpiry(verify(), access, 600000, proof, 999)).toBeNull();
    expect(supportsVerification(verify(), { ...access, boundsConfirmed: false }, 600000)).toBe(false);
    for (const age of [0, 60000]) expect(supportsVerification(verify(age), access, 600000)).toBe(false);
    expect(verificationExpiry(verify(60000), device, 0, proof, 1000)).toBeNull();
    const timed = { ...proof, verifiedAt: 1000 };
    expect(verificationExpiry(verify(60000), device, 0, timed, 999)).toBeNull();
    expect(verificationExpiry(verify(60000), device, 0, timed, 60999)).toBe(61000);
    expect(verificationExpiry(verify(60000), device, 0, timed, 61000)).toBeNull();
    expect(verificationExpiry(verify(0), device, 0, timed, 1000)).toBeNull();
    expect(verificationExpiry(verify(0), device, 0, { ...timed, freshForAction: true }, 1000)).toBe(601000);
  });
  it("matches distinct restrictions structurally and discharges only verified rows", () => {
    const held = explicit(approval("team"), check, verify());
    expect(
      preservesRequirements(
        held,
        explicit(approval("team"), { ...check, issuers: ["gh"] }, verify(0, "trusted-device")),
      ),
    ).toBe(true);
    for (const next of [
      explicit(approval("alice"), check),
      explicit(approval("team")),
      explicit(approval("team"), { ...check, subject: "other" }),
      explicit(approval("team"), { ...check, parameters: { sha: "ac" } }),
    ])
      expect(preservesRequirements(held, next, () => true)).toBe(false);
    expect(preservesRequirements(explicit(verify()), explicit(verify(60000)))).toBe(false);
    expect(preservesRequirements(explicit(verify(60000)), explicit(verify()))).toBe(false);
    expect(preservesRequirements(explicit(verify(60000), verify(30000)), explicit(verify(0)))).toBe(false);
    expect(
      preservesRequirements(explicit(verify(60000), verify(30000)), explicit(verify(0), verify(50000))),
    ).toBe(true);
  });
});

describe("one complete path per target", () => {
  it("prefers direct grants, then stable IDs, without pooling fragments", () => {
    const a = extended("a", "alice", [verify(), check]);
    const b = extended("b", "alice", [approval("bob"), { ...check, subject: "other" }]);
    const req: PolicyCall = {
      ...call,
      caller: M("alice"),
      verified: () => true,
      signedCheck: (row) => (row.subject === "other" ? "ready" : "pending"),
    };
    const p = policy(b, a, wire("bob", work, "bob"));
    expect(p.evaluate(req, 1)).toMatchObject({
      verdict: "pending",
      selected: [{ wireId: "a" }],
      pending: [check],
    });
    expect(policy(a, b, direct).evaluate(req, 1)).toMatchObject({
      verdict: "run",
      selected: [{ wireId: "direct" }],
    });
    expect(policy(b, direct).evaluate({ ...req, frozen: [W("a")] }, 2)).toMatchObject({ verdict: "refuse" });
  });
  it("reserves only feasible principals and rechecks answers at expiry", () => {
    const a = extended("a", "ci", [approval("team")]),
      b = extended("b", "ci", [approval("alice"), approval("team")], doc);
    const p = policy(a, b, { ...direct, endsAt: 100 });
    const req = {
      ...call,
      requirements: [...call.requirements, { ...doc, level: "view", op: null } as const],
      frozen: [W("a"), W("b")],
    };
    const decision = p.evaluate(req, 99);
    if (decision.verdict === "refuse") throw Error(decision.reason);
    expect(decision.eligible.get(M("team"))).toEqual(["bob"]);
    expect(decision.deniers.get(M("team"))).toEqual(["alice", "bob"]);
    expect(decision.rows).toHaveLength(2);
    expect(decision.singleApproval).toBe(false);
    const answers = new Map([[M("team"), M("alice")]]);
    expect(p.evaluate({ ...req, answers }, 99)).toMatchObject({ reason: "infeasible" });
    answers.set(M("team"), M("bob"));
    answers.set(M("alice"), M("alice"));
    expect(p.evaluate({ ...req, answers }, 99).verdict).toBe("run");
    expect(p.evaluate({ ...req, answers }, 100).verdict).toBe("refuse");
    expect(policy(a, b).evaluate({ ...req, answers }, 99).verdict).toBe("refuse");
  });
  it("rejects two leaves of one identity and tries the next complete path", () => {
    const input = world([], { members: [identity("one", "alice", "bob"), set("other", "bob")] });
    const a = extended("a", "ci", [approval("team"), approval("other")]);
    const b = extended("b", "ci", [approval("team"), check]);
    const p = buildWirePolicy({ ...input, wires: [a, b, direct] }, settings);
    expect(p.evaluate(call, 1)).toMatchObject({ selected: [{ wireId: "b" }] });
    expect(p.evaluate({ ...call, frozen: [W("a")] }, 1)).toMatchObject({ reason: "infeasible" });
  });
  it("requires independent authority for the caller and every answering leaf", () => {
    const requestedWire = wire("gift", doc, "gh");
    const req = { ...call, requestedWire };
    const a = extended("ask", "ci", [approval("team")]);
    const narrow = wire("narrow", app, "team");
    expect(policy(a, direct).evaluate(req, 0)).toMatchObject({ reason: "grant-above-caller" });
    const gift = wire("delegate", doc, "ci");
    expect(policy(a, narrow, gift).evaluate(req, 0)).toMatchObject({ reason: "infeasible" });
    expect(policy(a, direct, gift).evaluate(req, 0).verdict).toBe("pending");
    expect(policy(a, gift, { ...narrow, asks: M("team") }).evaluate(req, 0).verdict).toBe("refuse");
  });
  it("allows only an independently stronger session to answer its own single row", () => {
    const p = policy(extended("ask", "alice", [approval("alice")]), extended("step", "alice", [verify()]));
    const req = {
      ...call,
      caller: M("alice"),
      frozen: [W("ask")],
      answers: new Map([[M("alice"), M("alice")]]),
    };
    expect(p.evaluate(req, 0).verdict).toBe("refuse");
    expect(p.evaluate({ ...req, answerVerified: () => true }, 0).verdict).toBe("run");
  });
  it("retains a valid answer across verification expiry but never converts combined approval to repeated access", () => {
    const p = policy(extended("both", "alice", [approval("bob"), verify()]), wire("bob", work, "bob"));
    const req = {
      ...call,
      caller: M("alice"),
      frozen: [W("both")],
      answers: new Map([[M("bob"), M("bob")]]),
    };
    expect(p.evaluate({ ...req, verified: () => true }, 99).verdict).toBe("run");
    expect(p.evaluate(req, 100)).toMatchObject({ verdict: "pending", pending: [verify()] });
    expect(
      p.evaluate({ ...req, verified: () => true, answerGrants: [wire("again", app, "alice")] }, 100).verdict,
    ).toBe("refuse");
    const plain = policy(extended("both", "alice", [approval("bob")]), wire("bob", app, "bob"));
    expect(plain.evaluate({ ...req, answerGrants: [wire("again", app, "alice")] }, 100).verdict).toBe("run");
    expect(plain.evaluate({ ...req, answerGrants: [wire("again", work, "alice")] }, 100).verdict).toBe(
      "refuse",
    );
  });
  it("keeps apps, proxy tokens and anonymous leaves out of approvals", () => {
    const input = world([], { members: [leaf("restricted", "proxy_token"), leaf("app-login", "oauth")] });
    const p = buildWirePolicy(
      { ...input, wires: [extended("ask", "ci", [approval("everyone")]), wire("public", app, "everyone")] },
      settings,
    );
    expect(p.evaluate({ ...call, caller: M("restricted") }, 0).verdict).toBe("refuse");
    for (const id of ["everyone", "restricted", "app-login"])
      expect(
        p.evaluate({ ...call, frozen: [W("ask")], answers: new Map([[M("everyone"), M(id)]]) }, 0).verdict,
      ).toBe("refuse");
  });
  it("preserves verified owner sharing and rejects loss of the last viable method", () => {
    const owner = wire("owner", top, "alice", { level: "control", needsPasskey: true });
    const p = policy(owner);
    expect(p.checkK105(0)).toEqual({ ok: true, owners: ["alice"] });
    const share = { ...call, caller: M("alice"), requestedWire: direct };
    expect(p.evaluate(share, 0).verdict).toBe("pending");
    // Direct view covers the call but cannot confer full control. Step up via the owner path.
    expect(policy(owner, wire("view", app, "alice")).evaluate(share, 0)).toMatchObject({
      verdict: "pending",
      selected: [{ wireId: "owner" }],
    });
    expect(p.evaluate({ ...share, verified: () => true }, 0).verdict).toBe("run");
    expect(p.holds(M("alice"), direct, 0, () => true)).toBe(true);
    expect(p.holds(M("alice"), direct, 0, () => false)).toBe(false);
    for (const invalid of [
      { ...owner, endsAt: 100 },
      { ...owner, ops: ["*"] },
      { ...owner, asks: M("alice") },
      extended("o", "alice", [check], top),
      extended("o", "alice", [verify(), verify(0, "browser-webauthn")], top),
    ])
      expect(policy(invalid).checkK105(0).ok).toBe(false);
    const input = world([owner]);
    expect(buildWirePolicy(input, { defaultAgeMs: 60000, methods: () => [access] }).checkK105(0).ok).toBe(
      false,
    );
    expect(buildWirePolicy(input, { defaultAgeMs: 60000, methods: () => [device] }).checkK105(0).ok).toBe(
      true,
    );
  });
});

describe("a call with two needs", () => {
  const needs = {
    ...call,
    requirements: [...call.requirements, { ...doc, level: "view", op: null } as const],
  };
  const both = [extended("a", "ci", [approval("alice")]), extended("d", "ci", [approval("bob")], doc)];
  const alice = wire("alice", app, "alice");
  const bob = wire("bob", doc, "bob");
  const answers = (alice: string, bob: string) =>
    new Map([
      [M("alice"), M(alice)],
      [M("bob"), M(bob)],
    ]);
  const frozen = [W("a"), W("d")];
  const eligible = (p: ReturnType<typeof policy>, req: PolicyCall = needs) => {
    const decision = p.evaluate(req, 0);
    if (decision.verdict === "refuse") return decision.reason;
    return Object.fromEntries(decision.eligible);
  };

  it("asks each approver only for the need that their share covers", () => {
    const p = policy(...both, alice, bob);
    expect(eligible(p)).toEqual({ alice: ["alice"], bob: ["bob"] });
    expect(p.evaluate({ ...needs, frozen, answers: answers("alice", "bob") }, 0).verdict).toBe("run");
    // One yes is not enough, and none of them counts for the other.
    const one = new Map([[M("alice"), M("alice")]]);
    expect(p.evaluate({ ...needs, frozen, answers: one }, 0)).toMatchObject({ verdict: "pending" });
    expect(p.evaluate({ ...needs, frozen, answers: answers("bob", "alice") }, 0).verdict).toBe("refuse");
  });
  it("does not take the access of an approver to another need for the one that they approve", () => {
    // Alice holds only what bob approves, and the other way round.
    expect(eligible(policy(...both, wire("x", doc, "alice"), wire("y", app, "bob")))).toBe("infeasible");
    expect(eligible(policy(...both, wire("x", doc, "alice"), bob))).toBe("infeasible");
    // An answer stops to count when its own need is lost.
    const req = { ...needs, frozen, answers: answers("alice", "bob") };
    expect(policy(...both, { ...alice, endsAt: 100 }, bob).evaluate(req, 99).verdict).toBe("run");
    expect(policy(...both, { ...alice, endsAt: 100 }, bob).evaluate(req, 100).verdict).toBe("refuse");
  });
  it("asks nobody to hold what the caller holds without a condition", () => {
    const p = policy(both[0]!, wire("own", doc, "ci"), alice);
    expect(eligible(p)).toEqual({ alice: ["alice"] });
    expect(p.evaluate({ ...needs, frozen: [W("a"), W("own")] }, 0)).toMatchObject({ verdict: "pending" });
    // The caller still has to hold it.
    expect(eligible(policy(both[0]!, alice))).toBe("missing");
  });
  it("needs both of an approver whom both shares name", () => {
    const shares = [both[0]!, extended("d", "ci", [approval("alice"), approval("bob")], doc)];
    expect(eligible(policy(...shares, alice, bob))).toBe("infeasible");
    expect(eligible(policy(...shares, alice, bob, wire("more", doc, "alice")))).toEqual({
      alice: ["alice"],
      bob: ["bob"],
    });
  });
  it("asks for no proof of a need that somebody else approves", () => {
    const seen: string[] = [];
    const p = policy(
      wire("own", app, "ci"),
      both[1]!,
      extended("bob-doc", "bob", [verify(0, "trusted-device")], doc),
      extended("bob-app", "bob", [verify(60_000, "trusted-device")]),
    );
    const answerVerified: PolicyCall["answerVerified"] = (_, row) => seen.push(requirementKey(row)) > 0;
    const answered = new Map([[M("bob"), M("bob")]]);
    const req = { ...needs, frozen: [W("own"), W("d")], answers: answered, answerVerified };
    expect(p.evaluate(req, 0).verdict).toBe("run");
    expect([...new Set(seen)]).toEqual([requirementKey(verify(0, "trusted-device"))]);
  });
  it("asks for no proof because of a share that the request does not use", () => {
    const seen: string[] = [];
    const p = policy(
      wire("own", app, "ci"),
      extended("other", "ci", [approval("bob")], app),
      both[1]!,
      extended("bob-doc", "bob", [verify(0, "trusted-device")], doc),
      extended("bob-app", "bob", [verify(60_000, "trusted-device")]),
    );
    const answerVerified: PolicyCall["answerVerified"] = (_, row) => seen.push(requirementKey(row)) > 0;
    const answered = new Map([[M("bob"), M("bob")]]);
    const req = { ...needs, frozen: [W("own"), W("d")], answers: answered, answerVerified };
    expect(p.evaluate(req, 0).verdict).toBe("run");
    expect([...new Set(seen)]).toEqual([requirementKey(verify(0, "trusted-device"))]);
  });
  it("lets an approver deny with the need of their share only", () => {
    const deny = (p: ReturnType<typeof policy>, denier: string) => {
      const decision = p.evaluate({ ...needs, frozen, denier: M(denier) }, 0);
      return decision.verdict === "refuse" ? decision.reason : Object.fromEntries(decision.deniers);
    };
    expect(deny(policy(...both, alice, bob), "bob")).toEqual({ alice: ["alice"], bob: ["bob"] });
    // A right that waits for a proof counts for a denial only with that proof.
    const locked = policy(...both, alice, { ...bob, needsPasskey: true });
    expect(deny(locked, "alice")).toEqual({ alice: ["alice"], bob: ["bob"] });
    expect(deny(locked, "bob")).toBe("infeasible");
  });
  it("still lets nobody give more than they hold", () => {
    const requestedWire = wire("gift", app, "gh");
    const p = policy(
      ...both,
      alice,
      bob,
      wire("own", app, "ci", { ops: ["other"] }),
      wire("give", top, "ci"),
    );
    const share = { ...needs, frozen, requestedWire };
    expect(p.evaluate(share, 0)).toMatchObject({ reason: "infeasible" });
    const wide = policy(...both, alice, bob, wire("give", top, "ci"), wire("wide", app, "bob"));
    expect(wide.evaluate(share, 0).verdict).toBe("pending");
  });
});

it("keeps a person eligible for a single Ask from another leaf of the same identity", () => {
  const graph = world([], { members: [leaf("phone", "token"), identity("me", "alice", "phone")] });
  const p = buildWirePolicy(
    {
      ...graph,
      wires: [
        extended("ask", "phone", [approval("alice")]),
        wire("owner", top, "alice", { level: "control" }),
      ],
    },
    settings,
  );
  const result = p.evaluate({ ...call, caller: M("phone") }, 0);
  expect(result.verdict).toBe("pending");
  if (result.verdict !== "refuse") expect(result.eligible.get(M("alice"))).toEqual(["alice"]);
});
it("keeps frozen independent self-approval after step-up and prefers a plain path on fresh requests", () => {
  const p = policy(extended("ask", "alice", [approval("alice")]), extended("step", "alice", [verify()]));
  const verified = { ...call, caller: M("alice"), verified: () => true, answerVerified: () => true };
  expect(
    p.evaluate({ ...verified, frozen: [W("ask")], answers: new Map([[M("alice"), M("alice")]]) }, 0).verdict,
  ).toBe("run");
  expect(
    policy(extended("a", "alice", [verify()]), extended("z", "alice", [])).evaluate(verified, 0),
  ).toMatchObject({ selected: [{ wireId: "z" }] });
});
it("prunes a dead approval before exploring 4096 unrelated combinations", () => {
  const p = policy(
    extended("a", "ci", [approval("alice")]),
    extended("z", "ci", [approval("bob")]),
    wire("bob", work, "bob"),
    wire("b", doc, "ci"),
    wire("c", doc, "ci"),
  );
  const result = p.evaluate(
    {
      ...call,
      requirements: [
        ...call.requirements,
        ...Array.from({ length: 12 }, () => ({ ...doc, level: "view", op: null }) as const),
      ],
    },
    0,
  );
  if (result.verdict === "refuse") throw Error(result.reason);
  expect(result.alternatives[0]?.map((path) => path.wireId)).toEqual(["z"]);
});
it("retains the separate verification used to delegate even after it is satisfied", () => {
  const p = policy(
    wire("admin", app, "alice", { level: "control", ops: ["wire.set"] }),
    wire("hold", app, "alice", { needsPasskey: true }),
  );
  const share: PolicyCall = {
    ...call,
    caller: M("alice"),
    requirements: [{ ...app, level: "control", op: "wire.set" }],
    requestedWire: wire("gift", app, "bob"),
  };
  expect(p.evaluate(share, 0)).toMatchObject({ verdict: "pending", pending: [verify()] });
  expect(p.evaluate({ ...share, verified: () => true }, 0)).toMatchObject({
    verdict: "run",
    rows: [verify()],
  });
});
it("normalizes provider order and rejects invalid defaults up front", () => {
  expect(unionRequirements([verify(), verify(null, "trusted-device", "access-passkey")])).toEqual([verify()]);
  expect(() => buildWirePolicy(world(), { ...settings, defaultAgeMs: -1 })).toThrow();
});

it("reads combined requirements for the ordinary kernel only when one Ask and a passkey login meet them all", () => {
  const read = (requirements: WireRequirement[], age = ACCESS_WINDOW_MS) =>
    ordinaryConditions({ requirements }, age);
  expect(read([])).toEqual({ asks: null, needsPasskey: false });
  expect(read([approval("a"), verify()])).toEqual({ asks: M("a"), needsPasskey: true });
  expect(read([verify(ACCESS_WINDOW_MS)])).toEqual({ asks: null, needsPasskey: true });
  for (const rows of [
    [approval("a"), approval("b")],
    [check],
    [approval("a"), check],
    [verify(null, "trusted-device")],
    [verify(0)],
    [verify(), verify(0, "trusted-device")],
  ])
    expect(read(rows)).toBeNull();
  // A shorter installation window also closes the plain passkey flag.
  expect(read([verify()], 60_000)).toBeNull();
  expect(ordinaryConditions({ asks: null, needsPasskey: true }, 60_000)).toBeNull();
});
