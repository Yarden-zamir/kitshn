import { buildGraph } from "@kitshn/core";
import { expect, it } from "vitest";
import { leaf, M, onRoom, wire, world } from "../../../../core/src/testkit.ts";
import type { Ask } from "../db/store.ts";
import { answersAsk, askAudience, askView, encodeSpec } from "./asks.ts";
import { defaultWires, resolveSuggest } from "./suggest.ts";

const app = leaf("Calendar", "oauth");
const graph = buildGraph(
  world([wire("owner", onRoom("kitshn"), "alice", { level: "control" })], { members: [app] }),
);
const { wires } = resolveSuggest(graph, {
  wires: [
    { who: { kind: "member", name: "calendar" }, level: "view" },
    { who: { kind: "everyone" }, level: "use", asks: "Calendar" },
    { who: { kind: "member", name: "bob" }, level: "use", asks: "alice" },
  ],
});
const ask: Ask = {
  id: "ask",
  caller: "gh",
  approver: "alice",
  shape: "deploy.ensure_card",
  target: "home",
  state: "pending",
  createdAt: 0,
  expiresAt: 100,
  argsHash: "hash",
  spec: encodeSpec({
    op: "deploy.ensure_card",
    text: "Deploy",
    intent: null,
    requestedDuration: "once",
    requirements: [{ ...onRoom("home"), level: "control", op: "deploy.ensure_card" }],
    pending: [],
    usedAt: null,
    answer: null,
    deploy: { roomId: "home", missingRoom: null, wires, envSummary: [] },
  }),
};

it("skips connected apps in both Wire roles while keeping the names in the review", () => {
  expect(defaultWires(wires)).toMatchObject([{ who: { memberId: "bob" }, asks: "alice" }]);
  const deploy = askView(ask, graph, 1, { viewer: M("alice") }).deploy!;
  expect(deploy.wires[0]).toMatchObject({
    label: "calendar",
    skipped: expect.stringMatching(/connected app/i),
  });
  expect(deploy.wires[1]).toMatchObject({
    asksName: "Calendar",
    skipped: expect.stringMatching(/connected app/i),
  });
  expect(deploy.members.map((m) => m.id)).toContain("bob");
  expect(deploy.members.map((m) => m.id)).not.toContain(app.id);
});

it("never delivers an Ask to a connected app as an approver", () => {
  const direct = { ...ask, approver: app.id };
  expect(answersAsk(graph, direct, app.id, 1)).toBe(false);
  expect(askAudience(graph, direct, 1)).toEqual(["gh"]);
  expect(askAudience(graph, { ...ask, approver: "everyone" }, 1)).not.toContain(app.id);
  expect(askAudience(graph, ask, 1)).toEqual(["alice", "gh"]);
});
