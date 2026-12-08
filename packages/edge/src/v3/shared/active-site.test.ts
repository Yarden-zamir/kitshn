import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUBLIC_RATE_LIMIT,
  MAX_HOOKS,
  MAX_PATCH_DEPTH,
  PatchDepthError,
  RETRY_MAX_MS,
  SHARED_SCOPE,
  activeConfigOf,
  hasActiveFeatures,
  hookBody,
  hookPathProblem,
  ipBucket,
  keyProblem,
  mergePatch,
  parseHop,
  parseIfMatch,
  personalScope,
  rateLimitOf,
  receives,
  retryDelayMs,
  takeTurnstile,
  type HookConfig,
  type Json,
} from "./active-site.ts";

describe("Active Site helpers", () => {
  it("merges an RFC 7396 patch without touching sibling keys or the prototype, and caps nesting depth", () => {
    const target: Json = { a: 1, nested: { keep: true, drop: 1 }, list: [1, 2] };
    expect(mergePatch(target, { nested: { drop: null, add: "x" }, list: [3] })).toEqual({
      a: 1,
      nested: { keep: true, add: "x" },
      list: [3],
    });
    expect(mergePatch(target, "replaced")).toBe("replaced");
    const patched = mergePatch(undefined, JSON.parse('{"__proto__": {"polluted": true}}') as Json);
    expect(Object.getPrototypeOf(patched)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    let deep: Json = 1;
    for (let i = 0; i <= MAX_PATCH_DEPTH + 2; i++) deep = { a: deep };
    expect(() => mergePatch(undefined, deep)).toThrow(PatchDepthError);
  });

  it("prefixes personal scopes so a Member named shared never collides with the shared scope", () => {
    expect(personalScope("shared")).not.toBe(SHARED_SCOPE);
    expect(receives({ principalId: "shared", name: "shared" }, personalScope("shared"))).toBe(true);
    expect(receives({ principalId: "other", name: "other" }, personalScope("shared"))).toBe(false);
    expect(receives({ principalId: null, name: null }, SHARED_SCOPE)).toBe(true);
    expect(receives({ principalId: null, name: null }, personalScope("shared"))).toBe(false);
  });

  it("reads If-Match versions and refuses anything else", () => {
    expect(parseIfMatch(null)).toBeNull();
    expect(parseIfMatch('"v3"')).toEqual({ kind: "version", version: 3 });
    expect(parseIfMatch('W/"v0"')).toEqual({ kind: "version", version: 0 });
    expect(parseIfMatch("*")).toEqual({ kind: "exists" });
    for (const bad of ['"3"', "v", "v01", "v-1", "v1.5", '"abc"'])
      expect(parseIfMatch(bad), bad).toBe("invalid");
  });

  it("refuses empty, long, slashed, control and reserved keys", () => {
    expect(keyProblem("notes", "shared")).toBeNull();
    expect(keyProblem("state", "me")).toBeNull();
    for (const bad of ["", "x".repeat(129), "a/b", "a\u0000b", "me", "state"])
      expect(keyProblem(bad, "shared"), bad).not.toBeNull();
  });
});

describe("Active Site hooks", () => {
  const card = { kind: "card", cardId: "t3", path: "/api/hooks/x" };
  const decode = (hooks: unknown) => activeConfigOf({ active: { hooks } });

  it("decodes hook configs, and turns any invalid one into a plain static site", () => {
    const config = decode({
      submit: { target: card, delivery: "queue", maxAttempts: 20, rateLimit: false },
      notify: {
        target: { kind: "external", urlStore: { storeId: "vault", key: "URL" }, method: "PUT" },
        envelope: "raw",
        turnstile: { secretStore: { storeId: "vault", key: "TURNSTILE" } },
      },
    });
    expect(hasActiveFeatures(config)).toBe(true);
    expect(hasActiveFeatures(decode({}))).toBe(false);
    const invalid = [
      { "Bad-Name": { target: card } },
      { x: { target: { ...card, path: "relative" } } },
      { x: { target: { ...card, method: "GET" } } },
      { x: { target: { kind: "external", url: "https://example.org" } } },
      { x: { target: card, maxAttempts: 51 } },
      { x: { target: card, maxBodyBytes: 1_048_577 } },
      { x: { target: card, rateLimit: { max: 0, windowSec: 60 } } },
      Object.fromEntries(Array.from({ length: MAX_HOOKS + 1 }, (_, i) => [`h${i}`, { target: card }])),
    ];
    for (const hooks of invalid) expect(decode(hooks), JSON.stringify(hooks).slice(0, 80)).toBeNull();
  });

  it("keeps a card path on the card's own origin", () => {
    expect(hookPathProblem("/api/hooks/x?y=1")).toBeNull();
    for (const path of ["api", "//evil.com/x", "/a/../b", "/a\\b", "/a#b", "/a b", "/a\u0000"])
      expect(hookPathProblem(path), path).not.toBeNull();
  });

  it("reads the hop count, backs off up to an hour, and rate-limits only public-use sites by default", () => {
    expect([parseHop(null), parseHop("2"), parseHop("-1"), parseHop("1.5"), parseHop("02")]).toEqual([
      0,
      2,
      "invalid",
      "invalid",
      "invalid",
    ]);
    expect([1, 2, 3].map(retryDelayMs)).toEqual([10_000, 20_000, 40_000]);
    expect(retryDelayMs(30)).toBe(RETRY_MAX_MS);
    const hook = { target: card } as HookConfig;
    expect(rateLimitOf(hook, true)).toEqual(DEFAULT_PUBLIC_RATE_LIMIT);
    expect(rateLimitOf(hook, false)).toBeNull();
    expect(rateLimitOf({ ...hook, rateLimit: false }, true)).toBeNull();
    expect(rateLimitOf({ ...hook, rateLimit: { max: 2, windowSec: 5 } }, false)).toEqual({
      max: 2,
      windowSec: 5,
    });
  });

  it("wraps the payload in the kitshn envelope, or sends it raw, and takes the Turnstile field out", () => {
    const call = {
      actor: { principalId: "id-ana", name: "Ana", kind: "identity", sets: ["crew"] },
      cardId: "board",
      hook: "submit",
      at: Date.UTC(2026, 0, 2),
      payload: { summary: "done" },
    };
    expect(hookBody(undefined, call)).toEqual({
      actor: { principalId: "id-ana", name: "Ana", kind: "identity", sets: ["crew"] },
      cardId: "board",
      hook: "submit",
      at: "2026-01-02T00:00:00.000Z",
      payload: { summary: "done" },
    });
    expect(hookBody("raw", call)).toEqual({ summary: "done" });
    expect(takeTurnstile(null, { _turnstile: "tok", a: 1 })).toEqual({ token: "tok", payload: { a: 1 } });
    expect(takeTurnstile("head", { _turnstile: "tok" })).toEqual({ token: "head", payload: {} });
    expect(takeTurnstile(null, [1])).toEqual({ token: null, payload: [1] });
  });
});

describe("ipBucket", () => {
  it("keeps an IPv4 address and folds an IPv6 address into its /64", () => {
    expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
    expect(ipBucket("::ffff:203.0.113.9")).toBe("203.0.113.9");
    const bucket = "2001:db8:1:2::/64";
    for (const ip of ["2001:db8:1:2:aaaa::1", "2001:db8:1:2:ffff:1:2:3", "2001:DB8:0001:0002::9%eth0"])
      expect(ipBucket(ip), ip).toBe(bucket);
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("2001:db8:1:3::1")).not.toBe(bucket);
    expect([ipBucket(null), ipBucket("")]).toEqual(["unknown", "unknown"]);
  });
});
