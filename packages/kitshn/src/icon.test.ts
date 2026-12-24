import { describe, expect, it } from "vitest";
import { iconType } from "./icon.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const text = (value: string) => new TextEncoder().encode(value);

describe("card icon (K-1112, K-1113)", () => {
  it("knows image types by their bytes, not by their name", () => {
    expect(iconType(PNG)).toBe("image/png");
    expect(iconType(new Uint8Array([0, 0, 1, 0, 1, 0]))).toBe("image/x-icon");
    expect(iconType(text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(
      "image/svg+xml",
    );
    expect(iconType(text("<html><svg></svg></html>"))).toBeNull();
    expect(iconType(new Uint8Array())).toBeNull();
  });
});
