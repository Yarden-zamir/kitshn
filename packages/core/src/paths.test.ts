import { expect, it } from "vitest";
import { isHashedAsset, siteNavigation, validFallback } from "./paths.ts";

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
  expect(visit("user", { accept: "text/html;q=0.0, */*;q=0.1" })).toBe(false);
  expect(visit("user", { accept: "image/png, application/json" })).toBe(false);
  expect(visit("user", { accept: "*/*;q=0" })).toBe(false);
  // A preview of a shared link, a monitor and curl take any type, and send no fetch metadata.
  for (const accept of ["*/*", "", "*/*;q=0.8", "text/*", "image/*, */*;q=0.5"]) {
    expect(visit("user", { accept }), accept).toBe(true);
    for (const path of ["api/items", "assets/chunk", "a.png", "_kitshn/unknown"])
      expect(visit(path, { accept }), path).toBe(false);
    expect(visit("user", { accept, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" })).toBe(false);
  }
  expect(siteNavigation({ url: "https://site.test/user", method: "GET", headers: new Headers() })).toBe(true);
  // What browsers send when the service worker of the app passes a page on, measured by `site-worker.ts` in packages/ui.
  const html = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const passedOn = (mode: string, accept: string, path = "user", dest = "empty") =>
    visit(path, { "sec-fetch-mode": mode, "sec-fetch-dest": dest, accept });
  expect(passedOn("navigate", html)).toBe(true);
  expect(passedOn("same-origin", html)).toBe(true);
  expect(passedOn("cors", html)).toBe(false);
  expect(passedOn("same-origin", "*/*")).toBe(false);
  expect(passedOn("same-origin", "text/html;q=0, */*")).toBe(false);
  expect(passedOn("navigate", html, "user", "script")).toBe(false);
  for (const path of ["api/items", "assets/chunk", "a.png", "_kitshn/unknown"])
    expect(passedOn("navigate", html, path), path).toBe(false);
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

it("knows the script and style names of Vite, webpack and esbuild, and no plain name", () => {
  for (const path of [
    "assets/index-DiwrgTda.js", // Vite: also only letters
    "assets/part-C3d_x-9Z.css",
    "_nuxt/BXDEPdMS.js",
    "main.8c3f2a1b.js", // webpack
    "static/js/123.abcdef0123.chunk.js",
    "8c3f2a1b9d.js",
    "chunk-ABCD1234.js", // esbuild
    "app-XKZQWERT.mjs",
  ])
    expect(isHashedAsset(path), path).toBe(true);
  for (const path of [
    "app.js",
    "assets/index.js",
    "bootstrap.js",
    "service-worker.js",
    "plain-component.js",
    "config-production.js",
    "Config-production.js",
    "theme.stylesheet.min.css",
    "jquery-3.7.1.min.js",
    "photo-DiwrgTda.png",
    "index-DiwrgTda.html",
    "data-DiwrgTda.json",
    "index-DiwrgTda.js.map",
    "part-DiwrgTda.js/index.html",
  ])
    expect(isHashedAsset(path), path).toBe(false);
});
