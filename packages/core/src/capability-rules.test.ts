import { describe, expect, it } from "vitest";
import { opWritesCapability } from "./capability-rules.ts";

describe("opWritesCapability", () => {
  it("lets card.remove_capability remove exactly what card.set_capability may set", () => {
    for (const key of ["values_meta", "workload", "external:t3"] as const) {
      expect(opWritesCapability(key, "card.set_capability")).toBe(true);
      expect(opWritesCapability(key, "card.remove_capability")).toBe(true);
    }
    for (const key of ["place", "proxy", "actions", "data", "zone"] as const) {
      expect(opWritesCapability(key, "card.set_capability")).toBe(false);
      expect(opWritesCapability(key, "card.remove_capability")).toBe(false);
    }
  });
});
