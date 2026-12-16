import { describe, it, expect, vi } from "vitest";
import {
  fresh,
  ROUTE_KINDS,
  RouteEvidence,
  routeResponse,
  probeRelay,
  type RouteScope,
  type RouteResult,
} from "./connectivity.ts";

const scope: RouteScope = {
  machine: "box",
  generation: "a",
  viewer: "one",
  destination: "here",
  route: "direct",
  operation: "session",
};
describe("route evidence", () => {
  it("does not promote another caller, machine, operation, route or destination", () => {
    const cache = new RouteEvidence();
    cache.begin(scope)({ outcome: "reached" }, 100);
    expect(cache.read(scope, 60099)?.stale).toBe(false);
    expect(cache.read(scope, 60100)?.stale).toBe(true);
    expect(fresh(100, 99)).toBe(false);
    for (const change of [
      { viewer: "two" },
      { machine: "other" },
      { generation: "b" },
      { operation: "transfer" as const },
      { destination: "there" },
      ...ROUTE_KINDS.filter((route) => route !== "direct").map((route) => ({ route })),
    ]) {
      expect(cache.read({ ...scope, ...change })).toBeUndefined();
    }
    const late = cache.begin(scope);
    cache.begin(scope)({ outcome: "unreachable", http: 530 }, 200);
    expect(late({ outcome: "reached" }, 300)).toBe(false);
    expect(cache.read(scope, 300)).toEqual({
      outcome: "unreachable",
      http: 530,
      attemptedAt: 200,
      lastSuccess: 100,
      stale: false,
    });
    const lost = cache.begin(scope);
    cache.stale();
    expect(lost({ outcome: "reached" })).toBe(false);
    expect(cache.read(scope, 310)?.stale).toBe(true);
    cache.reset();
    expect(cache.read(scope)).toBeUndefined();
  });
  it("coalesces concurrent attempts and backs off without scheduling retries", async () => {
    vi.useFakeTimers();
    try {
      const cache = new RouteEvidence();
      const request = vi.fn(async (): Promise<RouteResult> => ({ outcome: "refused" }));
      await Promise.all([cache.check(scope, request), cache.check(scope, request)]);
      await cache.check(scope, request);
      expect(request).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2001);
      await cache.check(scope, request);
      expect(request).toHaveBeenCalledTimes(2);
      expect(cache.retryAt(scope) - Date.now()).toBe(4000);
    } finally {
      vi.useRealTimers();
    }
  });
  it("requires a matching reply and explicit login evidence", async () => {
    expect(routeResponse(new Response(null, { status: 204 }), "nonce").outcome).toBe("unknown");
    expect(
      routeResponse(new Response(null, { status: 302, headers: { location: "https://other.example" } }), "n")
        .outcome,
    ).toBe("unknown");
    expect(routeResponse({ type: "opaque", status: 0 } as Response, "n").outcome).toBe("unknown");
    expect(
      await probeRelay(
        async () => {
          throw Error("lost reply");
        },
        new URL("https://example.test/session"),
        {},
        scope,
      ),
    ).toEqual({ outcome: "unknown" });
  });
});
