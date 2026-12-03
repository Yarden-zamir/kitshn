import { describe, expect, it } from "vitest";
import { frameCheck, urlProblem } from "./site-meta.ts";

describe("urlProblem", () => {
  it.each([
    "https://0x7f.0.0.1/",
    "https://127.1/",
    "https://[fe80::1]/",
    "https://router/",
    "https://nas.home.arpa./",
    "https://app.localhost/",
    "https://user:pass@app.example.com/",
    "http://app.example.com/",
  ])("refuses %s", (url) => {
    expect(urlProblem(new URL(url), false)).not.toBeNull();
  });

  it("takes a public https name, and http only when the card says so", () => {
    expect(urlProblem(new URL("https://app.example.com./path?q=1"), false)).toBeNull();
    expect(urlProblem(new URL("http://app.example.com/"), true)).toBeNull();
  });
});

describe("frameCheck", () => {
  const check = (headers: Record<string, string>) =>
    frameCheck(new Headers(headers), "kit.example.com").frameable;

  it("needs every frame-ancestors policy to allow the admin host", () => {
    expect(check({ "content-security-policy": "frame-ancestors https:" })).toBe(true);
    expect(check({ "content-security-policy": "frame-ancestors https://*.example.com:443" })).toBe(true);
    expect(check({ "content-security-policy": "frame-ancestors http://kit.example.com" })).toBe(false);
    expect(
      check({ "content-security-policy": "frame-ancestors *, frame-ancestors https://other.example.com" }),
    ).toBe(false);
  });

  it("reads X-Frame-Options only without frame-ancestors", () => {
    expect(check({ "x-frame-options": "deny" })).toBe(false);
    expect(check({ "x-frame-options": "DENY", "content-security-policy": "frame-ancestors *" })).toBe(true);
    expect(check({})).toBe(true);
    // A header sent twice reaches the Worker joined with a comma; any blocking value blocks.
    expect(check({ "x-frame-options": "ALLOWALL, DENY" })).toBe(false);
  });
});
