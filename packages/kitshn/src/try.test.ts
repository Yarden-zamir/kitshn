import { describe, expect, it } from "vitest";
import { pickApp } from "./try.ts";

describe("kitshn try (K-815)", () => {
  it("needs --app when the file has several apps", () => {
    const apps = { one: { output: "a" }, two: { output: "b" } };
    expect(() => pickApp(apps, null)).toThrow("--app");
    expect(() => pickApp(apps, "three")).toThrow("no app three");
    expect(() => pickApp(apps, "constructor")).toThrow("no app constructor");
    expect(pickApp(apps, "two").key).toBe("two");
  });
});
