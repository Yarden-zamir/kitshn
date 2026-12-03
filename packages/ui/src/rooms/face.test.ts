import { describe, expect, it } from "vitest";
import { kindLabel } from "./face.ts";

describe("card kind labels", () => {
  it("names a known kind, and reads an unknown plugin kind as its own words", () => {
    expect(kindLabel("cf-app")).toBe("Cloudflare Worker");
    expect(kindLabel("site.static")).toBe("Static site");
    expect(kindLabel("my-plugin.thing_kind")).toBe("My plugin thing kind");
  });
});
