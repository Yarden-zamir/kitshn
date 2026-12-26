import { buildGraph } from "@kitshn/core";
import { expect, it } from "vitest";
import { identity, leaf, M, onRoom, set, wire, world } from "../../../../core/src/testkit.ts";
import type { Ask } from "../db/store.ts";
import { approvesAsk, askAudience, askedAudience, askView, encodeSpec, readsAsk } from "./asks.ts";
import { defaultWires, resolveSuggest } from "./suggest.ts";

const app = leaf("Calendar", "oauth");
const graph = buildGraph(
  world([wire("owner", onRoom("kitshn"), "alice", { level: "control" })], { members: [app] }),
);
const { wires } = resolveSuggest(
  graph,
  {
    wires: [
      { who: { kind: "member", name: "calendar" }, level: "view" },
      { who: { kind: "everyone" }, level: "use", asks: "Calendar" },
      { who: { kind: "member", name: "bob" }, level: "use", asks: "alice" },
    ],
  },
  { memberId: M("alice"), now: 1 },
);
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
  expect(readsAsk(graph, direct, app.id, 1)).toBe(false);
  expect(askAudience(graph, direct, 1)).toEqual(["gh"]);
  expect(askAudience(graph, { ...ask, approver: "everyone" }, 1)).not.toContain(app.id);
  expect(askAudience(graph, ask, 1)).toEqual(["alice", "gh"]);
});

it("asks only somebody else when the share says that nobody approves their own request", () => {
  const share = (self?: false) =>
    buildGraph(
      world(
        [
          wire("owner", onRoom("kitshn"), "alice", { level: "control" }),
          wire("ask", onRoom("home"), "web", {
            level: "control",
            asks: "Owners",
            ...(self === false && { self }),
          }),
        ],
        {
          members: [
            leaf("web", "person"),
            identity("Alice", "alice", "web"),
            { ...set("Owners", "Alice", "bob"), name: "Owners of dana@example.com" },
          ],
        },
      ),
    );
  const own = { ...ask, caller: "web", approver: "Owners" };
  const seen = (on: ReturnType<typeof share>, viewer: string) => ({
    reads: readsAsk(on, own, M(viewer), 1),
    asked: approvesAsk(on, own, M(viewer), 1),
    problem: askView(own, on, 1, { viewer: M(viewer) }).cannotApprove,
  });
  expect(seen(share(), "alice")).toEqual({ reads: true, asked: true, problem: null });
  expect(askedAudience(share(), own, 1)).toEqual(["alice", "web", "bob"]);
  expect(seen(share(false), "alice")).toEqual({
    reads: true,
    asked: false,
    problem: "You can't approve your own request here. Somebody else from Owners of dana has to approve it.",
  });
  expect(seen(share(false), "bob")).toEqual({ reads: true, asked: true, problem: null });
  expect(askedAudience(share(false), own, 1)).toEqual(["web", "bob"]);
});
