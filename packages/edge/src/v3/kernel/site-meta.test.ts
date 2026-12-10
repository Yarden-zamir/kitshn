import { describe, expect, it } from "vitest";
import { urlProblem } from "@kitshn/core";
import { downloadReason, frameCheck } from "./site-meta.ts";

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

describe("downloadReason", () => {
  const downloads = (headers: Record<string, string>) => downloadReason(new Headers(headers)) !== null;

  it.each([
    "text/html; charset=utf-8",
    "application/xhtml+xml",
    "text/plain",
    "application/json",
    "application/xml",
    "application/rss+xml",
    "application/pdf",
    "image/png",
    "image/svg+xml",
    "audio/mpeg",
    "Video/MP4",
  ])("lets %s preview", (type) => {
    expect(downloads({ "content-type": type })).toBe(false);
  });

  it.each([
    "application/octet-stream",
    "application/vnd.android.package-archive",
    "application/zip",
    "Application/X-Msdownload; name=setup.exe",
  ])("names %s a download", (type) => {
    expect(downloads({ "content-type": type })).toBe(true);
  });

  it("names an attachment a download whatever its type, and passes a response with no type", () => {
    expect(
      downloads({ "content-type": "text/html", "content-disposition": "Attachment; filename=a.html" }),
    ).toBe(true);
    expect(downloads({ "content-type": "application/pdf", "content-disposition": "inline" })).toBe(false);
    expect(downloads({})).toBe(false);
    expect(downloadReason(new Headers({ "content-type": "application/zip; x=1" }))).toBe(
      "It serves application/zip, which downloads instead of previewing.",
    );
  });
});
