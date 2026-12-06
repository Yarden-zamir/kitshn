import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { EnvSchema, envValueProblem, localEnvValue, patternProblem } from "./env.ts";

describe("env patterns (K-808)", () => {
  it("refuses a pattern that can backtrack without bound, and keeps the usual ones", () => {
    for (const pattern of [
      "^(a+)+$",
      "(a*)+",
      "(a+)*",
      "(a|b+)+",
      "(a|a)+",
      "(\\w+)\\1",
      "(?=a)b",
      "^.*.*.*.*$",
      "^[^](a+)+[^]$",
      "^a{0,999}a{0,999}a{0,999}a{0,999}a{0,999}a{0,999}$",
    ])
      expect([pattern, patternProblem(pattern)]).toEqual([pattern, expect.any(String)]);
    for (const pattern of ["^[0-9a-f]{64}$", "^sk_[A-Za-z0-9]+$", "^https?://[a-z0-9.-]+(:[0-9]+)?(/.*)?$"])
      expect([pattern, patternProblem(pattern)]).toEqual([pattern, null]);
    const decode = Schema.decodeUnknownExit(EnvSchema);
    expect(decode({ KEY: { kind: "secret", pattern: "^(a+)+$" } })._tag).toBe("Failure");
    expect(decode({ KEY: { kind: "secret", pattern: "^sk_[A-Za-z0-9]+$" } })._tag).toBe("Success");
  });

  it("never runs an unsafe pattern or a pattern on a long value", () => {
    const slow = envValueProblem({ kind: "secret", pattern: "^(a+)+$" }, `${"a".repeat(64)}!`);
    expect(slow).toContain("does not run");
    expect(envValueProblem({ kind: "secret", pattern: "^a+$" }, "a".repeat(300))).toContain("at most 256");
    expect(envValueProblem({ kind: "secret", pattern: "^sk_[A-Za-z0-9]+$" }, "sk_abc")).toBeNull();
  });
});

describe("local env values", () => {
  it("never gives a preview the param of a secret that previews take only from preview:<KEY>", () => {
    const spec = { kind: "secret", preview: "override" } as const;
    expect(localEnvValue(spec, "prod-secret", false)).toEqual({ value: "prod-secret" });
    expect(localEnvValue(spec, "prod-secret", true)).toEqual({ problem: expect.stringContaining("preview") });
    expect(localEnvValue({ ...spec, optional: true }, "prod-secret", true)).toEqual({ value: null });
  });
});
