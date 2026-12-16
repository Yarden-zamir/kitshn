import { expect, it } from "vitest";
import { siteNavigation, validFallback } from "./paths.ts";

it("requires document navigation and keeps reserved and asset paths out of the fallback", () => {
  const visit = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    siteNavigation({
      url: "https://site.test/" + path,
      method,
      headers: new Headers({ accept: "text/html", ...headers }),
    });
  for (const path of [
    "/",
    "%2f",
    "/app.js",
    "_kitshn",
    "%5fkitshn/unknown",
    "_uploads/item",
    "api",
    "api/items",
    "assets/chunk",
    "a.js",
    "a.css",
    "a.png",
    ".hidden",
    "a/%00",
    "bad%",
    "cdn-cgi/access/logout",
  ])
    expect(visit(path), path).toBe(false);
  expect(visit("item/v1.2?next=/app.js")).toBe(true);
  expect(
    visit("user", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "*/*" }, "HEAD"),
  ).toBe(true);
  expect(visit("user", { "sec-fetch-dest": "script" })).toBe(false);
  expect(visit("user", { accept: "*/*, text/html;q=0" })).toBe(false);
  expect(visit("user", {}, "POST")).toBe(false);
  expect(validFallback("app/__spa-fallback.html")).toBe(true);
  for (const bad of [
    "/app.html",
    "../app.html",
    "_uploads/a.html",
    "api/a.html",
    "app/.secret.html",
    "%2e%2e/app.html",
    "app.js",
  ])
    expect(validFallback(bad), bad).toBe(false);
});
