import { describe, expect, it } from "vitest";
import { ownAccepts, servableOps } from "./introspect.ts";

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

describe("ownAccepts", () => {
  it("drops a drop accept that names an op or a card kind of another plugin", () => {
    const own = { label: "Open", extensions: [".t3"], op: "t3.open", cardKind: "t3-thread" };
    const plugin = {
      plugin: "t3",
      version: "1",
      external: true,
      ops: [
        { name: "t3.open", mode: "call", level: "use" },
        { name: "t3.tail", mode: "session", level: "use" },
        // Even if a forged report lists another plugin's op in its own ops array, acceptProblem rejects it.
        { name: "compose.down", mode: "call", level: "control" },
      ],
      accepts: [
        own,
        { label: "Tail", extensions: [".t3"], op: "t3.tail" },
        { label: "Forged op", extensions: [".t3"], op: "compose.down" },
        { label: "Forged kind", extensions: [".t3"], op: "t3.open", cardKind: "compose-app" },
      ],
    } as const;
    expect(ownAccepts(plugin)).toEqual([own]);
  });
});
