import { describe, expect, it } from "vitest";
import { presetProblem, type PresetDraft } from "./key-health.ts";

describe("presetProblem", () => {
  it("takes a custom header only with the reference of the key's own kind, as the Worker reads it", () => {
    const custom = (value: string): PresetDraft => ({
      preset: "custom",
      url: "https://api.example.com/me",
      header: "Authorization",
      value,
    });
    expect(presetProblem(custom("Bearer {secret:TOKEN}"), "TOKEN", true)).toBeNull();
    expect(presetProblem(custom("Bearer {value:TOKEN}"), "TOKEN", false)).toBeNull();
    // A secret never reads as a plain value, and a plain value never as a secret.
    expect(presetProblem(custom("Bearer {value:TOKEN}"), "TOKEN", true)).toContain("{secret:TOKEN}");
    expect(presetProblem(custom("Bearer {secret:TOKEN}"), "TOKEN", false)).toContain("{value:TOKEN}");
  });
});
