import { describe, expect, it } from "vitest";
import { actionRequirements, actionsOf } from "./actions.ts";
import { capabilityCard } from "./capability-card.ts";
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
    expect(byName.get("check-api")).toMatchObject({
      kind: "http",
      hidden: false,
      run: [],
      http: { method: "GET", url: "https://api.riffle.example.com/health" },
    });
    expect(byName.get("test-token")).toMatchObject({ kind: "http", hidden: true });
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
    const token = actionsOf(riffle).find((action) => action.name === "test-token");
    expect(token).toBeDefined();
    expect(actionRequirements(riffle, token!).map((need) => [need.level, need.op])).toEqual([
      ["control", "action.test-token"],
      ["control", "secrets.read.API_TOKEN"],
    ]);
  });
});
