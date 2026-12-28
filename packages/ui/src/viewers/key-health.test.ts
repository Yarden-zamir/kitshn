import { ACTION_STAMPS, type Card } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { presetProblem, withAction, type PresetDraft } from "./key-health.ts";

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

describe("withAction", () => {
  it("sends no field that only kitshn writes, also of an Action that people approved", () => {
    const nightly = { title: "Nightly", level: "control", run: ["backup"], schedule: "0 3 * * *" };
    const stamps = { grantedBy: "bot", webhookNonce: "n", approval: "request", ofApp: true };
    expect(Object.keys(stamps)).toEqual([...ACTION_STAMPS]);
    const config = { nightly: { ...nightly, ...stamps } };
    const card = { capabilities: { actions: { version: 1, config, grantedBy: null } } } as unknown as Card;
    const check = { kind: "http", title: "Check", level: "use", url: "https://example.com/" };
    expect(withAction(card, "check", check, null)).toEqual({ actions: { nightly, check } });
  });
});
