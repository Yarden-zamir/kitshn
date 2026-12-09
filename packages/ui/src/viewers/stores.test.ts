import { describe, expect, it } from "vitest";
import { decodeStoreList } from "./stores.ts";

const key = (name: string, secret: boolean) => ({
  key: name,
  secret,
  allowInPreviews: true,
  previewOverride: false,
});

describe("decodeStoreList", () => {
  it("shows a vault with any secret as secrets, and one with plain values only as values", () => {
    expect(
      decodeStoreList({ keys: [key("API_TOKEN", true), { ...key("REGION", false), value: "eu" }] }),
    ).toEqual({
      kind: "secrets",
      keys: [key("API_TOKEN", true), key("REGION", false)],
    });
    expect(decodeStoreList({ keys: [] })).toEqual({ kind: "secrets", keys: [] });
    expect(decodeStoreList({ keys: [{ ...key("REGION", false), value: "eu", previewValue: "us" }] })).toEqual(
      {
        kind: "values",
        keys: [key("REGION", false)],
        values: { REGION: "eu" },
        previewValues: { REGION: "us" },
      },
    );
  });

  it("refuses a malformed answer instead of showing it", () => {
    expect(() => decodeStoreList({ keys: [{ key: "A" }] })).toThrow(/list of keys/);
    expect(() => decodeStoreList({ keys: [{ ...key("A", false), value: 1 }] })).toThrow(/list of keys/);
    expect(() => decodeStoreList({ kind: "other" })).toThrow(/list of keys/);
  });
});
