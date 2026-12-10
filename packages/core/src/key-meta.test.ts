import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ValuesMetaConfig } from "./capabilities.ts";
import { DAY_MS, keyExpiry, keyMetas, nextExpiryCrossing, rotateUrlProblem } from "./key-meta.ts";

const decodes = (keys: Record<string, unknown>) => {
  try {
    Schema.decodeUnknownSync(ValuesMetaConfig)({ keys });
    return true;
  } catch {
    return false;
  }
};

describe("the metadata of a key", () => {
  it("keeps an entry of allowInPreviews alone valid, and takes every field", () => {
    expect(decodes({ API_TOKEN: { allowInPreviews: false } })).toBe(true);
    expect(decodes({ API_TOKEN: {} })).toBe(true);
    expect(
      decodes({
        API_TOKEN: {
          description: "CI token",
          expiresAt: 1_900_000_000_000,
          warnBeforeDays: 30,
          rotateUrl: "https://dash.cloudflare.com/profile/api-tokens",
          rotateAction: "rotate_token",
          testAction: "test_api_token",
        },
      }),
    ).toBe(true);
  });

  it("refuses a field out of its range", () => {
    for (const meta of [
      { rotateUrl: "http://example.com/" },
      { rotateUrl: "https://user:pw@example.com/" },
      { rotateUrl: "https://example.com/\n" },
      { rotateUrl: `https://example.com/${"a".repeat(2048)}` },
      { warnBeforeDays: 0 },
      { warnBeforeDays: 366 },
      { warnBeforeDays: 1.5 },
      { expiresAt: 0 },
      { expiresAt: 1.5 },
      { testAction: "Test" },
      { rotateAction: "1rotate" },
      { description: "x".repeat(241) },
    ])
      expect(decodes({ API_TOKEN: meta }), JSON.stringify(meta).slice(0, 60)).toBe(false);
    expect(rotateUrlProblem("https://example.com/rotate")).toBeNull();
  });
});

describe("keyExpiry", () => {
  const now = 1_800_000_000_000;
  const at = (left: number, warnBeforeDays?: number) =>
    keyExpiry({ expiresAt: now + left, ...(warnBeforeDays === undefined ? {} : { warnBeforeDays }) }, now);

  it("walks ok, expiring_window (14 days by default), expiring_24h and expired", () => {
    expect(keyExpiry({}, now)).toBeNull();
    expect(keyExpiry(undefined, now)).toBeNull();
    expect(at(15 * DAY_MS)).toMatchObject({ stage: "ok", status: "ok", daysLeft: 15 });
    expect(at(14 * DAY_MS)).toMatchObject({ stage: "expiring_window", status: "expiring", daysLeft: 14 });
    expect(at(DAY_MS + 1)).toMatchObject({ stage: "expiring_window", daysLeft: 2 });
    expect(at(DAY_MS)).toMatchObject({ stage: "expiring_24h", status: "expiring", daysLeft: 1 });
    expect(at(0)).toMatchObject({ stage: "expired", status: "expired", daysLeft: 0 });
    expect(at(-5 * DAY_MS)).toMatchObject({ stage: "expired", daysLeft: 0 });
    expect(at(20 * DAY_MS, 30)).toMatchObject({ stage: "expiring_window" });
  });

  it("names the next crossing, and none after expiry", () => {
    const meta = { expiresAt: now + 20 * DAY_MS, warnBeforeDays: 7 };
    expect(nextExpiryCrossing(meta, now)).toBe(now + 13 * DAY_MS);
    expect(nextExpiryCrossing(meta, now + 13 * DAY_MS)).toBe(now + 19 * DAY_MS);
    expect(nextExpiryCrossing(meta, now + 19 * DAY_MS)).toBe(now + 20 * DAY_MS);
    expect(nextExpiryCrossing(meta, now + 20 * DAY_MS)).toBeNull();
    expect(nextExpiryCrossing({}, now)).toBeNull();
  });

  it("reads the keys of a config and skips entries that are no object", () => {
    expect(keyMetas({ keys: { A: { expiresAt: 1 }, B: null, C: [1] } })).toEqual({ A: { expiresAt: 1 } });
    expect(keyMetas(null)).toEqual({});
  });
});
