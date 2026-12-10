import { buildGraph, type CardId, type MemberId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { actionGate, actionRequirements, actionsOf } from "./actions.ts";
import { capabilityCard } from "./capability-card.ts";
import { demoGraph } from "./demo.ts";
import { RIFFLE_ACTIONS } from "./demo-exec.ts";

const riffle = capabilityCard({
  id: "riffle",
  roomId: "home",
  capabilities: { workload: { driver: "compose" }, actions: RIFFLE_ACTIONS },
});

describe("actionsOf", () => {
  it("reads an http Action and a hidden one next to command Actions", () => {
    const byName = new Map(actionsOf(riffle).map((action) => [action.name, action]));
    expect(byName.get("restart")).toMatchObject({ kind: "command", hidden: false, http: null });
    expect(byName.get("check_api")).toMatchObject({
      kind: "http",
      hidden: false,
      run: [],
      http: { method: "GET", url: "https://api.riffle.example.com/health" },
    });
    expect(byName.get("test_token")).toMatchObject({ kind: "http", hidden: true });
  });

  it("drops an http Action with no url, as the Worker refuses it", () => {
    const broken = capabilityCard({
      id: "c",
      roomId: "home",
      capabilities: { actions: { check: { kind: "http", title: "Check", level: "use" } } },
    });
    expect(actionsOf(broken)).toEqual([]);
  });
});

describe("actionRequirements", () => {
  it("needs the read of each key that an http Action sends, on its own card, as the Worker checks a manual run", () => {
    const token = actionsOf(riffle).find((action) => action.name === "test_token");
    expect(token).toBeDefined();
    expect(actionRequirements(riffle, token!).map((need) => [need.level, need.op])).toEqual([
      ["control", "action.test_token"],
      ["control", "secrets.read.API_TOKEN"],
    ]);
  });
});

describe("actionGate", () => {
  it("never runs an http Action whose key reference the map masked for the viewer", () => {
    const now = Date.UTC(2026, 11, 10, 12);
    const graph = buildGraph(demoGraph(now));
    const card = graph.cards.get("riffle" as CardId)!;
    const token = actionsOf(card).find((action) => action.name === "test_token")!;
    const you = "you" as MemberId;
    expect(actionGate(graph, you, card, token, now).kind).toBe("allow");
    const masked = {
      ...token,
      http: { ...token.http!, headers: { authorization: "Bearer {secret:[hidden]}" } },
    };
    expect(actionGate(graph, you, card, masked, now)).toMatchObject({ kind: "deny" });
  });
});
