import { describe, it, expect, vi } from "vitest";
import {
  closable,
  closesText,
  fresh,
  localConnection,
  openText,
  staysText,
  ROUTE_KINDS,
  RouteEvidence,
  routeResponse,
  probeRelay,
  probeSession,
  type OpenWork,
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
  it("converts Worker age once, independent of clock skew", () => {
    const info = localConnection(
      {
        agent: "connected",
        generation: "a",
        lastSeen: null,
        tunnelAgeMs: 59000,
        tunnel: { state: "ready", observedAt: 200000 },
      },
      100000,
    );
    expect(info.tunnel?.observedAt).toBe(41000);
    expect(fresh(info.tunnel!.observedAt, 100999)).toBe(true);
    expect(fresh(info.tunnel!.observedAt, 101000)).toBe(false);
    expect(localConnection(info, 110000)).toBe(info);
  });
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
  it.each(["TimeoutError", "AbortError"])("keeps %s uncertain", async (name) => {
    expect(
      await probeSession(
        async () => {
          throw new DOMException("lost", name);
        },
        new URL("https://example.test/session"),
        {},
        "g",
      ),
    ).toEqual({ outcome: "unknown" });
  });
  it("recognizes only a same-origin browser relay login redirect", async () => {
    const url = new URL("https://example.test/session");
    const redirect = async () => ({ type: "opaqueredirect", status: 0 }) as Response;

    const browser = { ...scope, destination: url.origin, route: "browser-relay" as const };
    expect(await probeRelay(redirect, url, {}, browser)).toEqual({ outcome: "login" });
    expect(await probeRelay(redirect, new URL("https://other.test/session"), {}, browser)).toEqual({
      outcome: "unknown",
    });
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

describe("what is open on a machine", () => {
  const open = (count: number, ...work: (readonly [OpenWork | null, string | null])[]) => ({
    count,
    open: work.map(([what, who], at) => ({ jobId: `j${at}`, what, who })),
  });
  it("counts the same work of one person once, and names no work that the viewer may not see", () => {
    const alex = ["terminal", "Alex"] as const;
    const texts = [
      open(1, alex),
      open(3, alex, ["command", "Sam"], ["command", "Sam"]),
      open(2, alex, [null, null]),
      open(1, [null, null]),
      // A Session that did not name its Job yet, which nothing can close.
      open(2, alex),
    ].map((each) => [openText(each), closesText(each)]);
    expect(texts).toEqual([
      ["1 open terminal of Alex", "the terminal"],
      ["1 open terminal of Alex and 2 running commands of Sam", "1 terminal and 2 commands"],
      ["1 open terminal of Alex and 1 more that you can't see", "the 2 things that are open there"],
      ["something open that you can't see", "what is open there"],
      ["1 open terminal of Alex and 1 more that you can't see", "1 of the 2 things that are open there"],
    ]);
  });
  it("says which deploys go on, and leaves them out of what it closes", () => {
    const deploy = (stays: string | null) => ({ jobId: "d", what: null, who: null, stays });
    const { open: terminal } = open(1, ["terminal", "Alex"]);
    expect(closable({ count: 3, open: [...terminal, deploy("riffle")] })).toEqual({
      count: 2,
      open: terminal,
    });
    expect(
      [[], ["riffle"], ["riffle", "shop"], [null], ["riffle", null]].map((apps) =>
        staysText({ open: apps.map(deploy) }),
      ),
    ).toEqual([
      "",
      "The deploy of riffle goes on, and the update starts by itself after it.",
      "The deploys of riffle and shop go on, and the update starts by itself after them.",
      "A deploy that you can't see goes on, and the update starts by itself after it.",
      "2 deploys go on, and the update starts by itself after them.",
    ]);
  });
});
