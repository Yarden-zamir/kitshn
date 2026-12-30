import { describe, expect, it } from "vitest";
import { decodeStoreList, keyMetaChange } from "./stores.ts";

const key = (name: string, secret: boolean) => ({
  key: name,
  secret,
  allowInPreviews: true,
  previewOverride: false,
});

describe("decodeStoreList", () => {
  it("keeps the plain values of a card that mixes both, and names a card of plain values only as values", () => {
    expect(
      decodeStoreList({ keys: [key("API_TOKEN", true), { ...key("REGION", false), value: "eu" }] }),
    ).toEqual({
      kind: "secrets",
      keys: [key("API_TOKEN", true), key("REGION", false)],
      values: { REGION: "eu" },
      previewValues: {},
    });
    // Whoever learned only the names has no value, and no empty one either.
    expect(decodeStoreList({ keys: [key("REGION", false)] }).values).toEqual({});
    expect(decodeStoreList({ keys: [] })).toEqual({
      kind: "secrets",
      keys: [],
      values: {},
      previewValues: {},
    });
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

describe("keyMetaChange", () => {
  it("sends only what differs, with null for a field that goes", () => {
    const before = { description: "Old", expiresAt: 5, allowInPreviews: false };
    expect(keyMetaChange("A", before, { description: "New", allowInPreviews: false })).toEqual({
      keys: { A: { description: "New", expiresAt: null } },
    });
    // The page does not know the settings of this key, so it takes none of them out.
    expect(keyMetaChange("A", undefined, { rotateUrl: "https://example.com" })).toEqual({
      keys: { A: { rotateUrl: "https://example.com" } },
    });
  });
});
