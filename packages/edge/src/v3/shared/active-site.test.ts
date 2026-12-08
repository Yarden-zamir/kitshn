import { describe, expect, it } from "vitest";
import {
  MAX_PATCH_DEPTH,
  PatchDepthError,
  SHARED_SCOPE,
  keyProblem,
  mergePatch,
  parseIfMatch,
  personalScope,
  receives,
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
