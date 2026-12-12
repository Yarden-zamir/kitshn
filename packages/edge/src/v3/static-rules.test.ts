import { expect, it } from "vitest";
import { staticRules } from "./static-rules.ts";

it("keeps exact and wildcard redirects, downloads and public cache rules", () => {
  const site = {
    public: true,
    redirectsFile: "/ /cv.pdf 302\n/git/* https://example.com/repo/:splat 301",
    headersFile:
      "/*.gpx\n  Content-Disposition: attachment\n/maps/*\n  Cache-Control: public, max-age=86400\n/*\n  Access-Control-Allow-Origin: *\n  Set-Cookie: bad",
  };
  for (const [path, status, target] of [
    ["/", 302, "/cv.pdf"],
    ["/git/a/b", 301, "https://example.com/repo/a/b"],
  ] as const) {
    const result = staticRules(path, site);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(status);
    expect((result as Response).headers.get("location")).toBe(target);
  }
  const path = "/maps/a.gpx";
  expect(Object.fromEntries(staticRules(path, site) as Headers)).toEqual({
    "access-control-allow-origin": "*",
    "content-disposition": "attachment",
    "cache-control": "public, max-age=86400",
  });
  expect(Object.fromEntries(staticRules(path, { ...site, public: false }) as Headers)).toEqual({
    "content-disposition": "attachment",
  });
  expect(staticRules("//foreign", { public: true, redirectsFile: "/* /:splat 302" })).toBeInstanceOf(Headers);
  for (const target of ["https://:splat.example.org/", "https:///a:splat", "/:splat/:splat"]) {
    expect(staticRules("/a", { public: true, redirectsFile: "/* " + target })).toBeInstanceOf(Headers);
  }
});
