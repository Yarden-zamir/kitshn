import { describe, expect, it } from "vitest";
import { opButtonOpProblem } from "./active-site.ts";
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

describe("a button of an Active Site", () => {
  it("never moves the data or the files of a Site", () => {
    for (const op of ["site.export", "site.import", "site.upload_add", "site.upload_read"])
      expect(opButtonOpProblem(op), op).toBe(`An op button may not run ${op}.`);
    expect(opButtonOpProblem("site.kv_set")).toBeNull();
    expect(opButtonOpProblem("copies.recovery_key")).not.toBeNull();
  });

  it("never sees or blocks a visitor, with the rights of an owner who opens the page", () => {
    for (const op of ["site.visitors", "site.block_visitor", "site.unblock_visitor"])
      expect(opButtonOpProblem(op), op).toBe(`An op button may not run ${op}.`);
  });
});
