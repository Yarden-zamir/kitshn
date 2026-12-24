import { describe, expect, it } from "vitest";
import { chooseMetricsPort } from "./tunnel.ts";

describe("the metrics port of the tunnel (K-632)", () => {
  it("moves only when the tunnel does not run and the port is busy", async () => {
    const choose = (kept: number | null, running: boolean, free: boolean) =>
      chooseMetricsPort(
        kept,
        running,
        async () => free,
        async () => 50000,
      );
    expect(await choose(40000, true, false)).toBe(40000);
    expect(await choose(40000, false, true)).toBe(40000);
    expect(await choose(40000, false, false)).toBe(50000);
    expect(await choose(null, true, false)).toBe(50000);
  });
});
