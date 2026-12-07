import { describe, expect, it } from "vitest";
import { CARD_HEALTH_STATES, CARD_PROBLEMS, healthRank } from "./health.ts";
import { decodeStatsOpInput, statsOpNames, statsOps } from "./stats-ops.ts";

describe("stats op contracts", () => {
  it("fills the window and point defaults, and every stats op reads at view", () => {
    expect(statsOpNames.toSorted()).toEqual(["compose.stats", "place.stats"]);
    for (const name of statsOpNames) {
      expect(decodeStatsOpInput(name, { cardId: "box" })).toEqual({
        cardId: "box",
        window: "6h",
        maxPoints: 120,
      });
      expect(statsOps[name].read).toBe(true);
      expect(statsOps[name].level).toBe("view");
    }
  });

  it("refuses a window or point count outside the contract", () => {
    expect(() => decodeStatsOpInput("compose.stats", { cardId: "a", window: "7d" })).toThrow();
    expect(() => decodeStatsOpInput("compose.stats", { cardId: "a", maxPoints: 9 })).toThrow();
    expect(() => decodeStatsOpInput("place.stats", { cardId: "a", maxPoints: 361 })).toThrow();
  });

  it("ranks the worst health first and never sends healthy as a problem", () => {
    expect(healthRank("oom-killed")).toBeLessThan(healthRank("crash-loop"));
    expect(healthRank("crash-loop")).toBeLessThan(healthRank("unhealthy"));
    expect(healthRank("stopped")).toBeLessThan(healthRank("healthy"));
    expect(CARD_PROBLEMS).toEqual(CARD_HEALTH_STATES.filter((state) => state !== "healthy"));
  });
});
