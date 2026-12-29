// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { installTags, manifest } from "../web-manifest.ts";

/** The size in the header of an embedded PNG. */
const sizeOf = (src: string) => {
  const [head, data] = src.split(",");
  expect(head).toBe("data:image/png;base64");
  const bytes = Buffer.from(data!, "base64");
  expect(bytes.subarray(1, 4).toString()).toBe("PNG");
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
};

it("has all that a phone needs to install the map, with each icon inside", () => {
  const { icons, ...app } = manifest();
  expect(app).toMatchObject({ id: "/", start_url: "/", scope: "/", display: "standalone", name: "kitshn" });
  expect(icons.map(({ sizes, purpose }) => [sizes, purpose])).toEqual([
    ["192x192", "any"],
    ["512x512", "any"],
    ["512x512", "maskable"],
  ]);
  for (const { src, sizes } of icons) expect(sizeOf(src)).toBe(sizes);
});

it("asks for the manifest with the login, and gives an iPhone its icon in the page", () => {
  const [link, apple] = installTags().map(({ attrs, injectTo }) => (expect(injectTo).toBe("head"), attrs));
  expect(link).toEqual({ rel: "manifest", href: "/manifest.webmanifest", crossorigin: "use-credentials" });
  expect(apple!.rel).toBe("apple-touch-icon");
  expect(sizeOf(apple!.href)).toBe("180x180");
});

it("keeps the service worker without a cache", () => {
  const worker = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  expect(worker).not.toMatch(/\bcaches\.|addEventListener\("fetch"/);
});
