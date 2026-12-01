import { describe, expect, it } from "vitest";
import { decodeStoreList } from "./stores.ts";

const key = { key: "API_TOKEN", allowInPreviews: true, previewOverride: false };

describe("decodeStoreList", () => {
  it("takes a secret store without values and a value store with them", () => {
    expect(decodeStoreList({ kind: "secret-store", keys: [key] })).toEqual({
      kind: "secret-store",
      keys: [key],
    });
    const values = { kind: "value-store", keys: [key], values: { API_TOKEN: "x" }, previewValues: {} };
    expect(decodeStoreList(values)).toEqual(values);
  });

  it("refuses a malformed answer instead of showing it", () => {
    expect(() => decodeStoreList({ kind: "secret-store", keys: [{ key: "A" }] })).toThrow(/list of keys/);
    expect(() =>
      decodeStoreList({ kind: "value-store", keys: [key], values: { A: 1 }, previewValues: {} }),
    ).toThrow(/secret or value store/);
    expect(() => decodeStoreList({ kind: "other", keys: [] })).toThrow(/secret or value store/);
  });
});
