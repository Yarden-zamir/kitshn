import { describe, expect, it } from "vitest";
import { decodeStoreList } from "./stores.ts";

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
