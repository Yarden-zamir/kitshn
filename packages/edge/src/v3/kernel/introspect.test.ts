import { describe, expect, it } from "vitest";
import { servableOps } from "./introspect.ts";

describe("servableOps", () => {
  it("drops an op of a mode that the Worker no longer serves, so one old daemon cannot fail state.read", () => {
    const ops = [
      { name: "compose.logs", level: "use", mode: "call" },
      { name: "compose.logs_live", level: "use", mode: "stream" },
      { name: "exec.run", level: "control", mode: "session" },
    ] as const;
    expect(servableOps(ops).map((op) => op.name)).toEqual(["compose.logs", "exec.run"]);
  });
});
