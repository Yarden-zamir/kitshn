// Checks that no page, panel, dialog or Access Matrix of the v3 UI scrolls or spills sideways, on phones and in the
// default 26rem panel of a desktop:
//
//   pnpm --filter @kitshn/ui overflow [--port <n>] [--only <check>,…] [--out <dir>] [--themes light,dark] [--shard <i>/<n>]
//
// It runs the `?demo=1` UI from one static build with longer Member, repo and host names than the demo has,
// opens every view and fails with the elements that stick out. It also proves that every kind of request shows its
// buttons and every consequence that cannot be undone on the first screen (`firstScreen`). With --out it also saves a
// PNG of every view.
// Needs Playwright's Chromium (`pnpm --filter @kitshn/ui exec playwright install chromium`).
import { stopScreen } from "../../edge/src/v3/shared/stop-screen.ts";
import { WHOLE } from "../src/ask/consequences.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Page, chromium } from "playwright";
import type { CopyState } from "../src/panels/demo-copies.ts";
import type { ReturnState } from "../src/rooms/demo-returned.ts";
import type { VisitorState } from "../src/rooms/demo-visitors.ts";
import { build, preview } from "vite";
import { OFFLINE, offline } from "./offline.ts";

type Theme = "light" | "dark";
interface Viewport {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly mobile: boolean;
}
interface Check {
  readonly name: string;
  /** The path below the static server, with its query. */
  readonly path: string;
  /** The view of the Rooms. Default: the Map, also on a phone, where the List comes first. */
  readonly rooms?: "map" | "list";
  /** Opens the view; the map paths wait for the map first. */
  readonly open: (page: Page) => Promise<unknown>;
}

const VIEWPORTS: readonly Viewport[] = [
  { name: "phone-360", width: 360, height: 800, mobile: true },
  { name: "phone-390", width: 390, height: 844, mobile: true },
  // A desktop panel is 26rem (416px) wide until you drag it.
  { name: "desktop", width: 1440, height: 900, mobile: false },
];

/**
 * Long names in place of the short ones of the demo modules, as a live map has them (a repo Member, a devices set, a
 * hostname, many ops). Only display names change, so every id and test of the demo stays as it is.
 */
const LONG_NAMES: readonly (readonly [string, string])[] = [
  ['"ops bot"', `"kitshn test agent's devices"`],
  ['person("dana", "dana")', 'person("dana", "dana.with-a-long-surname@example-organisation.com")'],
  ['"example/riffle"', '"example-org/release-pipeline-deployer"'],
  ['"example/trek-site"', '"example-org/trek-site-preview-builder"'],
  ['leaf("claude-laptop", "claude-laptop"', 'leaf("claude-laptop", "claude-laptop-of-the-build-machine"'],
  // Without a space or a hyphen, a line can break only inside a word.
  ['"night agent"', '"nightly_backup_verification_and_cleanup_of_previews"'],
  ['"riffle.example.com"', '"riffle-feed-preview.home-lab.example-organisation.com"'],
  [
    'ops: ["deploy.start", "compose.logs"]',
    'ops: ["deploy.start", "compose.logs", "compose.restart", "compose.remove"]',
  ],
];

const CARDS = [
  "riffle",
  "studio",
  "pi",
  "secrets",
  "trek-site",
  "docs",
  "config",
  "minecraft",
  "notes.html",
  "localhost:5173",
  "trip.mp4",
  "example.com",
];
/** Every state of the copies that the demo has. */
const COPIES: Readonly<Record<CopyState, true>> = {
  normal: true,
  fresh: true,
  "key-unseen": true,
  failed: true,
  "update-failed": true,
  "no-storage": true,
  "no-key": true,
  "unknown-entry": true,
  "passkey-declined": true,
  "passkey-timeout": true,
  "download-stops": true,
  many: true,
  slow: true,
  "not-now": true,
  machine: true,
  "machine-offline": true,
  "machine-behind": true,
  "machine-other": true,
  "no-machines": true,
};
/** Every state of kitshn after it came back from a copy that the demo has. */
const RETURNS: Readonly<Record<ReturnState, true>> = {
  nothing: true,
  everything: true,
  unchecked: true,
  many: true,
  left: true,
};
/** Every state of the visitors of a Site for anyone who signs in that the demo has. */
const VISITORS: Readonly<Record<VisitorState, true>> = { some: true, none: true, many: true, lost: true };
const PANELS = ["History", "Backups", "Machines", "Plugins", "Library", "Ports & repos", "Settings"];
// `Dana` is the account of the demo; the Accounts section comes before the token `Dana's Pixel`.
const MEMBERS = ["you", "sam", "Dana", "family", "agents", "Everyone", "claude-laptop", "kitshn test agent"];
const ASKS = [
  "ask-deploy",
  "ask-prune",
  "ask-page",
  "ask-secret",
  "ask-move-docs",
  "ask-first-deploy",
  "ask-first-deploy-sites",
  "ask-move-to-site",
  "ask-builds",
  "ask-wire",
  "ask-strangers",
  "ask-share",
  "ask-app",
  "ask-room",
  "ask-device",
  "ask-client",
  "ask-job",
  "ask-member",
  "ask-identity",
  "ask-delete-secret",
  "ask-move-many",
  "ask-go-back",
  "ask-connect-again",
  "ask-ten-actions",
  "ask-long-command",
  "ask-release-open",
  "ask-undo-move",
  "ask-owner-move",
];
/** Calls with no sentence of their own. Each shows all that decides on the first screen, with nothing to scroll. */
const CALLS = [
  "ask-actions",
  "ask-service",
  "ask-link-repo",
  "ask-all-keys",
  "ask-open-door",
  "ask-remove-app",
  "ask-proxy-token",
  "ask-site-rollback",
  "ask-dispatch",
  "ask-files",
  "ask-release-files",
  "ask-release-shares",
  "ask-release-one",
  "ask-worker-changes",
  "ask-worker-same",
];
/** Answered requests: the first screen shows what happens with the run that waits. */
const ANSWERED = [
  "ask-run-starts",
  "ask-run-waits",
  "ask-run-failed",
  "ask-run-by-hand",
  "ask-app-exists",
  "ask-changed",
  "ask-changed-new",
  "ask-changed-run",
  "ask-changed-approved",
];
/** The consent page of an app. The end of each id picks what demo-apps.ts shows. */
const CONNECTS = Object.entries({
  few: "a",
  before: "b",
  twice: "9",
  computer: "c",
  denied: "d",
  many: "f",
  none: "0",
  details: "1",
}).map(([name, end]) => [name, `00000000-0000-4000-8000-00000000000${end}`] as const);
const REQUESTS = ["request-share", "request-verify", "request-script", "request-script-long"];

/** Opens the card panel of `title`, as capture.ts does. */
async function openCard(page: Page, title: string) {
  await page
    .getByRole("button", { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })
    .first()
    .press("Enter");
  const panel = page.getByRole("dialog", { name: title, exact: true });
  await panel.waitFor();
  return panel;
}

async function goBack(page: Page, stop: "choose" | "closed" | "open" | "undo" | "undone") {
  const time = (await openCard(page, "trek-site")).getByRole("region", { name: "Earlier data" });
  await time.getByRole("button", { name: "Go back to…" }).click();
  if (stop === "choose") return;
  await page.getByRole("button", { name: "Go back with passkey" }).click();
  await time.getByText("Closed for now").waitFor();
  if (stop === "closed") return;
  await time.getByText("Went back", { exact: true }).waitFor();
  await time.evaluate((region) => region.scrollIntoView({ block: "start" }));
  // The demo makes a new request meanwhile, and its toast would cover the text.
  const dismiss = page.locator(".toast").getByRole("button", { name: "Dismiss" });
  if (await dismiss.isVisible()) await dismiss.click();
  if (stop === "open") return;
  await time.getByRole("button", { name: "Undo" }).click();
  if (stop === "undo") return;
  await page.getByRole("button", { name: "Undo with passkey" }).click();
  await time.getByText("Undone", { exact: true }).waitFor();
}

async function openPanel(page: Page, name: string) {
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("menuitem", { name }).click();
  const panel = page.getByRole("dialog", { name: new RegExp(`^${name}`) });
  await panel.waitFor();
  return panel;
}

async function openWho(page: Page) {
  await page.locator(".topbar").getByRole("button", { name: "Who", exact: true }).click();
  const panel = page.getByRole("dialog", { name: /^Who/ });
  await panel.getByRole("listbox", { name: "Members" }).waitFor();
  return panel;
}

type Box = NonNullable<Awaited<ReturnType<ReturnType<Page["locator"]>["boundingBox"]>>>;
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
/** Fails when two shown map controls cover each other. A control that does not show is fine. */
async function apart(page: Page, a: string, b: string) {
  // `boundingBox` waits for a missing element, so a control that is not on the page counts as apart.
  const box = async (selector: string) =>
    (await page.locator(selector).isVisible()) ? page.locator(selector).boundingBox() : null;
  const [boxA, boxB] = await Promise.all([box(a), box(b)]);
  if (boxA && boxB && overlaps(boxA, boxB)) throw new Error(`${a} overlaps ${b}`);
}

/** Fails when a shown element passes any edge of the window. */
async function inWindow(page: Page, selector: string) {
  const box = await page.locator(selector).boundingBox();
  const size = page.viewportSize();
  if (!box || !size) throw new Error(`no ${selector}`);
  if (
    box.x < 0 ||
    box.y < 0 ||
    box.x + box.width > size.width + 0.5 ||
    box.y + box.height > size.height + 0.5
  )
    throw new Error(`${selector} passes the window: ${JSON.stringify(box)}`);
}

/**
 * Fails unless the open request shows its buttons and every line that must be read with no scrolling, at 390×844 on a
 * phone and 1280×800 on a desktop. Lines that cannot fit must say so and hold Approve until all of them were on screen.
 * It measures the same pieces as the page (`useReading`), so both agree on what shows.
 */
async function firstScreen(page: Page) {
  if (page.viewportSize()!.width > 1000) await page.setViewportSize({ width: 1280, height: 800 });
  const buttons = page.locator(".decision-actions button");
  await buttons.first().waitFor();
  // Buttons that follow another screen rest before they work.
  await page.waitForFunction(
    () => !document.querySelector(".decision-actions button")!.matches(":disabled, :disabled *"),
  );
  const look = () =>
    page.evaluate((whole) => {
      const all = (selector: string) =>
        [...document.querySelectorAll<HTMLButtonElement>(selector)].filter((el) => el.checkVisibility());
      const shows = (el: Element) => {
        const box = el.getBoundingClientRect();
        const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return box.height > 0 && box.top >= 0 && box.bottom <= innerHeight && at !== null && el.contains(at);
      };
      const body = document.querySelector(".decision-body")!.getBoundingClientRect();
      const text = (el: Element) => (el.textContent ?? "").trim().slice(0, 60);
      const approve = [
        ...document.querySelectorAll<HTMLButtonElement>(".decision-actions .btn.primary"),
      ].find((el) => /^(Approve|Verify|Sign)/.test(text(el)));
      return {
        hiddenButtons: all(".decision-actions button")
          .filter((el) => !shows(el))
          .map(text),
        hiddenLines: all("[data-must]")
          .filter((el) => {
            const { top, bottom, height } = el.getBoundingClientRect();
            const seen = Math.min(bottom, body.bottom, innerHeight) - Math.max(top, body.top, 0);
            return seen / height < whole;
          })
          .map(text),
        approve: approve ? (approve.disabled ? "off" : "on") : "none",
        cutReason: all(".decision-why, .decision-why > bdi").some(
          (el) => el.clientHeight + 1 < parseFloat(getComputedStyle(el).lineHeight),
        ),
        says: all(".decision-unread").some(shows),
      };
    }, WHOLE);
  // Approve is off until the first measurement. Then it works or the screen says what to read. A decided one has none.
  let now = await look();
  for (let wait = 0; wait < 30 && now.approve === "off" && !now.says; wait += 1) {
    await page.waitForTimeout(50);
    now = await look();
  }
  if (now.hiddenButtons.length > 0)
    throw new Error(`buttons off the first screen: ${now.hiddenButtons.join(", ")}`);
  if (now.cutReason) throw new Error("the reason of the caller is cut away");
  if (now.hiddenLines.length === 0) return;
  if (now.approve === "on" || !now.says)
    throw new Error(`not on the first screen, and Approve does not wait: ${now.hiddenLines.join("; ")}`);
  if (now.approve === "none") return;
  // The review of a deploy can load after the first paint and starts at its top, so press for as long as it asks.
  const more = page.getByRole("button", { name: "Read on" });
  for (let step = 0; (await look()).approve === "off"; step += 1) {
    if (step > 60) throw new Error("Approve stays off after all lines were read");
    // It goes away once all is read, which can be right before the click. The loop looks again.
    if (await more.isVisible()) await more.click({ timeout: 1000 }).catch(() => {});
    await page.waitForTimeout(100);
  }
  if ((await look()).hiddenButtons.length > 0) throw new Error("the buttons moved while reading");
  await page.locator(".decision-body").evaluate((body) => body.scrollTo(0, 0));
}

/** Opens the lens popover from the Eye button of the topbar on a base lens. */
async function openLens(page: Page, lens: "Links" | "Access" | "Placement") {
  await page
    .locator(".topbar")
    .getByRole("button", { name: /^Lens: / })
    .click();
  const menu = page.getByRole("dialog", { name: "Lenses" });
  await menu.getByRole("button", { name: new RegExp(`^${lens} lens`) }).click();
  return menu;
}

/** The open lens popover sits inside the window, below the topbar, clear of the pager and the highlight pill. The topbar stays in one line. */
async function lensMenuClear(page: Page) {
  await inWindow(page, ".lens-pop");
  await apart(page, ".lens-pop", ".topbar");
  await apart(page, ".lens-pop", ".pager");
  await apart(page, ".lens-pop", ".who-dock");
  const menu = await page.locator(".top-menu").boundingBox();
  const logo = await page.locator(".brand").boundingBox();
  if (!menu || !logo || Math.abs(menu.y - logo.y) > 3)
    throw new Error("The menu wrapped below the logo with a lens active.");
}

/** Highlights dana from the Who panel and leaves the pill alone on the map. */
async function focusDana(page: Page) {
  const panel = await openWho(page);
  await panel.getByRole("listbox", { name: "Members" }).getByRole("option", { name: /^dana/ }).click();
  await panel.getByRole("button", { name: "Focus on map" }).click();
  // A phone closes the panel by itself; a desktop keeps it in Lens mode over the tools.
  if (await panel.isVisible()) await panel.getByRole("button", { name: "Close" }).click();
}

/**
 * Runs in the page. The parts of every one-row tile (`1×1`, `2×1`, `3×1`) that cover each other or pass the tile's
 * border: its icon, its text, its tags and the marks of a lens. A part counts only where it shows, inside every box
 * above it that clips.
 */
function tileOverlaps(): string[] {
  const PARTS =
    ".tile-icon, .folder-mini, .folder-count, .tile-name, .tile-sub, .tile-drift, .tile-job, .health-badge, .tier-mark, .wire-pill, .lens-public, .lens-pips, .lens-host, .pending-sticker, .dot";
  const shown = (el: Element, tile: Element) => {
    let { left, top, right, bottom } = el.getBoundingClientRect();
    for (let up = el.parentElement; up !== null && up !== tile.parentElement; up = up.parentElement) {
      if (getComputedStyle(up).overflow === "visible") continue;
      const clip = up.getBoundingClientRect();
      left = Math.max(left, clip.left);
      top = Math.max(top, clip.top);
      right = Math.min(right, clip.right);
      bottom = Math.min(bottom, clip.bottom);
    }
    return right - left > 0.5 && bottom - top > 0.5 ? { left, top, right, bottom } : null;
  };
  const name = (el: Element) =>
    `.${[...el.classList].join(".")} "${(el.textContent ?? "").trim().slice(0, 16)}"`;
  const found: string[] = [];
  for (const tile of document.querySelectorAll(".world .tile.s1x1, .world .tile.s2x1, .world .tile.s3x1")) {
    const edge = tile.getBoundingClientRect();
    const scale = edge.height / (tile as HTMLElement).offsetHeight;
    const top = edge.top + tile.clientTop * scale;
    const inner = { top, bottom: top + tile.clientHeight * scale };
    for (const el of tile.querySelectorAll(PARTS)) {
      const r = el.getBoundingClientRect();
      if (el instanceof HTMLElement && el.matches(".tile-name")) {
        const line = parseFloat(getComputedStyle(el).lineHeight);
        const part = el.clientHeight % line;
        if (part > 2 && line - part > 2) found.push(`${name(el)} cuts a line of text in half`);
        const words = [...el.querySelectorAll<HTMLElement>(".word")].filter(
          (word) => getComputedStyle(word).display !== "inline",
        );
        if (words.some((word) => (word.textContent ?? "").length > 4 && word.offsetWidth < line * 1.5))
          found.push(`${name(el)} has no room for 4 letters`);
      }
      // A tag that dropped out of its row is clipped as a whole.
      const seen = shown(el, tile);
      if (
        seen !== null &&
        !el.matches(".tile-name, .tile-sub, .tile-job, .tile-drift") &&
        seen.right - seen.left < r.width - 1
      )
        found.push(`${tile.getAttribute("data-card")}: ${name(el)} is cut`);
      if (seen !== null && (r.top < inner.top - 0.5 || r.bottom > inner.bottom + 0.5))
        found.push(`${tile.getAttribute("data-card")}: ${name(el)} passes the tile border`);
    }
    const parts = [...tile.querySelectorAll(PARTS)].flatMap((el) => {
      const box = shown(el, tile);
      return box === null ? [] : [{ el, box }];
    });
    for (const [i, a] of parts.entries())
      for (const b of parts.slice(i + 1)) {
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        // The dot of a card in a Folder tile sits on the corner of its icon.
        if (
          a.el.closest(".folder-slot") !== null &&
          a.el.parentElement === b.el.parentElement &&
          b.el.matches(".dot")
        )
          continue;
        const w = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
        const h = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
        if (w > 0.5 && h > 0.5)
          found.push(
            `${tile.getAttribute("data-card")} (${[...tile.classList].find((c) => /^s\dx\d$/.test(c))}): ${name(a.el)} covers ${name(b.el)} by ${Math.round(w)}×${Math.round(h)}px`,
          );
      }
  }
  return found;
}

/** Fails when a part of a one-row tile covers another (`tileOverlaps`). */
async function tilesApart(page: Page) {
  const found = await page.evaluate(tileOverlaps);
  if (found.length > 0) throw new Error(`tile parts overlap: ${found.join("; ")}`);
}

/**
 * Runs in the page. The text of the map that shows smaller than 11px on the screen. The world is scaled, so the size of
 * a font is not the size that a person sees. A name that shows as a line is no text.
 */
function smallText(): string[] {
  const world = document.querySelector<HTMLElement>(".world")!;
  const scale = new DOMMatrix(getComputedStyle(world).transform).a;
  const asLine = (el: Element) =>
    getComputedStyle(el).getPropertyValue("-webkit-text-fill-color") === "rgba(0, 0, 0, 0)";
  const found = new Set<string>();
  const walker = document.createTreeWalker(world, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const el = node.parentElement!;
    if (node.textContent?.trim() === "" || el.closest(".sr-only") || !el.checkVisibility() || asLine(el))
      continue;
    const size = Number.parseFloat(getComputedStyle(el).fontSize) * scale;
    if (size > 0 && size < 10.9) found.add(`.${[...el.classList].join(".")} shows at ${size.toFixed(1)}px`);
  }
  return [...found];
}

/**
 * Runs in the page. The buttons and the words inside `selector` that a box above them clips at a side. `measure` does not
 * see them: a box that clips and itself fits counts as holding what is in it.
 */
function cutAway(selector: string): string[] {
  const root = document.querySelector(selector)!;
  const found = new Set<string>();
  const check = (el: Element, { left, right }: DOMRect, text: string) => {
    for (let up: Element | null = el; up !== null; up = up === root ? null : up.parentElement) {
      if (getComputedStyle(up).overflowX === "visible") continue;
      const box = up.getBoundingClientRect();
      if (right > box.right + 1 || left < box.left - 1) found.add(text.trim().slice(0, 60));
    }
  };
  for (const button of root.querySelectorAll("button"))
    check(button.parentElement!, button.getBoundingClientRect(), `button ${button.textContent}`);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.textContent?.trim() === "" || node.parentElement!.closest(".sr-only")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    check(node.parentElement!, range.getBoundingClientRect(), node.textContent!);
  }
  return [...found];
}

/** Runs in the page. The cards and Rooms of a touch screen that show no `⋯`, the only way of a finger to their menu. */
function noTouchMenu(): string[] {
  if (!matchMedia("(hover: none)").matches) return [];
  const shows = (menu: Element | null) => menu?.checkVisibility({ opacityProperty: true }) === true;
  const cards = [...document.querySelectorAll(".world .tile[data-card]")]
    .filter((tile) => !shows(tile.nextElementSibling))
    .map((tile) => tile.getAttribute("data-card"));
  const rooms = [...document.querySelectorAll(".world .room")]
    .filter((room) => !shows(room.querySelector('.room-actions [aria-haspopup="menu"]')))
    .map((room) => `the Room ${room.querySelector(".room-tab")?.textContent}`);
  return [...cards, ...rooms].map((name) => `${name} shows no ⋯`);
}

/** Runs in the page. The names in Folder tiles that the title bar covers or that lose a part of their line. */
function folderLabels(): string[] {
  const found: string[] = [];
  for (const label of document.querySelectorAll<HTMLElement>(".world .folder-slot-name")) {
    // Far out a label is a line with no text.
    if (getComputedStyle(label).getPropertyValue("-webkit-text-fill-color") === "rgba(0, 0, 0, 0)") continue;
    const bar = label.closest(".tile")!.querySelector(".tile-titlebar")!;
    if (
      label.clientHeight < Math.floor(Number.parseFloat(getComputedStyle(label).lineHeight)) ||
      label.getBoundingClientRect().bottom > bar.getBoundingClientRect().top + 0.5
    )
      found.push(`the Folder tile clips ${label.textContent}`);
  }
  return found;
}

/**
 * Runs in the page. The parts of the tiles that move when the names turn into lines, compared with the names as they stand
 * at the threshold. Further out only the dot grows. Folder tiles are left out: a name in
 * them that does not fit is cut at a letter as text, and at the edge as a line.
 */
function movedByLines(): string[] {
  const map = document.querySelector<HTMLElement>(".map")!;
  const parts = [
    ...document.querySelectorAll<HTMLElement>(
      ".world .tile:not(.folder) :is(.tile-icon, .art-icon, .word, .dot)",
    ),
  ];
  const places = () => parts.map((el) => el.getBoundingClientRect());
  const lines = places();
  const { style } = document.querySelector<HTMLElement>(".world")!;
  const small = style.getPropertyValue("--text-min");
  const further = small !== style.getPropertyValue("--tile-text");
  map.removeAttribute("data-overview");
  style.setProperty("--text-min", style.getPropertyValue("--tile-text"));
  const text = places();
  style.setProperty("--text-min", small);
  map.setAttribute("data-overview", "");
  return parts.flatMap((el, i) =>
    !(further && el.matches(".dot")) &&
    (["left", "top", "width", "height"] as const).some(
      (side) => Math.abs(lines[i]![side] - text[i]![side]) > 0.1,
    )
      ? [`${el.className} "${el.textContent}" moves when names turn into lines`]
      : [],
  );
}

/** Sets "Overview mode below", as a reload of the page reads it. */
async function overviewBelow(page: Page, zoom: number) {
  await page.evaluate(
    (below) =>
      localStorage.setItem(
        "kitshn.ui.prefs",
        JSON.stringify({ roomsViews: { "screen-demo": "map" }, knowsViews: true, overviewBelow: below }),
      ),
    zoom,
  );
  await page.reload();
}

/**
 * Names show as lines below 65%, on a phone also only further out than its view of the Room that the pager names, and the
 * tiles keep their layout at the threshold.
 */
async function linesBelowThreshold(page: Page) {
  const phone = page.viewportSize()!.width < 700;
  const map = page.locator(".map");
  let entered = false;
  const linesNow = async () => (await map.getAttribute("data-overview")) !== null;
  let oneRoom = 100;
  if (phone) {
    await page.locator(".world .tile").first().waitFor();
    oneRoom = Number.parseInt((await page.locator(".zoom").textContent()) ?? "", 10);
    if (await linesNow()) throw new Error("A phone shows the names of its first Room as lines.");
  }
  await readableAtEveryZoom(page, async (zoom) => {
    const lines = await linesNow();
    if (lines !== zoom < Math.min(65, oneRoom * 0.9)) return [`names ${lines ? "are" : "are not"} lines`];
    if (!lines || entered) return [];
    entered = true;
    return page.evaluate(movedByLines);
  });
  if (!entered) throw new Error("The map never showed the names as lines.");
}

/**
 * Zooms the map out step by step. Fails when a text is too small to read, when a part of a tile covers another, or when
 * a finger cannot open a menu.
 */
async function readableAtEveryZoom(page: Page, also?: (zoom: number) => Promise<string[]>) {
  const out = page.getByRole("button", { name: "Zoom out" });
  await page.locator(".world .tile").first().waitFor();
  const zoom = async () => Number.parseInt((await page.locator(".zoom").textContent()) ?? "", 10);
  while ((await zoom()) < 100) await page.getByRole("button", { name: "Zoom in" }).click();
  const settled = async () => {
    await page.locator(".world:not(.glide)").waitFor({ state: "attached" });
    // A slow browser starts the movement a few frames late, so it lasts longer than its class.
    await page.waitForFunction(() => document.querySelector(".world")!.getAnimations().length === 0);
    await page.waitForTimeout(250);
  };
  await settled();
  for (let last = Infinity, now = await zoom(); now < last; last = now, now = await zoom()) {
    const found = [
      ...(await page.evaluate(smallText)),
      ...(await page.evaluate(folderLabels)),
      ...(await page.evaluate(tileOverlaps)),
      ...(await page.evaluate(noTouchMenu)),
      ...((await also?.(now)) ?? []),
    ];
    if (found.length > 0) throw new Error(`at ${now}%: ${found.slice(0, 12).join("; ")}`);
    await out.click();
    await settled();
  }
}

/**
 * Runs in the page. What is wrong with the List as it shows now: a control too small for a finger, a text too small to
 * read, a part that leaves its card, or a page that moved away under its topbar.
 */
function listFaults(): string[] {
  const found: string[] = [];
  const touch = matchMedia("(pointer: coarse)").matches;
  const name = (el: Element) => el.getAttribute("aria-label") ?? (el.textContent ?? "").trim().slice(0, 24);
  const view = document.querySelector(".list-view")!;
  for (const button of view.querySelectorAll<HTMLElement>("button")) {
    const { width, height } = button.getBoundingClientRect();
    if (touch && width > 0 && (width < 40 || height < 40))
      found.push(`"${name(button)}" is ${Math.round(width)}×${Math.round(height)}, too small for a finger`);
  }
  for (const el of view.querySelectorAll<HTMLElement>(
    ".list-name, .list-line, .list-count, .pending-sticker",
  ))
    if (Number.parseFloat(getComputedStyle(el).fontSize) < 11)
      found.push(`"${name(el)}" is too small to read`);
  for (const card of view.querySelectorAll<HTMLElement>(".list-card, .list-head")) {
    const edge = card.getBoundingClientRect();
    for (const part of card.querySelectorAll<HTMLElement>(
      ".list-name, .list-line, .list-waits, .list-run, .list-sums",
    )) {
      const at = part.getBoundingClientRect();
      if (
        at.width > 0 &&
        (at.right > edge.right + 1 || at.left < edge.left - 1 || at.bottom > edge.bottom + 1)
      )
        found.push(`"${name(part)}" leaves "${name(card.querySelector("button") ?? card)}"`);
    }
  }
  if (document.querySelector(".topbar")!.getBoundingClientRect().top < 0)
    found.push("the topbar left the screen");
  return found.slice(0, 8);
}

/** The List in one state. `act` brings it there. */
const list = (name: string, act: (page: Page) => Promise<unknown>, demo = "1"): Check => ({
  name: `list-${name}`,
  path: `?demo=${demo}`,
  rooms: "list",
  async open(page) {
    await act(page);
    await page.waitForTimeout(300);
    const found = await page.evaluate(listFaults);
    if (found.length > 0) throw new Error(found.join("; "));
  },
});

const map = (name: string, open: Check["open"]): Check => ({ name, path: "?demo=1", open });

const CHECKS: readonly Check[] = [
  {
    name: "stop",
    path: "stop",
    async open(page) {
      const origin = "https://kit.example.com";
      let posted: string | undefined;
      const id = crypto.randomUUID();
      await page.route(origin + "/stop**", async (route) => {
        const request = route.request();
        const stopped = request.method() === "POST";
        if (stopped) posted = request.headers()["origin"];
        const response = stopScreen({ stopped, id });
        await route.fulfill({ headers: Object.fromEntries(response.headers), body: await response.text() });
      });
      await page.goto(origin + "/stop");
      await page.getByRole("button", { name: "Stop all public pages" }).click();
      await page.waitForURL(origin + "/stop?stop=" + id);
      if (posted !== origin) throw new Error("Stop form sent Origin " + posted);
    },
  },
  list("1", async () => {}),
  list("large", async () => {}, "large"),
  list("folded", (page) => page.getByRole("button", { name: "Fold all" }).click(), "large"),
  list("folder", (page) => page.locator('[data-stop="folder"]').first().click()),
  list("select", async (page) => {
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.locator("[data-card]").first().click();
  }),
  // The card of a link stands in view, and so does a card whose panel opens.
  {
    ...list("link", async (page) => page.locator('[data-card="gitea"]').click({ trial: true }), "large"),
    path: "?demo=large#card/gitea",
  },
  map("map", tilesApart),
  ...["1", "large"].flatMap((demo): Check[] => [
    { name: `map-overview-${demo}`, path: `?demo=${demo}`, open: linesBelowThreshold },
    {
      name: `map-zoom-${demo}`,
      path: `?demo=${demo}`,
      async open(page) {
        await overviewBelow(page, 0);
        await readableAtEveryZoom(page);
      },
    },
  ]),
  map("folder-preview", async (page) => {
    await page.evaluate(() => {
      localStorage.setItem(
        "kitshn-layout-demo",
        JSON.stringify({ version: 1, slots: { "room:previews": { col: 0, row: 0, w: 3, h: 1 } } }),
      );
    });
    try {
      await page.reload();
      await page.locator(".folder-slot-name").first().waitFor({ state: "attached" });
    } finally {
      await page.evaluate(() => localStorage.removeItem("kitshn-layout-demo"));
    }
    await readableAtEveryZoom(page);
  }),
  map("palette", async (page) => {
    await page.getByRole("button", { name: "Search cards" }).click();
    await page.getByRole("button", { name: "Commands" }).click();
    await page.getByRole("dialog", { name: "Command palette" }).waitFor();
  }),
  // Every request of the Inbox, one after the other.
  map("inbox", async (page) => {
    await page.getByRole("button", { name: /^Inbox/ }).click();
    await page.locator(".request-pick", { hasNotText: "@example.com" }).first().click();
    const next = page.getByRole("button", { name: "Next request" });
    for (;;) {
      const title = await page.locator(".decision-title").textContent();
      await firstScreen(page).catch((error: Error) => {
        throw new Error(`${title}: ${error.message}`);
      });
      if (await next.isDisabled()) break;
      const place = await page.locator(".ask-count").textContent();
      await next.click();
      await page.waitForFunction((was) => document.querySelector(".ask-count")?.textContent !== was, place);
    }
  }),
  map("inbox-list", async (page) => {
    await page.getByRole("button", { name: /^Inbox/ }).click();
    await page.locator(".request-pick", { hasText: "dana@example.com" }).waitFor();
  }),
  // A request of several people, from the same list.
  map("inbox-account", async (page) => {
    await page.getByRole("button", { name: /^Inbox/ }).click();
    await page.locator(".request-pick", { hasText: "dana@example.com" }).click();
    await firstScreen(page);
  }),
  map("pending-move", async (page) => {
    await page.getByRole("button", { name: /^docs waits to move into Home lab/ }).press("Enter");
    await page.getByRole("dialog", { name: "Pending move" }).waitFor();
    await firstScreen(page);
  }),
  map("activity", async (page) => {
    await page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Activity" }).click();
    await page.getByRole("button", { name: /manage\.py backfill/ }).click();
    await page.getByLabel("Entry detail").waitFor();
  }),
  map("health", async (page) => {
    await page.getByRole("button", { name: /^Health/ }).click();
    await page.getByRole("region", { name: /^Can wait/ }).waitFor();
  }),
  map("take-over", async (page) => {
    await page.getByRole("button", { name: /^Health/ }).click();
    await page.getByRole("button", { name: "Take over…" }).click();
    await page.getByRole("dialog", { name: /^Take over/ }).waitFor();
  }),
  ...["riffle", "trek-site"].map((card) =>
    map("live-" + card, async (page) => {
      await page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Activity" }).click();
      await page.getByRole("button", { name: "Deploys", exact: true }).click();
      const live = page.getByRole("region", { name: "Live now" });
      await live.getByRole("button", { name: new RegExp("^" + card) }).click();
      await live.getByRole("button", { name: "Open card" }).waitFor();
    }),
  ),
  // An app goes back in time: choose, closed for a moment, open with the old data, Undo.
  ...(["choose", "closed", "open", "undo", "undone"] as const).map((stop) =>
    map(`go-back-${stop}`, (page) => goBack(page, stop)),
  ),
  map("pause", async (page) => {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Pause or lock down…" }).click();
    await page.getByRole("dialog", { name: "Pause kitshn" }).waitFor();
  }),
  map("create-menu", (page) =>
    page
      .getByRole("button", { name: "New" })
      .click()
      .then(() => page.getByRole("menu", { name: "New" }).waitFor()),
  ),
  ...(
    [
      ["new-page", "Put a page online"],
      ["new-app", "Run an app"],
      ["new-room", "New Room"],
      ["new-card", "Something else", "New Card"],
    ] as const
  ).map(([id, item, heading = item]) =>
    map(id, async (page) => {
      await page.getByRole("button", { name: "New" }).click();
      await page.getByRole("menuitem", { name: item }).click();
      await page.getByRole("dialog", { name: heading }).waitFor();
    }),
  ),
  // The demo join goes on by itself: the place card lands after 6 s, the daemon reports after 14 s (demo.ts).
  ...(["form", "command", "online"] as const).map((step) =>
    map(step === "form" ? "add-machine" : `add-machine-${step}`, async (page) => {
      await page.getByRole("button", { name: "New" }).click();
      await page.getByRole("menuitem", { name: "Add a machine" }).click();
      const join = page.getByRole("dialog", { name: "Add a machine" });
      await join.getByRole("group", { name: "Room" }).waitFor();
      if (step === "form") return;
      await join.getByRole("button", { name: "Make join command" }).click();
      await join.getByLabel("Join command", { exact: true }).waitFor();
      if (step === "online")
        await join.getByLabel("SSH install command", { exact: true }).waitFor({ timeout: 30_000 });
    }),
  ),
  ...(["form", "lost", "command", "online", "card", "health"] as const).map((step) =>
    map(`connect-again-${step}`, async (page) => {
      const panel = await openCard(page, "studio");
      await panel.getByRole("button", { name: "Connect again…" }).click();
      const join = page.getByRole("dialog", { name: "Connect studio again" });
      if (step === "lost") await join.getByRole("switch").check();
      if (step === "form" || step === "lost") return;
      await join.getByRole("button", { name: "Make join command" }).click();
      await join.getByLabel("Join command", { exact: true }).waitFor();
      if (step === "command") return;
      await join.getByText("Not on this computer yet").waitFor({ timeout: 30_000 });
      if (step === "online") return;
      await join.getByRole("button", { name: "Open machine" }).click();
      if (step === "card") return void (await openCard(page, "riffle"));
      await page.getByRole("button", { name: /^Health/ }).click();
      await page
        .getByText(/This machine was set up again/)
        .first()
        .waitFor();
    }),
  ),
  map("room-matrix", async (page) => {
    await page
      .locator(".map button")
      .filter({ has: page.locator(".clip", { hasText: /^Home lab$/ }) })
      .first()
      .click();
    await page.getByRole("dialog", { name: "Access for Home lab" }).waitFor();
  }),
  ...CARDS.map((title) => map(`card-${title}`, (page) => openCard(page, title))),
  // riffle holds no direct Wire: sam holds one on minecraft.
  map("card-minecraft-wire", async (page) => {
    const panel = await openCard(page, "minecraft");
    await panel.locator(".wire-chip").first().click();
    await panel.locator(".wire-editor").scrollIntoViewIfNeeded();
  }),
  map("capability-picker", async (page) => {
    const panel = await openCard(page, "riffle");
    await panel.getByRole("button", { name: "+ Add capability" }).click();
    await page.getByRole("dialog", { name: "Add capability" }).waitFor();
  }),
  map("capability-proxy", async (page) => {
    const panel = await openCard(page, "secrets");
    await panel.getByRole("button", { name: "+ Add capability" }).click();
    await page.getByRole("button", { name: /^API proxy / }).click();
    await panel.getByLabel("Base URL", { exact: true }).waitFor();
  }),
  map("card-riffle-add", async (page) => {
    const panel = await openCard(page, "riffle");
    await panel.getByRole("button", { name: "Add a Member at USE" }).click();
    await panel.locator(".wire-editor").scrollIntoViewIfNeeded();
  }),
  ...["Env & Stores", "Recipe"].map((tab) =>
    map(`card-riffle-${tab}`, async (page) => {
      const panel = await openCard(page, "riffle");
      await panel.getByRole("tab", { name: tab }).click();
      await panel.getByRole("tabpanel").waitFor();
    }),
  ),
  map("card-riffle-matrix", async (page) => {
    const panel = await openCard(page, "riffle");
    await panel.locator(".matrix").scrollIntoViewIfNeeded();
  }),
  map("card-riffle-move", async (page) => {
    const panel = await openCard(page, "riffle");
    await panel.getByRole("button", { name: "Move ▾" }).click();
    await panel.getByRole("group", { name: "Move to" }).waitFor();
  }),
  ...PANELS.map((name) => map(`panel-${name}`, (page) => openPanel(page, name))),
  ...Object.keys(COPIES).map((state): Check => ({
    name: `copies-${state}`,
    path: `?demo=1&copies=${state}`,
    async open(page) {
      const copies = (await openPanel(page, "Settings")).getByRole("region", { name: "Copies" });
      await copies.locator(".rows, p").first().waitFor();
      await copies.evaluate((section) => section.scrollIntoView({ block: "start" }));
      if (state === "many") await copies.getByRole("button", { name: "Older copies" }).click();
      if (state === "key-unseen") await copies.getByRole("button", { name: "Show", exact: true }).click();
      if (state === "download-stops" || state.startsWith("passkey-")) {
        await copies.getByRole("button", { name: "Download" }).click();
        await copies.getByRole("status").waitFor();
      }
    },
  })),
  map("copies-choose", async (page) => {
    const copies = (await openPanel(page, "Settings")).getByRole("region", { name: "Copies" });
    await copies.getByRole("button", { name: "Choose a machine" }).click();
    const dialog = page.getByRole("dialog", { name: "Keep the copies on a machine" });
    await dialog.getByRole("button", { name: "studio", exact: true }).click();
    await dialog.getByText("studio keeps the last 14 copies.").waitFor();
  }),
  ...Object.keys(RETURNS).map((state): Check => ({
    name: `returned-${state}`,
    path: `?demo=1&returned=${state}`,
    async open(page) {
      if (state === "left") {
        await page.getByRole("button", { name: /^Health/ }).click();
        await page.getByRole("button", { name: "Open the list" }).click();
      }
      const view = page.locator(".return-dialog");
      await view.locator(".rows").first().waitFor();
      // The main button never needs a scroll.
      await inWindow(page, ".return-dialog .panel-foot");
      if (state === "everything") await view.getByRole("button", { name: /^Take out nightly/ }).click();
      // Its group loses control with it, so the sentence names the others.
      if (state === "unchecked") await view.getByRole("button", { name: /^Take out t3/ }).click();
      if (state === "many") await view.getByRole("button", { name: "Show names" }).click();
      if (state === "left") {
        await view
          .getByRole("button", { name: /^New token/ })
          .first()
          .click();
        await view.getByRole("group", { name: /^New token/ }).waitFor();
      }
      await inWindow(page, ".return-dialog .panel-foot");
      const cut = await page.evaluate(cutAway, ".return-dialog");
      if (cut.length > 0) throw new Error(`cut at the side: ${cut.join("; ")}`);
    },
  })),
  ...Object.keys(VISITORS).map((state): Check => ({
    name: `visitors-${state}`,
    path: `?demo=1&visitors=${state}`,
    async open(page) {
      const panel = await openCard(page, "trek-site");
      await panel.getByRole("tab", { name: "Active Site" }).click();
      const sections = panel.getByRole("group", { name: "Active Site section" });
      await sections.getByRole("button", { name: "Visitors" }).click();
      const visitors = panel.getByRole("region", { name: "Visitors" });
      const block = visitors.getByRole("button", { name: /^Block visitor/ }).first();
      await (state === "none" ? visitors.getByText("No visitor left anything yet.") : block).waitFor();
      if (state === "lost") {
        await block.click();
        await page.getByText("Press Block again").waitFor();
      }
    },
  })),
  {
    // The link of a deploy that lacks two keys.
    name: "missing-keys",
    path: "?demo=1#card/wiki?add=STRIPE_KEY,SITE_URL:plain",
    async open(page) {
      const form = page.getByRole("form", { name: "Add a key" });
      await form.waitFor();
      await page.waitForFunction(
        () => document.activeElement?.closest("form")?.querySelector("input")?.value === "STRIPE_KEY",
      );
    },
  },
  {
    name: "visitors-data",
    path: "?demo=1&visitors=some",
    async open(page) {
      const panel = await openCard(page, "trek-site");
      await panel.getByRole("tab", { name: "Active Site" }).click();
      const sections = panel.getByRole("group", { name: "Active Site section" });
      await sections.getByRole("button", { name: "Data" }).click();
      const block = panel.getByRole("button", { name: /^Block visitor/ });
      await block.waitFor();
      await block.scrollIntoViewIfNeeded();
    },
  },
  {
    name: "upload-switch",
    path: "?demo=1&visitors=some",
    async open(page) {
      const panel = await openCard(page, "trek-site");
      await panel.getByRole("tab", { name: "Active Site" }).click();
      await panel.getByRole("switch", { name: "File uploads" }).click();
      // The other warning says that nothing limits the uploads. This one comes last, once the handlers are read.
      const note = panel.getByText(/^If you turn this on: .* can start /);
      await note.waitFor();
      await note.scrollIntoViewIfNeeded();
    },
  },
  map("upload-starts", async (page) => {
    const panel = await openCard(page, "trek-site");
    await panel.getByRole("button", { name: "Add a Member at USE" }).click();
    await panel.getByRole("searchbox").first().fill("Anyone who signs in");
    await panel.getByRole("button", { name: "Anyone who signs in" }).first().click();
    await panel.getByText("Anyone who signs in can start").waitFor();
  }),
  map("history-diff", async (page) => {
    const panel = await openPanel(page, "History");
    await panel.getByRole("button", { name: "Details of Granted Everyone VIEW on trek-site" }).click();
    await panel.getByRole("region", { name: "Access diff" }).waitFor();
  }),
  map("history-split", async (page) => {
    const panel = await openPanel(page, "History");
    await panel.getByRole("button", { name: "Enlarge" }).click();
    await panel.getByRole("list", { name: "History" }).getByRole("listitem").first().click();
    // A narrow window shows no split view, so the entry opens inline.
    if ((page.viewportSize()?.width ?? 0) > 1000)
      await panel.getByRole("region", { name: "Inspector" }).waitFor();
  }),
  map("who", openWho),
  ...MEMBERS.map((member) =>
    map(`who-${member}`, async (page) => {
      const panel = await openWho(page);
      await panel
        .getByRole("listbox", { name: "Members" })
        .getByRole("option", { name: new RegExp(`^${member}`) })
        .first()
        .click();
      await panel.getByRole("region", { name: "Member Inspector" }).waitFor();
    }),
  ),
  // The highlight pill, alone on the map: clear of the zoom tools and pager, and with a readable Member name.
  map("who-pill", async (page) => {
    await focusDana(page);
    await apart(page, ".who-dock", ".pager");
    const pill = await page.locator(".who-dock").boundingBox();
    const tools = await page.locator(".map-tools").boundingBox();
    const name = await page.locator(".who-pill-main .clip").boundingBox();
    if (!pill || !tools || !name) throw new Error("no highlight pill, name or map tools");
    if (pill.x + pill.width > tools.x && pill.y < tools.y + tools.height && tools.y < pill.y + pill.height)
      throw new Error(
        `the highlight pill (right edge ${pill.x + pill.width}) overlaps the map tools (${tools.x})`,
      );
    if (name.width < 28)
      throw new Error(`the highlight pill name was crushed to ${Math.round(name.width)}px`);
  }),
  // The topbar keeps every control inside the window, and the hamburger menu opens from its right end inside it.
  map("topbar-menu", async (page) => {
    if (page.viewportSize()?.width === 360) await page.setViewportSize({ width: 360, height: 640 });
    await inWindow(page, ".topbar");
    await page.locator(".view-tab .badge").nth(1).waitFor();
    await page.locator(".view-tab .badge").evaluateAll((badges) => {
      for (const badge of badges) {
        const tab = badge.closest("button")!.getBoundingClientRect();
        const box = badge.getBoundingClientRect();
        if (box.left < tab.left || box.top < tab.top || box.right > tab.right || box.bottom > tab.bottom)
          throw new Error("Count outside its view tab: " + badge.textContent);
      }
    });
    await page.locator(".topbar").getByRole("button", { name: "Menu", exact: true }).click();
    await inWindow(page, ".menu");
    // Check before clicking or focusing the footer, since either can scroll it into view.
    const footer = page.getByRole("menuitem", { name: "Pause or lock down…" });
    const inside = await footer.evaluate((button) => {
      const action = button.getBoundingClientRect();
      const menu = button.closest('[role="menu"]')!.getBoundingClientRect();
      return action.top >= menu.top && action.bottom <= menu.bottom;
    });
    if (!inside) throw new Error("Pause is outside the visible menu.");
  }),
  // Each lens with its popover open below the topbar Eye button.
  map("lens-links", async (page) => {
    await openLens(page, "Links");
    await lensMenuClear(page);
  }),
  // The marks of each lens on one-row tiles never cover the icon, the text, the health badge or each other.
  map("lens-marks-placement", async (page) => {
    await openLens(page, "Placement");
    await page.keyboard.press("Escape");
    await readableAtEveryZoom(page);
  }),
  map("lens-marks-access", async (page) => {
    await openLens(page, "Access");
    await page.keyboard.press("Escape");
    await readableAtEveryZoom(page);
  }),
  map("lens-marks-access-member", async (page) => {
    const menu = await openLens(page, "Access");
    await menu.getByRole("button", { name: /^Who/ }).click();
    await page.getByRole("menuitem", { name: /^dana/ }).click();
    await tilesApart(page);
  }),
  map("lens-placement", async (page) => {
    const menu = await openLens(page, "Placement");
    await menu.getByRole("button", { name: /^Machine/ }).click();
    await page.getByRole("menuitem", { name: "@studio" }).click();
    await lensMenuClear(page);
  }),
  // A Member picked in the Access lens shows the pill too: the popover, the pill and the pager never cover each other.
  map("lens-access-member", async (page) => {
    const menu = await openLens(page, "Access");
    await menu.getByRole("button", { name: /^Who/ }).click();
    await page.getByRole("menuitem", { name: /^dana/ }).click();
    await lensMenuClear(page);
    await apart(page, ".who-dock", ".pager");
    await apart(page, ".who-dock", ".map-tools");
  }),
  map("who-pill-lens-menu", async (page) => {
    await focusDana(page);
    await page
      .locator(".topbar")
      .getByRole("button", { name: /^Lens: / })
      .click();
    await lensMenuClear(page);
  }),
  map("who-group-edit", async (page) => {
    const panel = await openWho(page);
    await panel
      .getByRole("listbox", { name: "Members" })
      .getByRole("option", { name: /^family/ })
      .click();
    const inspector = panel.getByRole("region", { name: "Member Inspector" });
    await inspector.getByRole("button", { name: "+ Add a member" }).click();
    await inspector.getByRole("group", { name: "Add member" }).getByRole("button", { name: /^you/ }).click();
    await inspector.getByRole("group", { name: "Staged change" }).waitFor();
  }),
  map("who-account-edit", async (page) => {
    const panel = await openWho(page);
    await panel
      .getByRole("listbox", { name: "Members" })
      .getByRole("option", { name: /^Dana/ })
      .first()
      .click();
    const inspector = panel.getByRole("region", { name: "Member Inspector" });
    await inspector.getByRole("button", { name: "+ Link a sign-in" }).click();
    await inspector.getByRole("group", { name: "Add member" }).getByRole("button", { name: /^you/ }).click();
    await inspector.getByRole("group", { name: "Staged change" }).waitFor();
  }),
  map("wizard", async (page) => {
    const panel = await openWho(page);
    await panel.getByRole("button", { name: "+ Add member" }).click();
    const wizard = page.getByRole("dialog", { name: /^Add someone/ });
    await wizard.getByRole("button", { name: /^Person/ }).click();
    await wizard.getByLabel("Email address").fill("someone.with.a.long.name@example-organisation.com");
    await wizard.getByRole("button", { name: /^Next: Grant access/ }).click();
    await wizard.getByRole("button", { name: "+ Add Room or card" }).click();
    await wizard
      .getByRole("group", { name: "Add a target" })
      .getByRole("button", { name: /^Home lab/ })
      .first()
      .click();
    await wizard
      .getByRole("group", { name: "Level on Home lab" })
      .getByRole("button", { name: "USE" })
      .click();
    await wizard.getByRole("region", { name: "Access of Home lab" }).waitFor();
  }),
  // Two cards selected with Shift: the Group panel. A phone selects with a long press instead.
  map("group", async (page) => {
    if (!page.viewportSize() || page.viewportSize()!.width < 1000) return;
    for (const title of ["riffle", "secrets"])
      await page
        .getByRole("button", { name: new RegExp(`^${title}`) })
        .first()
        .click({ modifiers: ["Shift"] });
    await page
      .locator(".overlay")
      .filter({ hasText: "2 cards" })
      .or(page.getByRole("dialog", { name: /2/ }))
      .first()
      .waitFor();
  }),
  ...ASKS.map((id): Check => ({
    name: `ask-${id}`,
    path: `ask/${id}?demo=1`,
    open: firstScreen,
  })),
  ...CALLS.map((id): Check => ({
    name: `ask-${id}`,
    path: `ask/${id}?demo=1`,
    open: async (page) => {
      await firstScreen(page);
      if (await page.locator(".decision-unread").isVisible())
        throw new Error("what decides does not fit on the first screen");
    },
  })),
  ...ANSWERED.map((id): Check => ({
    name: id,
    path: `ask/${id}?demo=1`,
    open: (page) => page.locator(".decision-outcome").waitFor(),
  })),
  ...REQUESTS.map((id): Check => ({ name: id, path: `ask/${id}?demo=1&request=1`, open: firstScreen })),
  ...CONNECTS.map(([name, id]): Check => ({
    name: `connect-${name}`,
    path: `ask/oauth-${id}?demo=1`,
    async open(page) {
      await page.getByRole("heading", { level: 1 }).waitFor();
      if (name === "denied") return;
      /** Who asks, every choice and the buttons show at once, also after the sentence above the buttons grew. */
      const fits = async () => {
        const { height } = page.viewportSize()!;
        const buttons = (await page.locator(".client-actions").boundingBox())!;
        const above = [page.getByRole("region", { name: "The app" })];
        // The smallest phone, and an app that is connected already, show them after a little scrolling.
        if (name !== "none" && name !== "before" && name !== "twice" && height >= 844)
          for (const choice of ["The app may", "For"])
            above.push(page.getByRole("group", { name: choice, exact: true }));
        const boxes = await Promise.all(above.map((part) => part.boundingBox()));
        if (
          buttons.y + buttons.height > height + 0.5 ||
          boxes.some((box) => !box || box.y < 0 || box.y + box.height > Math.min(buttons.y, height) + 0.5)
        )
          throw new Error("who asks, the choices and the buttons do not fit on the first screen");
      };
      await fits();
      if (name === "none") return;
      await page.getByRole("checkbox", { name: /^Journal/ }).check();
      await page.getByRole("checkbox", { name: /^Riffle/ }).check();
      await fits();
      // A phone can miss the font of kitshn for a moment. These two are wider than it.
      const wide = await page.addStyleTag({
        content: '* { font-family: Verdana, "DejaVu Sans", sans-serif !important; }',
      });
      await fits();
      await wide.evaluate((style) => (style as Element).remove());
      if (name !== "details") return;
      await page.getByText("Details", { exact: true }).click();
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    },
  })),
  map("settings-apps", async (page) => {
    const apps = (await openPanel(page, "Settings")).getByRole("region", { name: "Connected apps" });
    await apps.getByRole("button", { name: /^Disconnect Notes/ }).click();
    await apps.getByText("Details").last().click();
    await apps.evaluate((region) => region.scrollIntoView({ block: "start" }));
  }),
  ...(["question", "off"] as const).map((name) =>
    map(`settings-apps-${name}`, async (page) => {
      const apps = (await openPanel(page, "Settings")).getByRole("region", { name: "Connected apps" });
      await apps.getByRole("button", { name: "Turn off…" }).click();
      const yes = apps.getByRole("button", { name: "Yes, turn off" });
      await yes.waitFor();
      if (name === "off") {
        await yes.click();
        await apps.getByText("Off. No app can connect.").waitFor();
        await apps.getByRole("button", { name: "Turn on", exact: true }).waitFor();
      }
      // The switch stands at the end of the section.
      await apps.evaluate((region) => region.scrollIntoView({ block: "end" }));
    }),
  ),
  {
    name: "ask-move-details",
    path: "ask/ask-move-to-site?demo=1",
    open: (page) => page.getByText("Details", { exact: true }).click(),
  },
  {
    name: "join",
    path: `join/device#code=${"0123456789abcdef".repeat(2)}`,
    open: (page) => page.getByRole("heading", { name: "Add this device to kitshn" }).waitFor(),
  },
  {
    name: "join-missing",
    path: "join/device",
    open: (page) => page.getByRole("alert").waitFor(),
  },
];

/**
 * Runs in the page. Every box that must fit its width (the page, panels, dialogs, matrices, the /ask and /join cards),
 * when it is wider than it shows or passes the right edge of the window, with the innermost elements that stick out.
 * A descendant inside a scroll or clip box that itself fits does not count: that box holds it.
 */
function measure(): string[] {
  const BOXES =
    ".view, .panel-body, .matrix, .overlay, dialog[open], .menu, .toast, .ask, .join, .join-body, .topbar, .pager, .lens-pop, .who-dock";
  const ALLOWED_SCROLL = ".history-cats, .stream-lines, pre";
  const describe = (el: Element) => {
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 50);
    const cls =
      typeof el.className === "string" && el.className
        ? `.${el.className.trim().split(/\s+/).join(".")}`
        : "";
    return `${el.tagName.toLowerCase()}${cls} "${text}" (${Math.round(el.getBoundingClientRect().width)}px)`;
  };
  const found: string[] = [];
  const seenScroll = new Set<Element>();
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth)
    found.push(`page scrolls sideways: ${root.scrollWidth} > ${root.clientWidth}`);
  for (const box of document.querySelectorAll(BOXES)) {
    const rect = box.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    // The padding edge: a full-bleed bar may sit in the padding of its box.
    const limit = Math.min(rect.left + box.clientLeft + box.clientWidth, window.innerWidth);
    const wide = box.scrollWidth > box.clientWidth + 1;
    const offscreen = rect.right > window.innerWidth + 0.5;
    const leaves: Element[] = [];
    const walk = (el: Element): boolean => {
      let childOut = false;
      for (const child of el.children) {
        const r = child.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const out = r.right > limit + 1;
        const clips = getComputedStyle(child).overflowX !== "visible";
        if (clips && !out) continue;
        const deeper = walk(child);
        if (out && !deeper) leaves.push(child);
        childOut ||= out || deeper;
      }
      return childOut;
    };
    walk(box);
    for (const pane of box.querySelectorAll("*")) {
      if (pane.matches(ALLOWED_SCROLL) || seenScroll.has(pane)) continue;
      const r = pane.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const ox = getComputedStyle(pane).overflowX;
      if ((ox === "auto" || ox === "scroll") && pane.scrollWidth > pane.clientWidth + 1) {
        seenScroll.add(pane);
        found.push(
          `nested pane ${describe(pane).slice(0, 80)} scrolls ${pane.scrollWidth} > ${pane.clientWidth}`,
        );
      }
    }
    if (!wide && !offscreen && leaves.length === 0) continue;
    const why = [
      wide && `scrolls ${box.scrollWidth} > ${box.clientWidth}`,
      offscreen && "passes the window edge",
    ]
      .filter(Boolean)
      .join(", ");
    found.push(`${describe(box).slice(0, 80)} ${why || "has content past its edge"}`);
    for (const leaf of leaves.slice(0, 4)) found.push(`    ↳ ${describe(leaf)}`);
  }
  return found;
}

/** Runs in the page. What stands there when a view did not open: the address, and the text of each layer. */
function shown(): string {
  const layers = [...document.querySelectorAll("[role=dialog], dialog[open], [role=menu], .toast")];
  const text = (el: Element) => (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 300);
  return [
    `${location.href} (${document.readyState}, ${document.visibilityState})`,
    ...(layers.length > 0 ? layers : [document.body]).map(
      (el) => `${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? el.className}: ${text(el)}`,
    ),
  ].join("\n    ");
}

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    only: { type: "string" },
    out: { type: "string" },
    themes: { type: "string" },
    shard: { type: "string" },
  },
  strict: true,
});
const port = values.port === undefined ? 0 : Number(values.port);
const only = values.only === undefined ? null : values.only.split(",");
const themes = (values.themes ?? "light").split(",") as Theme[];
const [shard = 1, shards = 1] = (values.shard ?? "1/1").split("/").map(Number);
if (!(shard >= 1 && shard <= shards)) throw new Error("--shard takes <i>/<n>, such as 1/2.");
const here = process.env["INIT_CWD"] ?? process.cwd();
const out = values.out === undefined ? null : resolve(here, values.out);
if (out !== null) mkdirSync(out, { recursive: true });

const matchedNames = new Set<string>();
// Transform fixtures before bundling. Keep stress data out of the release and performance builds.
const outDir = mkdtempSync(resolve(tmpdir(), "kitshn-overflow-"));
const failures: string[] = [];
let checked = 0;
try {
  await build({
    build: { outDir, emptyOutDir: true },
    plugins: [
      {
        name: "long-demo-names",
        enforce: "pre",
        transform(code, id) {
          if (!/\/src\/(rooms|panels|ask)\/demo[^/]*\.ts$/.test(id)) return;
          for (const [short, long] of LONG_NAMES) {
            if (code.includes(short)) matchedNames.add(short);
            code = code.replaceAll(short, long);
          }
          return code;
        },
      },
    ],
  });
  await build({ configFile: "vite.join.config.ts", build: { outDir: resolve(outDir, "join") } });
  const server = await preview({
    configFile: false,
    build: { outDir },
    appType: "mpa",
    preview: { host: "127.0.0.1", port, strictPort: true },
    plugins: [
      {
        name: "worker-routes",
        configurePreviewServer(server) {
          server.middlewares.use((request, _response, next) => {
            request.url = request.url
              ?.replace(/^\/ask\/[^?]+/, "/ask.html")
              .replace(/^\/join\/device$/, "/join/join.html");
            next();
          });
        },
      },
    ],
  });
  try {
    const url = server.resolvedUrls!.local[0]!;
    const browser = await chromium.launch(OFFLINE);
    try {
      const jobs = VIEWPORTS.flatMap((viewport) =>
        themes.flatMap((theme) =>
          CHECKS.filter((check) => only === null || only.some((name) => check.name.startsWith(name))).map(
            (check) => ({ viewport, theme, check }),
          ),
        ),
      ).filter((_, i) => i % shards === shard - 1);
      async function run() {
        for (let job = jobs.shift(); job; job = jobs.shift()) {
          const { viewport, theme, check } = job;
          const context = await browser.newContext({
            viewport: { width: viewport.width, height: viewport.height },
            deviceScaleFactor: out === null ? 1 : 2,
            colorScheme: theme,
            // A menu grows for its first 120 ms, and its lower rows move by a whole row. On a busy computer the press
            // hits "Settings" and the release hits the row above it, so the browser clicks neither.
            reducedMotion: "reduce",
            ...(viewport.mobile ? { isMobile: true, hasTouch: true } : {}),
          });
          await context.addInitScript(
            ([value, rooms]) => {
              if (window !== window.top) return;
              localStorage.setItem("kitshn-theme", value);
              if (localStorage.getItem("kitshn.ui.prefs") === null)
                localStorage.setItem(
                  "kitshn.ui.prefs",
                  JSON.stringify({ roomsViews: { "screen-demo": rooms }, knowsViews: true }),
                );
            },
            [theme, check.rooms ?? "map"] as const,
          );
          const stayingHere = await offline(context);
          const page = await context.newPage();
          const broken: string[] = [];
          page.on("pageerror", (error) => broken.push(error.stack ?? error.message));
          const label = `${viewport.name} ${theme} ${check.name}`;
          try {
            const show = async () => {
              await page.goto(`${url}${check.path}`);
              if (check.rooms === "list") await page.locator(".list-head").first().waitFor();
              else if (check.path.startsWith("?"))
                await page.getByRole("application", { name: "Rooms map" }).waitFor();
              await check.open(page);
              // Panels and pan ease in; let the last frame settle.
              await page.waitForTimeout(350);
              return page.evaluate(measure);
            };
            const found = await stayingHere(show());
            checked += 1;
            if (found.length > 0) failures.push(`${label}\n  ${found.join("\n  ")}`);
            if (out !== null)
              await page.screenshot({ path: resolve(out, `${viewport.name}-${check.name}-${theme}.png`) });
          } catch (error) {
            // The first line says only "Timeout". The others name what it waited for.
            const why = (error as Error).message.trim().replaceAll(/\n+/g, "\n  ");
            failures.push(
              [
                label,
                `could not open: ${why}`,
                ...broken.map((each) => `the page failed: ${each}`),
                `the page showed: ${await page.evaluate(shown).catch((gone: Error) => gone.message)}`,
              ].join("\n  "),
            );
            if (out !== null)
              await page.screenshot({
                path: resolve(out, `${viewport.name}-${check.name}-${theme}-failed.png`),
              });
          } finally {
            await context.close();
          }
        }
      }
      await Promise.all(Array.from({ length: 6 }, run));
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
if (only === null) {
  for (const [short] of LONG_NAMES) {
    if (!matchedNames.has(short)) failures.push(`stress name replacement never matched: ${short}`);
  }
}
if (checked === 0) failures.push("0 views matched (--only filter matched nothing).");
console.log(failures.join("\n\n"));
console.log(`\n${checked} views checked, ${failures.length} with sideways overflow or not opened.`);
if (failures.length > 0) process.exitCode = 1;
