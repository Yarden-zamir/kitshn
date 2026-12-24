// Who may approve a request of their own: the table of the design (#829), for the ordinary rule and for combined
// approvals.
import { describe, expect, it } from "vitest";
import { buildGraph } from "./build.ts";
import type { MemberId } from "./model.ts";
import { organizeEffects } from "./organize.ts";
import { mayAskThemselves } from "./rule-scope.ts";
import { evaluateAnswer, evaluateRule, type Requirement } from "./rule.ts";
import { M, identity, leaf, onCard, onRoom, set, wire, world } from "./testkit.ts";
import { buildWirePolicy, type PolicyCall } from "./wire-policy.ts";
import {
  normalizeWireRequirements,
  ordinaryConditions,
  parseWireRequirements,
  preservesRequirements,
  unionRequirements,
} from "./wire-requirements.ts";

const app = onCard("app");
const approval = (id: string, self: boolean) => ({ kind: "approval", memberId: M(id), self }) as const;
// Dana signs in with two addresses and has a token. Sam and Lee are other people, and bot is a Member of its own.
const members = [
  leaf("dana", "person"),
  leaf("dana-work", "person"),
  leaf("dana-token", "token"),
  identity("Dana", "dana", "dana-work", "dana-token"),
  leaf("lee", "person"),
  leaf("sam", "person"),
  leaf("bot", "token"),
  set("Team", "Dana", "lee", "sam"),
];
const everybody = ["dana", "dana-work", "dana-token", "lee", "sam", "bot"].map(M);
const owners = everybody.map((id) => wire("full-" + id, onRoom("kitshn"), id, { level: "control" }));
const need = { ...app, level: "use", op: "files.write" } as const;

/** Who can answer now, by approver. */
function combined(caller: string, rows: ReturnType<typeof approval>[], answers: [string, string][] = []) {
  const { asks: _, needsPasskey: __, ...scope } = wire("ask", app, caller, { level: "use" });
  const policy = buildWirePolicy(
    {
      ...world([], { members }),
      wires: [
        { ...scope, requirements: rows },
        ...owners.filter(({ who }) => who !== M(caller)).map((w) => ({ ...w })),
      ],
    },
    { defaultAgeMs: 600_000, methods: () => [] },
  );
  const call: PolicyCall = {
    caller: M(caller),
    requirements: [need],
    verified: () => true,
    answerVerified: () => true,
    signedCheck: () => "ready",
    frozen: [scope.id],
    answers: new Map(answers.map(([row, by]) => [M(row), M(by)])),
  };
  const decision = policy.evaluate(call, 0);
  if (decision.verdict === "refuse") return null;
  return Object.fromEntries([...decision.eligible].map(([id, by]) => [id, [...by].sort()]));
}
/** The same for one approval, by the ordinary rule: null when nobody could answer, so it never asks. */
function ordinary(caller: string, row: ReturnType<typeof approval>) {
  const asks = wire("ask", app, caller, {
    level: "use",
    asks: row.memberId,
    ...(row.self ? {} : { self: false as const }),
  });
  const graph = buildGraph(world([asks, ...owners.filter(({ who }) => who !== M(caller))], { members }));
  if (evaluateRule(graph, { caller: M(caller), requirements: [need], passkey: false }, 0).verdict !== "ask")
    return null;
  const ask = { caller: M(caller), passkey: false, approverId: row.memberId, requirements: [need] };
  const answers = (approver: MemberId) =>
    evaluateAnswer(graph, { approver, passkey: false, ask, grant: null }, 0).verdict === "run";
  return everybody.filter(answers).sort();
}

describe("a request of one's own", () => {
  // Dana asks from one login and answers from another, because the login that asks holds only the Wire that asks.
  it.each([
    ["dana", "Dana", true, ["dana-work"]],
    ["dana", "Dana", false, null],
    ["dana", "Team", true, ["dana-work", "lee", "sam"]],
    ["dana", "Team", false, ["lee", "sam"]],
    ["bot", "Dana", true, ["dana", "dana-token", "dana-work"]],
    ["bot", "Dana", false, ["dana", "dana-token", "dana-work"]],
    ["dana-token", "Dana", true, ["dana", "dana-work"]],
    ["dana-token", "Dana", false, null],
  ])("%s asks %s, self %s", (caller, approver, self, who) => {
    const row = approval(approver, self);
    expect(ordinary(caller, row)).toEqual(who);
    expect(combined(caller, [row])).toEqual(who && { [approver]: who });
  });

  it("counts nobody twice, and lets the asking person give one of two approvals", () => {
    const both = [approval("Dana", true), approval("lee", true)];
    expect(combined("dana", both)).toEqual({ Dana: ["dana-work"], lee: ["lee"] });
    expect(combined("dana", both, [["Dana", "dana-work"]])).toEqual({ lee: ["lee"] });
    expect(combined("dana", [approval("Dana", false), approval("lee", true)])).toBeNull();
    // Dana gave the approval of the Team, so nobody is left for their own.
    expect(combined("bot", [approval("Dana", true), approval("Team", true)], [["Team", "dana"]])).toBeNull();
  });

  it("keeps the stricter answer wherever two shares meet or one is passed on", () => {
    const [yes, no] = [approval("Dana", true), approval("Dana", false)];
    expect(unionRequirements([yes, no])).toEqual([no]);
    expect(preservesRequirements({ requirements: [no] }, { requirements: [yes] })).toBe(false);
    expect(preservesRequirements({ requirements: [yes] }, { requirements: [no] })).toBe(true);
    // The older form of a share cannot say no, so it never stands for one that does.
    expect(preservesRequirements({ requirements: [no] }, { asks: M("Dana"), needsPasskey: false })).toBe(
      false,
    );
    const held = wire("held", app, "sam", { level: "use", asks: "Dana", self: false });
    const graph = buildGraph(world([held], { members }));
    const { id: _, targetKind: __, targetId: ___, self: ____, ...fields } = held;
    const move = { name: "New", parentRoomId: null, promoteWireIds: [held.id], wires: [fields] };
    const cards = [{ cardId: app.targetId, fromRoomId: graph.cards.get(app.targetId as never)!.roomId }];
    expect(() => organizeEffects(graph, { ...move, cards, requestId: "1" } as never, 0)).toThrow("matching");
  });

  it("reads a stored approval without the choice as yes, and refuses any other value", () => {
    const old = { kind: "approval", memberId: "Dana" };
    expect(parseWireRequirements([old])).toEqual([approval("Dana", true)]);
    expect(normalizeWireRequirements({ asks: M("Dana"), needsPasskey: false })).toEqual([
      approval("Dana", true),
    ]);
    for (const self of [null, 1, "no"]) expect(() => parseWireRequirements([{ ...old, self }])).toThrow();
    expect(() => parseWireRequirements([{ ...old, other: true }])).toThrow();
    // The ordinary rule enforces a no, so it does not limit the share to a few operations.
    expect(ordinaryConditions({ requirements: [approval("Dana", false)] }, 600_000)).toEqual({
      asks: "Dana",
      needsPasskey: false,
      self: false,
    });
  });

  it("counts only the shares that let this call ask, with the proof that the caller had", () => {
    const doc = { ...onCard("doc"), level: "use", op: "files.write" } as const;
    const graph = buildGraph(
      world(
        [
          wire("full", onRoom("kitshn"), "dana-work", { level: "control" }),
          wire("strict", app, "dana", { level: "use", asks: "Team", self: false }),
          // It says yes, and only a login with a passkey can ask through it.
          wire("proved", app, "dana", { level: "use", asks: "Team", needsPasskey: true }),
          wire("asks", onCard("box"), "dana", { level: "use", asks: "Team" }),
          wire("holds", onCard("doc"), "dana", { level: "use" }),
          // It says no, and nothing asks through it, because Dana holds this Card already.
          wire("spare", onCard("doc"), "dana", { level: "use", asks: "Team", self: false }),
        ],
        { members },
      ),
    );
    const answer = (passkey: boolean, ...requirements: Requirement[]) => {
      const call = { caller: M("dana"), passkey, requirements };
      expect(evaluateRule(graph, call, 0).verdict).toBe("ask");
      const ask = { ...call, approverId: M("Team") };
      return evaluateAnswer(graph, { approver: M("dana-work"), passkey: true, ask, grant: null }, 0).verdict;
    };
    expect(answer(false, need)).toBe("refuse");
    expect(answer(true, need)).toBe("run");
    expect(answer(false, { ...onCard("box"), level: "use", op: "files.write" }, doc)).toBe("run");
  });

  it("matters only for an approver who can be the one who asks", () => {
    const graph = buildGraph(world([], { members }));
    const matters = (who: string, approver: string) => mayAskThemselves(graph, M(who), M(approver));
    expect([matters("dana", "Dana"), matters("dana-token", "dana"), matters("Team", "lee")]).toEqual([
      true,
      true,
      true,
    ]);
    // Everyone stands for each login.
    expect([matters("everyone", "Dana"), matters("dana", "everyone"), matters("bot", "everyone")]).toEqual([
      true,
      true,
      false,
    ]);
    expect([matters("bot", "Dana"), matters("sam", "lee"), matters("dana", "bot")]).toEqual([
      false,
      false,
      false,
    ]);
  });
});
