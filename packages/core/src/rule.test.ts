import { describe, expect, it } from "vitest";
import { compileAccess } from "./compile.ts";
import { buildGraph } from "./build.ts";
import {
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  type Level,
  type MemberId,
  type Target,
  type Wire,
} from "./model.ts";
import {
  evaluateAnswer,
  evaluateProxyTokenRule,
  evaluateRule,
  evaluateWireSet,
  keepRequirements,
  kernelRequirements,
  movedBy,
  type AnswerRequest,
  type KernelCall,
  type Requirement,
  type WireGrant,
} from "./rule.ts";
import type { WireRequirement } from "./wire-requirements.ts";
import { C, M, R, W, card, leaf, onCard, onRoom, set, wire, world, type WireOptions } from "./testkit.ts";

const need = (
  target: ReturnType<typeof onCard>,
  level: Level,
  op: string | null = "files.read",
): Requirement => ({
  ...target,
  level,
  op,
});

const verdict = (
  wires: readonly Wire[],
  caller: string,
  requirements: readonly Requirement[],
  { passkey = false, now = 0 } = {},
) => evaluateRule(buildGraph(world(wires)), { caller: M(caller), passkey, requirements }, now);

describe("evaluateRule", () => {
  it("runs on a Wire at or above the level, through inheritance", () => {
    const wires = [wire("w", onRoom("work"), "team", { level: "use" })];
    expect(verdict(wires, "alice", [need(onCard("app"), "view")]).verdict).toBe("run");
    expect(verdict(wires, "bob", [need(onCard("app"), "use")]).verdict).toBe("run");
    expect(verdict(wires, "bob", [need(onCard("app"), "control")]).verdict).toBe("refuse");
    expect(verdict(wires, "ci", [need(onCard("app"), "view")]).verdict).toBe("refuse");
  });

  it("refuses and names the Wires that confer the level", () => {
    const wires = [
      wire("ctl", onRoom("work"), "bob", { level: "control" }),
      wire("view", onCard("doc"), "bob"),
      wire("other", onCard("app"), "bob", { level: "control" }),
    ];
    expect(verdict(wires, "alice", [need(onCard("doc"), "control")])).toEqual({
      verdict: "refuse",
      reason: "missing",
      missing: [{ requirement: need(onCard("doc"), "control"), conferredBy: ["ctl"] }],
      passkeyHelps: false,
    });
  });

  it("limits an ops-scoped Wire to its ops, and never to the full level", () => {
    const wires = [wire("w", onCard("doc"), "alice", { level: "control", ops: ["exec.run"] })];
    expect(verdict(wires, "alice", [need(onCard("doc"), "control", "exec.run")]).verdict).toBe("run");
    expect(verdict(wires, "alice", [need(onCard("doc"), "view", "files.read")]).verdict).toBe("refuse");
    expect(verdict(wires, "alice", [need(onCard("doc"), "view", null)]).verdict).toBe("refuse");
  });

  it("reads `*` and `<namespace>.*` in ops as every op and every op of a namespace, never as the full level", () => {
    const all = [wire("w", onRoom("work"), "alice", { level: "control", ops: ["*"] })];
    expect(verdict(all, "alice", [need(onCard("doc"), "control", "exec.run")]).verdict).toBe("run");
    expect(verdict(all, "alice", [need(onCard("app"), "use", "files.read")]).verdict).toBe("run");
    expect(verdict(all, "alice", [need(onCard("doc"), "view", null)]).verdict).toBe("refuse");
    const scoped = [wire("w", onCard("doc"), "alice", { level: "use", ops: ["files.*", "exec.run"] })];
    expect(verdict(scoped, "alice", [need(onCard("doc"), "use", "files.read")]).verdict).toBe("run");
    expect(verdict(scoped, "alice", [need(onCard("doc"), "use", "exec.run")]).verdict).toBe("run");
    expect(verdict(scoped, "alice", [need(onCard("doc"), "use", "exec.call")]).verdict).toBe("refuse");
    expect(verdict(scoped, "alice", [need(onCard("doc"), "control", "files.read")]).verdict).toBe("refuse");
    // The refusal names a pattern Wire as one that confers the op.
    expect(verdict(all, "bob", [need(onCard("doc"), "control", "exec.run")])).toMatchObject({
      missing: [{ conferredBy: ["w"] }],
    });
  });

  it("asks the approver of an asks Wire, unless a direct Wire covers the call", () => {
    const asking = wire("ask", onCard("doc"), "ci", { level: "use", asks: "alice" });
    expect(verdict([asking], "ci", [need(onCard("doc"), "use")])).toEqual({
      verdict: "ask",
      pending: [{ requirement: need(onCard("doc"), "use"), approvers: ["alice"] }],
    });
    expect(
      verdict([asking, wire("direct", onCard("doc"), "ci", { level: "use" })], "ci", [
        need(onCard("doc"), "use"),
      ]).verdict,
    ).toBe("run");
  });

  it("asks an approver set that holds only the caller: a step-up from a stronger session answers it", () => {
    expect(
      verdict([wire("w", onCard("doc"), "alice", { asks: "alice" })], "alice", [need(onCard("doc"), "view")]),
    ).toMatchObject({ verdict: "ask", pending: [{ approvers: ["alice"] }] });
    expect(
      verdict([wire("w", onCard("doc"), "alice", { asks: "team" })], "alice", [need(onCard("doc"), "view")]),
    ).toMatchObject({
      verdict: "ask",
      pending: [{ approvers: ["team"] }],
    });
  });

  it("asks when one requirement asks and refuses when one is missing", () => {
    const wires = [
      wire("card", onCard("doc"), "ci", { level: "control" }),
      wire("room", onRoom("home"), "ci", { level: "control", asks: "alice" }),
    ];
    const move = [need(onCard("doc"), "control", "card.move"), need(onRoom("home"), "control", "card.move")];
    expect(verdict(wires, "ci", move).verdict).toBe("ask");
    expect(verdict(wires, "ci", [...move, need(onRoom("private"), "control", "card.move")]).verdict).toBe(
      "refuse",
    );
  });

  it("needs a passkey session for a passkey Wire, and tells when a passkey would help", () => {
    const wires = [wire("w", onCard("doc"), "team", { level: "control", needsPasskey: true })];
    expect(verdict(wires, "alice", [need(onCard("doc"), "control")])).toMatchObject({
      verdict: "refuse",
      passkeyHelps: true,
    });
    expect(verdict(wires, "alice", [need(onCard("doc"), "control")], { passkey: true }).verdict).toBe("run");
  });

  it("gives tokens, repos and places nothing from a passkey Wire, even with a passkey claim", () => {
    for (const caller of ["ci", "gh", "box"]) {
      const wires = [wire("w", onCard("doc"), caller, { needsPasskey: true })];
      expect(verdict(wires, caller, [need(onCard("doc"), "view")], { passkey: true }).verdict).toBe("refuse");
      expect(verdict(wires, caller, [need(onCard("doc"), "view")])).toMatchObject({ passkeyHelps: false });
    }
  });

  it("ends a timed Wire at endsAt", () => {
    const wires = [wire("w", onCard("doc"), "alice", { endsAt: 50 })];
    expect(verdict(wires, "alice", [need(onCard("doc"), "view")], { now: 49 }).verdict).toBe("run");
    expect(verdict(wires, "alice", [need(onCard("doc"), "view")], { now: 50 }).verdict).toBe("refuse");
  });

  it("gives every caller the grants of everyone, and everyone itself only its own", () => {
    const wires = [
      wire("e", onCard("doc"), "everyone", { level: "use" }),
      wire("a", onCard("doc"), "alice", { level: "control", asks: "bob" }),
    ];
    for (const caller of ["alice", "ci", "gh", "box", "everyone"])
      expect(verdict(wires, caller, [need(onCard("doc"), "use")]).verdict).toBe("run");
    expect(verdict(wires, "alice", [need(onCard("doc"), "control")]).verdict).toBe("ask");
    expect(verdict(wires, "everyone", [need(onCard("doc"), "control")]).verdict).toBe("refuse");
    // A passkey Wire of everyone gives nobody anything: only a person proves a passkey, and everyone is no person.
    expect(
      verdict(
        [wire("e", onCard("doc"), "everyone", { needsPasskey: true })],
        "alice",
        [need(onCard("doc"), "view")],
        {
          passkey: true,
        },
      ).verdict,
    ).toBe("refuse");
  });

  it("throws on a set caller and on a call with no requirement", () => {
    expect(() => verdict([], "team", [need(onCard("doc"), "view")])).toThrow();
    expect(() => verdict([], "alice", [])).toThrow();
  });
});

describe("a share with conditions that this answer cannot say", () => {
  const app = [need(onCard("app"), "control")];
  const person = (memberId: string) => ({ kind: "approval", memberId: M(memberId), self: true }) as const;
  /** Bob holds these shares, each with these conditions. */
  const answer = (shares: readonly (readonly WireRequirement[])[], passkey = false) => {
    const wires = shares.map((_, i) => wire("w" + i, onRoom("work"), "bob", { level: "control" }));
    const graph = buildGraph(world(wires));
    keepRequirements(graph, new Map(shares.map((rows, i) => ["w" + i, rows])));
    return evaluateRule(graph, { caller: M("bob"), passkey, requirements: app }, 0);
  };
  const two = [person("alice"), person("ci")];
  const verification = (maxAgeMs: number, ...methods: string[]) =>
    [{ kind: "verification", methods, maxAgeMs }] as const;
  const signed = [
    { kind: "signed-check", predicate: "tested", subject: "revision", issuers: ["ci"], parameters: {} },
  ] as const;

  it("asks nobody where two have to approve, because whoever reads the answer asks one of them", () => {
    expect(answer([two])).toMatchObject({ verdict: "refuse", reason: "missing", passkeyHelps: false });
  });
  it("judges each share alone, in either order", () => {
    for (const shares of [
      [two, [person("alice")]],
      [[person("alice")], two],
    ])
      expect(answer(shares)).toMatchObject({ verdict: "ask", pending: [{ approvers: ["alice"] }] });
    expect(answer([two, []])).toEqual({ verdict: "run" });
  });
  it("runs on no passkey that this login cannot prove, and on no check that nobody looks at", () => {
    for (const rows of [
      verification(300_000, "access-passkey"),
      verification(600_000, "trusted-device"),
      signed,
      [...signed, person("alice")],
    ])
      expect(answer([rows], true), JSON.stringify(rows)).toMatchObject({
        verdict: "refuse",
        passkeyHelps: false,
      });
    const hour = verification(3_600_000, "access-passkey");
    expect(answer([hour])).toMatchObject({ verdict: "refuse", passkeyHelps: true });
    expect(answer([hour], true)).toEqual({ verdict: "run" });
  });
});

describe("a caller that only its own route can check", () => {
  const token = leaf("token", "proxy_token");

  it("lets a token call the proxy only through a direct Wire for exactly that, which ends", () => {
    const exact = { level: "use", ops: ["proxy.call"], endsAt: 100 } as const;
    const calls = (change: WireOptions, target: Target = onCard("app"), who = "token") =>
      evaluateProxyTokenRule(
        buildGraph(world([wire("w", target, who, { ...exact, ...change })], { members: [token] })),
        M(who),
        C("app"),
        50,
      );
    expect(calls({})).toBe(true);
    const refused: Record<string, boolean> = {
      "asks somebody": calls({ asks: "alice" }),
      "needs a passkey": calls({ needsPasskey: true }),
      "has no end": calls({ endsAt: null }),
      ended: calls({ endsAt: 50 }),
      "a lower level": calls({ level: "view" }),
      "a higher level": calls({ level: "control" }),
      "every op": calls({ ops: null }),
      "another op": calls({ ops: ["proxy.*"] }),
      "one more op": calls({ ops: ["proxy.call", "files.read"] }),
      "another card": calls({}, onCard("doc")),
      "its Room": calls({}, onRoom("proj")),
      "a person": calls({}, onCard("app"), "alice"),
      "a service token": calls({}, onCard("app"), "ci"),
    };
    expect(Object.entries(refused).filter(([, runs]) => runs)).toEqual([]);
  });

  const doc = [need(onCard("doc"), "use")];
  const graph = buildGraph(
    world(
      [
        wire("own", onCard("doc"), "token", { level: "control" }),
        wire("all", onCard("doc"), "everyone", { level: "control" }),
        wire("alice", onCard("doc"), "alice", { level: "control" }),
      ],
      { members: [token] },
    ),
  );

  it("runs nothing else for it, and tells it nothing about the Wires of others", () => {
    for (const passkey of [false, true])
      expect(evaluateRule(graph, { caller: token.id, passkey, requirements: doc }, 0)).toEqual({
        verdict: "refuse",
        reason: "missing",
        missing: [{ requirement: doc[0], conferredBy: [] }],
        passkeyHelps: false,
      });
  });

  it("takes no answer to a request of it", () => {
    const answer = (caller: MemberId) =>
      evaluateAnswer(
        graph,
        {
          approver: M("alice"),
          passkey: true,
          ask: { caller, passkey: false, approverId: M("alice"), requirements: doc },
          grant: null,
        },
        0,
      );
    expect(answer(M("ci"))).toEqual({ verdict: "run" });
    expect(answer(token.id)).toMatchObject({ verdict: "refuse", reason: "missing" });
  });
});

describe("evaluateAnswer", () => {
  const ask = {
    caller: M("ci"),
    passkey: false,
    approverId: M("team"),
    requirements: [need(onCard("doc"), "use")],
  };
  const answer = (wires: readonly Wire[], request: Partial<AnswerRequest>) =>
    evaluateAnswer(
      buildGraph(world(wires, { members: [leaf("phone", "token"), set("me", "alice", "phone")] })),
      { approver: M("alice"), passkey: false, ask, grant: null, ...request },
      0,
    );
  const aliceUse = wire("a", onCard("doc"), "alice", { level: "use" });

  it("runs for an approver in the set with the level", () => {
    expect(answer([aliceUse], {})).toEqual({ verdict: "run" });
  });

  it("refuses an approver outside the asks Member", () => {
    expect(
      answer([wire("g", onCard("doc"), "gh", { level: "control" })], { approver: M("gh") }),
    ).toMatchObject({
      reason: "not-an-approver",
    });
  });

  it("lets a caller approve their own Ask only with a Wire that runs the call at once, also from another leaf", () => {
    const own = { ...ask, caller: M("alice"), approverId: M("me") };
    expect(answer([aliceUse], { ask: own })).toEqual({ verdict: "run" });
    // Step-up: alice asks herself without a passkey, and answers from a passkey session.
    const stepUp = [
      wire("ask", onCard("doc"), "alice", { level: "use", asks: "alice" }),
      wire("pk", onCard("doc"), "alice", { level: "use", needsPasskey: true }),
    ];
    const self = { ...ask, caller: M("alice"), approverId: M("alice") };
    expect(answer(stepUp, { ask: self })).toMatchObject({ reason: "approver-lacks-level" });
    expect(answer(stepUp, { ask: self, passkey: true })).toEqual({ verdict: "run" });
    expect(
      answer([wire("p", onCard("doc"), "phone", { level: "use" })], { approver: M("phone"), ask: own }),
    ).toEqual({ verdict: "run" });
  });

  it("lets any leaf answer an Ask of a Wire that asks everyone, when it holds the call itself", () => {
    const everyoneAsk = { ...ask, approverId: M("everyone") };
    expect(answer([aliceUse], { ask: everyoneAsk })).toEqual({ verdict: "run" });
    expect(answer([], { approver: M("bob"), ask: everyoneAsk })).toMatchObject({
      reason: "approver-lacks-level",
    });
  });

  it("does not chain: an approver who would need to ask cannot approve", () => {
    expect(answer([wire("a", onCard("doc"), "alice", { level: "use", asks: "bob" })], {})).toMatchObject({
      reason: "approver-lacks-level",
    });
  });

  it("refuses a grant above the approver's own level or scope", () => {
    const grant = { needsPasskey: false, endsAt: null } as const;
    const control = { ...onCard("doc"), ...grant, level: "control", ops: null } as const;
    expect(answer([aliceUse], { grant: control })).toMatchObject({ reason: "grant-above-approver" });
    expect(
      answer([aliceUse], { grant: { ...onRoom("work"), ...grant, level: "use", ops: null } }),
    ).toMatchObject({ reason: "grant-above-approver" });
    expect(answer([wire("a", onCard("doc"), "alice", { level: "use", ops: ["files.read"] })], {})).toEqual({
      verdict: "run",
    });
    expect(
      answer([wire("a", onCard("doc"), "alice", { level: "use", ops: ["files.read"] })], {
        grant: { ...onCard("doc"), ...grant, level: "use", ops: null },
      }),
    ).toMatchObject({ reason: "grant-above-approver" });
    expect(
      answer([wire("r", onRoom("work"), "alice", { level: "control" })], {
        grant: { ...onRoom("work"), ...grant, level: "use", ops: null },
      }),
    ).toEqual({ verdict: "run" });
  });

  it("refuses an approver of one Action who grants every Action", () => {
    const restart = [wire("a", onCard("doc"), "alice", { level: "use", ops: ["action.restart"] })];
    const asked = { ...ask, requirements: [need(onCard("doc"), "use", "action.restart")] };
    const grant = (ops: readonly string[]) =>
      ({ ...onCard("doc"), level: "use", ops, needsPasskey: false, endsAt: null }) as const;
    expect(answer(restart, { ask: asked, grant: grant(["action.restart"]) })).toEqual({ verdict: "run" });
    expect(answer(restart, { ask: asked, grant: grant(["action.*"]) })).toMatchObject({
      reason: "grant-above-approver",
    });
  });

  it("refuses a grant that outlasts the approver's own timed Wire", () => {
    const timed = [wire("a", onCard("doc"), "alice", { level: "use", endsAt: 100 })];
    const grant = (endsAt: number | null) =>
      ({ ...onCard("doc"), level: "use", ops: null, needsPasskey: false, endsAt }) as const;
    expect(answer(timed, { grant: grant(100) })).toEqual({ verdict: "run" });
    expect(answer(timed, { grant: grant(101) })).toMatchObject({ reason: "grant-above-approver" });
    expect(answer(timed, { grant: grant(null) })).toMatchObject({ reason: "grant-above-approver" });
  });
});

describe("evaluateWireSet", () => {
  const graphOf = (wires: readonly Wire[]) => buildGraph(world(wires, { members: [set("agents", "ci")] }));
  const full: WireGrant = {
    ...onRoom(KITSHN_ROOM_ID),
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const set_ = (wires: readonly Wire[], caller: string, grant: WireGrant, passkey = false) =>
    evaluateWireSet(graphOf(wires), { caller: M(caller), passkey, wire: grant }, 0).verdict;
  /** What manual step 1 gave the agents: every op on the top Room, which covers `wire.set`. */
  const everyOp = wire("star", onRoom(KITSHN_ROOM_ID), "agents", { level: "control", ops: ["*"] });

  it("refuses a holder of ops * who writes a full Wire, on the top Room or below it", () => {
    expect(set_([everyOp], "ci", full)).toBe("refuse");
    expect(set_([everyOp], "ci", { ...full, ...onCard("box") })).toBe("refuse");
    expect(set_([everyOp], "ci", { ...full, ...onCard("box"), level: "view" })).toBe("refuse");
  });

  it("lets a holder of ops * pass on ops, but no more", () => {
    for (const ops of [["*"], ["exec.*"], ["exec.run"], ["card.move", "exec.*"]])
      expect(set_([everyOp], "ci", { ...full, ...onCard("box"), ops }), ops.join()).toBe("run");
    const execOnly = wire("x", onCard("box"), "agents", { level: "control", ops: ["exec.*"] });
    expect(set_([execOnly], "ci", { ...full, ...onCard("box"), ops: ["exec.run"] })).toBe("run");
    expect(set_([execOnly], "ci", { ...full, ...onCard("box"), ops: ["exec.*"] })).toBe("run");
    expect(set_([execOnly], "ci", { ...full, ...onCard("box"), ops: ["*"] })).toBe("refuse");
    const runOnly = wire("r", onCard("box"), "agents", { level: "control", ops: ["exec.run"] });
    expect(set_([runOnly], "ci", { ...full, ...onCard("box"), ops: ["exec.*"] })).toBe("refuse");
  });

  it("refuses a Wire with combined requirements, which only combined approvals can compare", () => {
    const owner = wire("own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control" });
    expect(set_([owner], "alice", full)).toBe("run");
    const combined = { ...full, requirements: [] };
    expect(set_([owner], "alice", combined)).toBe("refuse");
  });

  it("refuses a level above the caller's", () => {
    const use = wire("u", onRoom("home"), "alice", { level: "use" });
    expect(set_([use], "alice", { ...full, ...onCard("box"), level: "use" })).toBe("run");
    expect(set_([use], "alice", { ...full, ...onCard("box"), level: "control" })).toBe("refuse");
    expect(set_([use], "alice", { ...full, ...onRoom("work"), level: "view" })).toBe("refuse");
  });

  it("refuses dropping the caller's approver, and takes the same approver", () => {
    const asked = wire("a", onRoom("home"), "alice", { level: "control", asks: "bob" });
    expect(set_([asked], "alice", { ...full, ...onCard("box") })).toBe("refuse");
    expect(set_([asked], "alice", { ...full, ...onCard("box"), asks: M("team") })).toBe("refuse");
    expect(set_([asked], "alice", { ...full, ...onCard("box"), asks: M("bob") })).toBe("run");
  });

  it("refuses dropping the caller's passkey, unless the caller proved one", () => {
    const passkey = wire("p", onRoom("home"), "alice", { level: "control", needsPasskey: true });
    expect(set_([passkey], "alice", { ...full, ...onCard("box") })).toBe("refuse");
    expect(set_([passkey], "alice", { ...full, ...onCard("box"), needsPasskey: true })).toBe("run");
    expect(set_([passkey], "alice", { ...full, ...onCard("box") }, true)).toBe("run");
  });

  it("refuses an end after the caller's own", () => {
    const timed = wire("t", onRoom("home"), "alice", { level: "control", endsAt: 50 });
    expect(set_([timed], "alice", { ...full, ...onCard("box"), endsAt: 50 })).toBe("run");
    expect(set_([timed], "alice", { ...full, ...onCard("box"), endsAt: 51 })).toBe("refuse");
    expect(set_([timed], "alice", { ...full, ...onCard("box") })).toBe("refuse");
  });

  it("lets an owner with a full Wire on the top Room write any Wire", () => {
    const owner = wire("o", onRoom(KITSHN_ROOM_ID), "alice", { level: "control" });
    expect(set_([owner], "alice", full)).toBe("run");
    expect(set_([owner], "alice", { ...full, ...onCard("doc"), ops: ["*"], asks: M("bob") })).toBe("run");
  });
});

describe("kernelRequirements", () => {
  const graph = buildGraph(
    world([
      wire("old", onCard("doc"), "alice", { level: "control" }),
      wire("own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control" }),
    ]),
  );
  const targets = (requirements: readonly Requirement[]) =>
    requirements.map((r) => `${r.targetKind}:${r.targetId}:${r.level}:${r.op}`);

  it("card.move needs control on the card and on the destination Room", () => {
    expect(
      targets(
        kernelRequirements(graph, { op: "card.move", input: { cardId: C("doc"), toRoomId: R("home") } }),
      ),
    ).toEqual(["card:doc:control:card.move", "room:home:control:card.move"]);
  });

  it("room.move needs control on the Folder and on the destination Room", () => {
    expect(
      targets(
        kernelRequirements(graph, {
          op: "room.move",
          input: { roomId: R("proj"), toParentRoomId: R("home") },
        }),
      ),
    ).toEqual(["room:proj:control:room.move", "room:home:control:room.move"]);
  });

  it("a new top-level Room needs control on the top Room; a new Folder needs control on its parent", () => {
    expect(
      targets(
        kernelRequirements(graph, {
          op: "room.create",
          input: { name: "x", parentRoomId: null },
        }),
      ),
    ).toEqual(["room:kitshn:control:room.create"]);
    expect(
      targets(
        kernelRequirements(graph, {
          op: "room.create",
          input: { name: "x", parentRoomId: R("work") },
        }),
      ),
    ).toEqual(["room:work:control:room.create"]);
    expect(
      targets(kernelRequirements(graph, { op: "room.turn_into_room", input: { roomId: R("proj") } })),
    ).toEqual(["room:proj:control:room.turn_into_room", "room:kitshn:control:room.turn_into_room"]);
  });

  it("card and Room edits need control on the target; the Private room is a Room like the others", () => {
    const create = (roomId: string, placeId: string | null) =>
      targets(
        kernelRequirements(graph, {
          op: "card.create",
          input: {
            name: "doc",
            roomId: R(roomId),
            placeId: placeId === null ? null : C(placeId),
            capabilities: {},
          },
        }),
      );
    expect(create("work", null)).toEqual(["room:work:control:card.create"]);
    expect(create("private", null)).toEqual(["room:private:control:card.create"]);
    expect(create("work", "box")).toEqual(["room:work:control:card.create", "card:box:control:card.create"]);
    expect(
      targets(kernelRequirements(graph, { op: "card.set_data", input: { cardId: C("doc"), name: "Doc" } })),
    ).toEqual(["card:doc:control:card.set_data"]);
    expect(
      targets(
        kernelRequirements(graph, {
          op: "card.stage_icon",
          input: { cardId: C("doc"), contentType: "image/png", base64: "aWNvbg==" },
        }),
      ),
    ).toEqual(["card:doc:control:card.stage_icon"]);
    expect(
      targets(kernelRequirements(graph, { op: "room.rename", input: { roomId: R("proj"), name: "x" } })),
    ).toEqual(["room:proj:control:room.rename"]);
    expect(
      targets(kernelRequirements(graph, { op: "room.delete", input: { roomId: R("private") } })),
    ).toEqual(["room:private:control:room.delete"]);
  });

  it("room.delete and card.delete need control on the target; also in Private", () => {
    expect(targets(kernelRequirements(graph, { op: "room.delete", input: { roomId: R("proj") } }))).toEqual([
      "room:proj:control:room.delete",
    ]);
    expect(
      targets(kernelRequirements(graph, { op: "room.delete", input: { roomId: R("private") } })),
    ).toEqual(["room:private:control:room.delete"]);
    expect(targets(kernelRequirements(graph, { op: "card.delete", input: { cardId: C("doc") } }))).toEqual([
      "card:doc:control:card.delete",
    ]);
  });

  it("member.delete needs control on the top Room, as member.set", () => {
    expect(
      targets(kernelRequirements(graph, { op: "member.delete", input: { memberId: M("bob") } })),
    ).toEqual(["room:kitshn:control:member.delete"]);
  });

  it("wire.set needs control on the new target and on the old target of a moved Wire", () => {
    const fields = {
      who: M("bob"),
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    } as const;
    expect(
      targets(
        kernelRequirements(graph, {
          op: "wire.set",
          input: { ...fields, wireId: null, targetKind: "room", targetId: R("work") },
        }),
      ),
    ).toEqual(["room:work:control:wire.set"]);
    expect(
      targets(
        kernelRequirements(graph, {
          op: "wire.set",
          input: { ...fields, wireId: W("old"), targetKind: "room", targetId: R("work") },
        }),
      ),
    ).toEqual(["room:work:control:wire.set", "card:doc:control:wire.set"]);
    expect(targets(kernelRequirements(graph, { op: "wire.delete", input: { wireId: W("old") } }))).toEqual([
      "card:doc:control:wire.delete",
    ]);
    expect(() => kernelRequirements(graph, { op: "wire.delete", input: { wireId: W("ghost") } })).toThrow();
  });

  it("member.set and pause.set need control on the top Room", () => {
    expect(targets(kernelRequirements(graph, { op: "pause.set", input: { paused: true } }))).toEqual([
      "room:kitshn:control:pause.set",
    ]);
    expect(
      targets(
        kernelRequirements(graph, {
          op: "member.set",
          input: { memberId: null, name: "s", kind: "set", add: [] },
        }),
      ),
    ).toEqual(["room:kitshn:control:member.set"]);
  });

  it("an ops-scoped Wire on the op passes its gate", () => {
    const scoped = buildGraph(
      world([
        wire("c", onCard("doc"), "ci", { level: "control", ops: ["card.move"] }),
        wire("r", onRoom("home"), "ci", { level: "control", ops: ["card.move"] }),
      ]),
    );
    const requirements = kernelRequirements(scoped, {
      op: "card.move",
      input: { cardId: C("doc"), toRoomId: R("home") },
    });
    expect(evaluateRule(scoped, { caller: M("ci"), passkey: false, requirements }, 0).verdict).toBe("run");
    const del = kernelRequirements(scoped, { op: "card.delete", input: { cardId: C("doc") } });
    expect(evaluateRule(scoped, { caller: M("ci"), passkey: false, requirements: del }, 0).verdict).toBe(
      "refuse",
    );
  });

  it("moving a card into Private only needs control on the card, and Folders in Private need control on Private", () => {
    expect(
      targets(
        kernelRequirements(graph, { op: "card.move", input: { cardId: C("doc"), toRoomId: R("private") } }),
      ),
    ).toEqual(["card:doc:control:card.move"]);
    expect(
      targets(
        kernelRequirements(graph, {
          op: "room.create",
          input: { name: "Vault", parentRoomId: R("private") },
        }),
      ),
    ).toEqual(["room:private:control:room.create"]);
    expect(
      targets(
        kernelRequirements(graph, {
          op: "room.move",
          input: { roomId: R("sub"), toParentRoomId: R("private") },
        }),
      ),
    ).toEqual(["room:sub:control:room.move", "room:private:control:room.move"]);
  });

  it("lets an owner move, edit and wire cards in Private and unwired Rooms through control on the top Room", () => {
    const owned = buildGraph(
      world(
        [
          wire("own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control" }),
          wire("bobWork", onRoom("work"), "bob", { level: "control" }),
          wire("ciTop", onRoom(KITSHN_ROOM_ID), "ci", { level: "control", ops: ["*"] }),
          wire("ghTop", onRoom(KITSHN_ROOM_ID), "gh", { level: "control", ops: ["card.move"] }),
        ],
        { cards: [card("secret", "private")] },
      ),
    );
    const run = (caller: string, call: KernelCall) =>
      evaluateRule(
        owned,
        { caller: M(caller), passkey: false, requirements: kernelRequirements(owned, call) },
        0,
      ).verdict;
    const out: KernelCall = { op: "card.move", input: { cardId: C("secret"), toRoomId: R("work") } };
    // Even with no Wire for alice on `work`, every Room inherits the Wire on the top Room.
    expect(run("alice", out)).toBe("run");
    expect(run("alice", { op: "card.set_data", input: { cardId: C("secret"), name: "x" } })).toBe("run");
    expect(run("alice", { op: "room.rename", input: { roomId: R("work"), name: "Agents" } })).toBe("run");
    // A full Wire on the top Room also opens every site. `ops: ["*"]` runs every op and opens none.
    expect(compileAccess(owned, C("app"), 0).allow.map((entry) => entry.leafId)).toEqual(["alice", "bob"]);
    const rename: KernelCall = { op: "room.rename", input: { roomId: R("work"), name: "Agents" } };
    for (const call of [out, rename, { op: "pause.set", input: { paused: true } } as const])
      expect(run("ci", call)).toBe("run");
    const full = {
      caller: M("ci"),
      passkey: false,
      requirements: [need(onRoom(KITSHN_ROOM_ID), "control", null)],
    };
    expect(evaluateRule(owned, full, 0).verdict).toBe("refuse");
    // A Wire on the top Room that names one op covers that op everywhere, and no other op.
    expect(run("gh", out)).toBe("run");
    expect(run("gh", rename)).toBe("refuse");
    expect(run("bob", out)).toBe("refuse");
  });

  it("keeps the passkey need of the Wire on the top Room across Private and unwired Rooms", () => {
    const owned = buildGraph(
      world(
        [
          wire("own", onRoom(KITSHN_ROOM_ID), "alice", { level: "control", needsPasskey: true }),
          wire("direct", onCard("secret"), "bob", { level: "use" }),
        ],
        { cards: [card("secret", "private")] },
      ),
    );
    const move = kernelRequirements(owned, {
      op: "card.move",
      input: { cardId: C("secret"), toRoomId: R("work") },
    });
    const run = (caller: string, passkey: boolean, requirements = move) =>
      evaluateRule(owned, { caller: M(caller), passkey, requirements }, 0);
    expect(run("alice", false)).toMatchObject({ verdict: "refuse", passkeyHelps: true });
    expect(run("alice", true).verdict).toBe("run");
    expect(run("bob", false, [need(onCard("secret"), "use")]).verdict).toBe("run");
    expect(run("bob", false).verdict).toBe("refuse");
    // The owner reaches the site of a Private card with a passkey login.
    expect(
      compileAccess(owned, C("secret"), 0).allow.map((entry) => [entry.leafId, entry.needsPasskey]),
    ).toEqual([
      ["alice", true],
      ["bob", false],
    ]);
  });

  it("attaching a workload via card.set_capability requires Room control when placeless and place control when placed", () => {
    const g = buildGraph(
      world([], {
        cards: [
          card("plain", "work", { capabilities: {} }),
          card("placed", "work", { placeId: "box", capabilities: {} }),
          card("running", "work", {
            placeId: "box",
            capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
          }),
        ],
      }),
    );
    expect(
      targets(
        kernelRequirements(g, {
          op: "card.set_capability",
          input: { cardId: C("plain"), capability: "workload", config: { driver: "site" } },
        }),
      ),
    ).toEqual(["card:plain:control:card.set_capability", "room:work:control:card.set_capability"]);
    expect(
      targets(
        kernelRequirements(g, {
          op: "card.set_capability",
          input: { cardId: C("placed"), capability: "workload", config: { driver: "compose" } },
        }),
      ),
    ).toEqual(["card:placed:control:card.set_capability", "card:box:control:card.set_capability"]);
    expect(
      targets(
        kernelRequirements(g, {
          op: "card.set_capability",
          input: { cardId: C("running"), capability: "workload", config: { driver: "compose" } },
        }),
      ),
    ).toEqual(["card:running:control:card.set_capability"]);
  });
});

describe("movedBy", () => {
  const graph = buildGraph(world());
  it.each<[KernelCall, string, string]>([
    [{ op: "card.move", input: { cardId: C("app"), toRoomId: R("work") } }, "app", "work"],
    [{ op: "card.move", input: { cardId: C("app"), toRoomId: PRIVATE_ROOM_ID } }, "app", PRIVATE_ROOM_ID],
    [{ op: "room.move", input: { roomId: R("proj"), toParentRoomId: R("home") } }, "proj", "home"],
  ])("reads what moves and where from what %j needs", (call, what, to) => {
    const moved = movedBy(call.op, kernelRequirements(graph, call));
    expect([moved?.what.targetId, moved?.toRoomId]).toEqual([what, to]);
  });
  it("is null for a call that moves nothing", () => {
    const call: KernelCall = { op: "card.delete", input: { cardId: C("app") } };
    expect(movedBy(call.op, kernelRequirements(graph, call))).toBeNull();
  });
});
