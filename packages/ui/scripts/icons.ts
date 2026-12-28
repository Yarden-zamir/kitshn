// Draws the icons of the installed app from `public/favicon.svg`: node scripts/icons.ts
// `icon-*` is the favicon itself. A phone cuts `maskable` and `apple` to its own shape, so they fill the square.
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const svg = readFileSync(new URL("../public/favicon.svg", import.meta.url), "utf8");
const pot = /<g .*<\/g>/s.exec(svg)?.[0];
if (!pot) throw new Error("public/favicon.svg has no <g> with the pot.");
// The pot of the favicon has its middle at 59, 58.2 and stays inside the circle that every mask keeps.
const full = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" fill="#ffd23f"/><g transform="translate(5 5.8)">${pot}</g></svg>`;

const browser = await chromium.launch();
for (const [name, size, image] of [
  ["icon-192", 192, svg],
  ["icon-512", 512, svg],
  ["maskable-512", 512, full],
  ["apple-180", 180, full],
] as const) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  const src = `data:image/svg+xml;base64,${Buffer.from(image).toString("base64")}`;
  await page.setContent(`<body style="margin:0"><img src="${src}" width="${size}" height="${size}">`);
  const path = fileURLToPath(new URL(`../icons/${name}.png`, import.meta.url));
  await page.screenshot({ path, omitBackground: true });
}
await browser.close();
