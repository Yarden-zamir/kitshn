// Screenshots of the v3 UI for pull requests, from the built-in demo source (`?demo=1`, no Worker):
//
//   pnpm --filter @kitshn/ui capture [--out <dir>] [--port <n>] [--shots history,history-split]
//
// It starts `vite dev` on 127.0.0.1 (a free port unless --port names one), takes each shot in Chromium, and stops the server. Files land in --out,
// by default /tmp/kitshn-v3-captures, as `<view>-<shot>-<theme>.png`. Do not commit them.
// Chromium comes once with `pnpm --filter @kitshn/ui exec playwright install chromium`.
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Page, chromium } from "playwright";
import { devServer } from "./dev-server.ts";
import { OFFLINE, offline } from "./offline.ts";

type Theme = "light" | "dark";
type Lod = "overview" | "full";
interface View {
  readonly name: "desktop" | "mobile";
  readonly width: number;
  readonly height: number;
  readonly themes: readonly Theme[];
  readonly shots: readonly Shot[];
}
/**
 * `ask`: the /ask page of the demo exec Ask. `why`: the "Why?" step of a move that asks dana. `actions`: the Action
 * buttons and Jobs of riffle. `logs`: its live logs over a Session. `job`: the output of a failed Job, with its exit.
 * `gated`: the output of another caller's Job on studio, which waits for your passkey. `history`: the History panel
 * with the access diff of a change open. `history-split`: History enlarged, with the failed run in the inspector.
 * `who`: the Who panel on sam. `who-lens`: sam focused on the map. `who-group`: family with `you` staged in, and the
 * diff of it. `wizard`: the wizard "Add someone" on step 3, a person with a draft Wire on Games and its diff.
 * `create`: the topbar `+` menu. `new-page`: Put a page online. `new-card`: the New Card dialog. `palette`: the `⌘K` palette. `machines`: the
 * Machines panel with studio open. `machine-card`: the card panel of studio. `hoist`: the Confirm bar of a clicked
 * Hoist on minecraft. `flight`: a card move that waits for the Worker, drawn as a pending move. `pending`: changes
 * that wait for the Worker at once (wiki and handbook grouped into a new Folder, config deleted, the Folder Media
 * turned into a Room, a new Room Garden). `public-full` and
 * `public-overview`: the map at each detail level after an Everyone `view` Wire on Games. `join`: the Add machine
 * dialog with its Room picker. `zone`: the Access Matrix of the zone card. `new-room`: New Room with Public on.
 * `stats`: the metrics of the preview pr-88, with its shared cap and its OOM kill. `machine-stats`: the metrics of
 * studio in its card panel. `endpoint`: the card panel of the proxy Anthropic API, its addresses and config.
 * `capabilities`: the Capabilities section of riffle. `add-capability`: the `+ Add capability` menu of secrets open. `lan-card`:
 * the wiki on the LAN machine attic, with its `LAN · Everyone` badge. `lan-machine`: attic with its ingress control.
 * `edge-card`: the card panel of place-edge. `events`: the Events section of the repo card example/riffle, its
 * subscriptions and deliveries. `events-uploads`: the same for the files that visitors uploaded to trek-site.
 * `who-auto`: the Who panel with its Auto sets group open on Docker.
 * `keys`: the Secrets & values section of the vault secrets, with its key stickers, Test now and Rotate. `key-details`:
 * the details of GITHUB_TOKEN open, with its one-click test.
 * `drop-over`: a file dragged from the desktop over Games, with its drop frame and pill. `drop-dialog`: the drop dialog
 * of that file once it lands.
 * `deployments`: the release history of riffle. `rollback`: the confirm of a rollback to a kept release. `drift`: the
 * "Out of date" banner of riffle after Redeploy.
 * `lens-links`: the Links lens with its topbar popover open and notes-api under the pointer. `lens-peers`: only the
 * peer links, popover shut, with the machine pi under the pointer (its Room arrow to Home lab). `lens-access`: the
 * Access overview. `lens-access-member`: the Access lens on sam. `lens-placement`: the Placement lens filtered to
 * studio. `panels-menu`: the hamburger Panels menu at the right end of the topbar.
 * `activity`: the Activity view. `activity-recovery`: its Problems with the failed backfill of riffle open.
 * `deploys`: its Deploys lane with "Live now". `site-release`: the same with trek-site open, and the command that
 * finishes its release. `health`: the Health view of the demo map. `take-over`: its review before a Worker loses an address. `usage`: its Free plan usage area with the top cards and
 * operations open. `returned`: kitshn after it came back from a copy, with everything to do.
 */
type Shot =
  | "fit"
  | "full"
  | "overview"
  | "settings"
  | "installation"
  | "copies"
  | "returned"
  | "ask"
  | "why"
  | "actions"
  | "logs"
  | "job"
  | "gated"
  | "history"
  | "history-split"
  | "who"
  | "who-auto"
  | "events"
  | "events-uploads"
  | "who-lens"
  | "who-group"
  | "wizard"
  | "create"
  | "new-page"
  | "new-card"
  | "palette"
  | "machines"
  | "machine-card"
  | "capabilities"
  | "add-capability"
  | "lan-card"
  | "lan-machine"
  | "edge-card"
  | "endpoint"
  | "hoist"
  | "flight"
  | "pending"
  | "public-full"
  | "public-overview"
  | "join"
  | "join-command"
  | "join-live"
  | "join-online"
  | "zone"
  | "new-room"
  | "lens-links"
  | "lens-peers"
  | "lens-access"
  | "lens-access-member"
  | "lens-placement"
  | "panels-menu"
  | "stats"
  | "machine-stats"
  | "deployments"
  | "rollback"
  | "drift"
  | "drop-over"
  | "drop-dialog"
  | "keys"
  | "key-details"
  | "activity"
  | "activity-recovery"
  | "deploys"
  | "inbox"
  | "site-release"
  | "health"
  | "take-over"
  | "usage";
const UI_SHOTS = [
  "create",
  "new-page",
  "new-card",
  "palette",
  "machines",
  "machine-card",
  "capabilities",
  "add-capability",
  "lan-card",
  "lan-machine",
  "edge-card",
  "events",
  "events-uploads",
  "endpoint",
  "hoist",
  "flight",
  "pending",
  "join",
  "join-command",
  "join-live",
  "join-online",
  "zone",
  "new-room",
  "panels-menu",
  "stats",
  "machine-stats",
  "drop-over",
  "drop-dialog",
  "keys",
  "key-details",
] as const satisfies readonly Shot[];
const EXEC_SHOTS = [
  "ask",
  "why",
  "actions",
  "logs",
  "job",
  "gated",
  "deployments",
  "rollback",
  "drift",
] as const satisfies readonly Shot[];
const VIEW_SHOTS = [
  "inbox",
  "activity",
  "activity-recovery",
  "deploys",
  "site-release",
  "health",
  "take-over",
  "usage",
] as const satisfies readonly Shot[];
const LENS_SHOTS = [
  "lens-links",
  "lens-peers",
  "lens-access",
  "lens-access-member",
  "lens-placement",
] as const satisfies readonly Shot[];

const VIEWS: readonly View[] = [
  {
    name: "desktop",
    width: 1440,
    height: 900,
    themes: ["light", "dark"],
    shots: [
      "fit",
      "full",
      "overview",
      "public-full",
      "public-overview",
      "settings",
      "installation",
      "copies",
      "returned",
      ...EXEC_SHOTS,
      "history",
      "history-split",
      "who",
      "who-auto",
      "who-lens",
      "who-group",
      "wizard",
      ...UI_SHOTS,
      ...LENS_SHOTS,
      ...VIEW_SHOTS,
    ],
  },
  {
    name: "mobile",
    width: 390,
    height: 844,
    themes: ["light", "dark"],
    // `who-lens` on a phone: Focus on map closes the panel, and the highlight pill holds the Member.
    shots: [
      "fit",
      "installation",
      "copies",
      "returned",
      ...EXEC_SHOTS,
      "history",
      "who",
      "who-auto",
      "who-lens",
      "who-group",
      "wizard",
      ...UI_SHOTS,
      ...LENS_SHOTS,
      ...VIEW_SHOTS,
    ],
  },
];

const { values } = parseArgs({
  options: { out: { type: "string" }, port: { type: "string" }, shots: { type: "string" } },
  strict: true,
});
// pnpm runs the script in packages/ui; INIT_CWD is the folder where you typed the command.
const here = process.env["INIT_CWD"] ?? process.cwd();
const out = resolve(here, values.out ?? "/tmp/kitshn-v3-captures");
const port = values.port === undefined ? 0 : Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port ${values.port} is no port.`);
mkdirSync(out, { recursive: true });
/** Only these shots, when `--shots` names some. */
const only = values.shots === undefined ? null : new Set(values.shots.split(","));

/** The zoom, in percent, that `zoomTo` passes: far out a tile shows its icon and name only, near it shows every part. */
const LOD_ZOOM = { overview: 48, full: 100 } as const satisfies Record<Lod, number>;

/** Clicks a zoom button until the map shows `lod`; each click zooms by 1.2 around the centre. */
async function zoomTo(page: Page, lod: Lod) {
  const button = page.getByRole("button", { name: lod === "overview" ? "Zoom out" : "Zoom in" });
  for (let clicks = 0; clicks < 20; clicks++) {
    const zoom = Number.parseInt((await page.locator(".zoom").textContent()) ?? "", 10);
    if (lod === "overview" ? zoom <= LOD_ZOOM[lod] : zoom >= LOD_ZOOM[lod]) return;
    await button.click();
  }
  throw new Error(`The map did not reach the ${lod} detail level after 20 zoom clicks.`);
}

/** Opens the card panel of `title`: riffle is the demo app with Actions, Jobs and live logs. */
async function openCard(page: Page, title: string) {
  await page
    .getByRole("button", { name: new RegExp(`^${title}`) })
    .first()
    .press("Enter");
  const panel = page.getByRole("dialog", { name: title, exact: true });
  await panel.waitFor();
  return panel;
}

async function shootExec(page: Page, shot: (typeof EXEC_SHOTS)[number]) {
  if (shot === "ask") return;
  if (shot === "gated") {
    const studio = await openCard(page, "studio");
    await studio
      .getByRole("listitem", { name: /command succeeded$/ })
      .getByRole("button", { name: "Output" })
      .click();
    const output = studio.getByRole("region", { name: /^Output of/ });
    await output.getByText("NOT STARTED", { exact: true }).waitFor();
    await output.scrollIntoViewIfNeeded();
    return;
  }
  const panel = await openCard(page, "riffle");
  if (shot === "why") {
    await panel.getByRole("button", { name: "Move ▾" }).click();
    await panel
      .getByRole("group", { name: "Move to" })
      .getByRole("button", { name: /^Games/ })
      .click();
    const why = page.getByRole("dialog", { name: "Ask dana" });
    await why
      .getByRole("textbox", { name: "Why? · optional" })
      .fill("Game night: the family reads the feed there.");
  } else if (shot === "actions") {
    await panel.getByRole("region", { name: "Deploys / Jobs" }).getByRole("listitem").first().waitFor();
    await panel.getByRole("region", { name: "Actions" }).scrollIntoViewIfNeeded();
  } else if (shot === "deployments" || shot === "rollback") {
    const deployments = panel.getByRole("region", { name: "Deployments" });
    await deployments.getByRole("listitem").first().waitFor();
    await deployments.scrollIntoViewIfNeeded();
    if (shot === "rollback") {
      await deployments.getByRole("button", { name: "Rollback" }).first().click();
      await page.getByRole("dialog", { name: "Roll riffle back?" }).waitFor();
    }
  } else if (shot === "drift") {
    await panel.getByRole("button", { name: "Redeploy" }).click();
    await panel.getByText(/runs release .* again with the current store values/).waitFor();
  } else if (shot === "logs") {
    // The demo Session plays a line every 450 ms.
    await page.waitForTimeout(3200);
    await panel.getByRole("region", { name: "Logs of riffle" }).scrollIntoViewIfNeeded();
  } else {
    await panel
      .getByRole("listitem", { name: /command failed$/ })
      .getByRole("button", { name: "Output" })
      .click();
    const output = panel.getByRole("region", { name: /^Output of/ });
    await output.getByText("EXIT 3", { exact: true }).waitFor();
    await output.scrollIntoViewIfNeeded();
  }
}

async function shootHistory(page: Page, split: boolean) {
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "History" }).click();
  const panel = page.getByRole("dialog", { name: "History" });
  const list = panel.getByRole("list", { name: "History" });
  await list.getByRole("listitem").first().waitFor();
  if (split) {
    await panel.getByRole("button", { name: "Enlarge" }).click();
    await list.getByRole("listitem", { name: "Ran a command on riffle" }).first().click();
    await panel.getByRole("region", { name: "Inspector" }).getByText("Error").waitFor();
  } else {
    await panel.getByRole("button", { name: "Details of Granted Everyone VIEW on trek-site" }).click();
    await panel.getByRole("region", { name: "Access diff" }).waitFor();
  }
}

async function shootWho(page: Page, shot: "who" | "who-auto" | "who-lens" | "who-group" | "wizard") {
  await page.locator(".topbar").getByRole("button", { name: "Who", exact: true }).click();
  const panel = page.getByRole("dialog", { name: /^Who/ });
  const list = panel.getByRole("listbox", { name: "Members" });
  if (shot === "who-auto") {
    await list.getByRole("button", { name: /Auto sets/ }).click();
    await list.getByRole("group", { name: "Auto sets" }).scrollIntoViewIfNeeded();
    // A phone shows one pane: picking Docker there would hide the directory.
    if ((page.viewportSize()?.width ?? 0) > 720) await list.getByRole("option", { name: /^Docker/ }).click();
    return;
  }
  if (shot === "wizard") {
    await panel.getByRole("button", { name: "+ Add member" }).click();
    const wizard = page.getByRole("dialog", { name: /^Add someone/ });
    await wizard.getByRole("button", { name: /^Person/ }).click();
    await wizard.getByLabel("Email address").fill("Alex@Example.com");
    await wizard.getByRole("button", { name: /^Next: Grant access/ }).click();
    await wizard.getByRole("button", { name: "+ Add Room or card" }).click();
    await wizard
      .getByRole("group", { name: "Add a target" })
      .getByRole("button", { name: /^Games/ })
      .click();
    await wizard.getByRole("group", { name: "Level on Games" }).getByRole("button", { name: "USE" }).click();
    await wizard.getByRole("region", { name: "Access of Games" }).waitFor();
    return;
  }
  const member = shot === "who-group" ? "family" : "sam";
  await list.getByRole("option", { name: new RegExp(`^${member}`) }).click();
  const inspector = panel.getByRole("region", { name: "Member Inspector" });
  if (shot === "who-lens") await inspector.getByRole("button", { name: "Focus on map" }).click();
  if (shot === "who-group") {
    await inspector.getByRole("button", { name: "+ Add a member" }).click();
    await inspector.getByRole("group", { name: "Add member" }).getByRole("button", { name: /^you/ }).click();
    await inspector.getByRole("group", { name: "Staged change" }).scrollIntoViewIfNeeded();
  }
}

/** Adds a `view` Wire of Everyone on Games through its Access Matrix, so Games turns public. */
async function makeGamesPublic(page: Page) {
  await page
    .locator(".map .room-tab")
    .filter({ has: page.locator(".clip", { hasText: /^Games$/ }) })
    .click();
  const matrix = page.getByRole("dialog", { name: "Access for Games" });
  await matrix.getByRole("button", { name: "Add a Member at VIEW" }).click();
  await matrix.getByRole("group", { name: "Who" }).getByRole("button", { name: "Everyone" }).click();
  await matrix.getByRole("button", { name: "Add Wire" }).click();
  await page.getByRole("region", { name: "Room Games" }).getByRole("img", { name: "Public" }).waitFor();
  await matrix.getByRole("button", { name: "Close access" }).click();
}

/** Drags `index.html` from the desktop over Games, as Chromium sends it; `drop` lets it go and waits for the dialog. */
async function dragFileOverGames(page: Page, drop: boolean) {
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  await page.waitForTimeout(350);
  const games = page.getByRole("region", { name: "Room Games" });
  const box = await games.boundingBox();
  if (box === null) throw new Error("Room Games is not on the screen.");
  // Low in the Room, below its tiles: the pill and the frame show with no tile under the pointer.
  const point = { clientX: box.x + box.width * 0.55, clientY: box.y + box.height * 0.85 };
  const dataTransfer = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["<h1>Trip notes</h1>"], "index.html", { type: "text/html" }));
    return dt;
  });
  for (const type of drop ? ["dragenter", "dragover", "drop"] : ["dragenter", "dragover"])
    await games.dispatchEvent(type, { dataTransfer, ...point, bubbles: true, cancelable: true });
  if (drop) await page.getByRole("dialog", { name: "Drop on the map" }).waitFor();
}

/** Holds the demo Worker's answers (its 220 ms latency timer), so every change stays under way for the shot. */
const holdWorker = (page: Page) =>
  page.evaluate(() => {
    const later = window.setTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, ms?: number, ...rest: unknown[]) =>
      later(handler, ms === 220 ? 1e9 : ms, ...rest)) as typeof window.setTimeout;
  });

async function shootUi(page: Page, shot: (typeof UI_SHOTS)[number]) {
  if (shot === "drop-over" || shot === "drop-dialog") {
    await dragFileOverGames(page, shot === "drop-dialog");
  } else if (shot === "join") {
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("menuitem", { name: "Add a machine" }).click();
    await page.getByRole("dialog", { name: "Add a machine" }).getByLabel("Name (optional)").fill("garage");
  } else if (shot === "join-command" || shot === "join-live" || shot === "join-online") {
    // The demo join goes on by itself: the place card lands after 6 s, the daemon reports after 14 s (demo.ts).
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("menuitem", { name: "Add a machine" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a machine" });
    await dialog.getByLabel("Name (optional)").fill("garage");
    await dialog.getByRole("button", { name: "Make join command" }).click();
    await dialog.getByLabel("Join command", { exact: true }).waitFor();
    if (shot === "join-live") {
      await dialog.getByRole("button", { name: "Show command" }).waitFor({ timeout: 15_000 });
      // A few seconds of creep, so the bar shows the connecting stage.
      await page.waitForTimeout(4000);
    }
    if (shot === "join-online")
      await dialog.getByLabel("SSH install command", { exact: true }).waitFor({ timeout: 30_000 });
  } else if (shot === "new-room") {
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("menuitem", { name: "New Room" }).click();
    const dialog = page.getByRole("dialog", { name: "New Room" });
    await dialog.getByLabel("Name").fill("Blog");
    await dialog.getByText("Public · a Wire for Everyone to view").click();
  } else if (shot === "stats" || shot === "machine-stats") {
    const name = shot === "stats" ? "pr-88" : "studio";
    const panel = await openCard(page, name);
    const metrics = panel.getByRole("region", { name: `Metrics of ${name}` });
    // The demo viewer reaches both through a passkey Wire, so the metrics read on Load metrics only.
    const load = metrics.getByRole("button", { name: "Load metrics" });
    const cpu = metrics.getByRole("group", { name: /^CPU/ });
    await load.or(cpu).first().waitFor();
    if (await load.isVisible()) await load.click();
    await cpu.waitFor();
    await metrics.scrollIntoViewIfNeeded();
  } else if (shot === "zone") {
    const panel = await openCard(page, "example.com");
    await panel.getByRole("note").first().scrollIntoViewIfNeeded();
  } else if (shot === "create" || shot === "new-page" || shot === "new-card") {
    await page.getByRole("button", { name: "New" }).click();
    if (shot === "new-page") await page.getByRole("menuitem", { name: "Put a page online" }).click();
    if (shot === "new-card") {
      await page.getByRole("menuitem", { name: "Something else" }).click();
      await page.getByRole("dialog", { name: "New Card" }).getByLabel("Name").fill("flags");
    }
  } else if (shot === "panels-menu") {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("menu", { name: "Panels" }).waitFor();
  } else if (shot === "palette") {
    await page.getByRole("button", { name: "Search cards" }).click();
    await page.getByRole("button", { name: "Commands" }).click();
    await page.getByRole("dialog", { name: "Command palette" }).waitFor();
  } else if (shot === "machines") {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Machines" }).click();
    const panel = page.getByRole("dialog", { name: "Machines" });
    await panel.getByRole("button", { name: "Details of studio" }).click();
    await panel.getByRole("list", { name: "Loaded plugins" }).waitFor();
  } else if (shot === "keys" || shot === "key-details") {
    const panel = await openCard(page, "secrets");
    await panel
      .getByRole("group", { name: "Health of CF_API_TOKEN" })
      .getByText(/^Test failed/)
      .waitFor();
    if (shot === "key-details") {
      const row = panel.getByRole("listitem", { name: "GITHUB_TOKEN" });
      await row.getByRole("button", { name: "Details" }).click();
      await row.getByRole("group", { name: "Details of GITHUB_TOKEN" }).scrollIntoViewIfNeeded();
    } else
      await panel
        .getByRole("list", { name: "Keys" })
        .evaluate((list) => list.scrollIntoView({ block: "start" }));
  } else if (shot === "endpoint") {
    const panel = await openCard(page, "Anthropic API");
    await panel.getByRole("form", { name: "Proxy config" }).scrollIntoViewIfNeeded();
  } else if (shot === "capabilities") {
    const panel = await openCard(page, "riffle");
    // The metrics load after the panel opens and push the sections down: scroll once they are in.
    await panel.getByText(/^peak/).first().waitFor();
    await panel
      .getByRole("region", { name: "Capabilities" })
      .evaluate((region) => region.scrollIntoView({ block: "nearest" }));
  } else if (shot === "add-capability") {
    // riffle holds every capability that the menu offers, so the menu shows on a card that still lacks some.
    const panel = await openCard(page, "secrets");
    await panel
      .getByRole("region", { name: "Capabilities" })
      .evaluate((region) => region.scrollIntoView({ block: "nearest" }));
    await panel.getByRole("button", { name: "+ Add capability" }).click();
  } else if (shot === "lan-card") {
    await openCard(page, "wiki");
  } else if (shot === "lan-machine") {
    const panel = await openCard(page, "attic");
    await panel.getByRole("list", { name: "Loaded plugins" }).waitFor();
    await panel
      .getByRole("group", { name: "Ingress of attic" })
      .evaluate((group) => group.scrollIntoView({ block: "nearest" }));
  } else if (shot === "edge-card") {
    await openCard(page, "Cloudflare edge");
  } else if (shot === "events" || shot === "events-uploads") {
    const panel = await openCard(page, shot === "events" ? "example/riffle" : "trek-site");
    const events = panel.getByRole("region", { name: "Events" });
    await events.getByRole("list", { name: "Deliveries" }).waitFor();
    await events.scrollIntoViewIfNeeded();
  } else if (shot === "machine-card") {
    const panel = await openCard(page, "studio");
    await panel.getByRole("list", { name: "Loaded plugins" }).scrollIntoViewIfNeeded();
  } else if (shot === "hoist") {
    const panel = await openCard(page, "minecraft");
    await panel.getByRole("button", { name: /Hoist to Games/ }).click();
    await panel.getByRole("group", { name: "Confirm hoist" }).scrollIntoViewIfNeeded();
  } else if (shot === "pending") {
    await holdWorker(page);
    const menu = async (selector: string, item: string) => {
      // A dispatched event: a connector of a demo Ask may cross the tile.
      await page
        .locator(selector)
        .first()
        .dispatchEvent("contextmenu", { bubbles: true, clientX: 200, clientY: 200 });
      await page.getByRole("menuitem", { name: item }).dispatchEvent("click");
    };
    await page
      .getByRole("button", { name: /^wiki/ })
      .first()
      .click({ modifiers: ["Shift"] });
    await page
      .getByRole("button", { name: /^handbook/ })
      .first()
      .click({ modifiers: ["ControlOrMeta"] });
    const group = page.getByRole("dialog", { name: "2 cards selected" });
    await group.getByRole("button", { name: "Group into Folder" }).click();
    await group.getByRole("button", { name: "Close" }).click();
    await menu('[data-card="config"]', "Delete card");
    await menu('[data-folder="media"]', "Turn into Room");
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("menuitem", { name: "New Room" }).click();
    const dialog = page.getByRole("dialog", { name: "New Room" });
    await dialog.getByLabel("Name").fill("Garden");
    await dialog.getByRole("button", { name: "Create Room" }).click();
    await page.getByRole("button", { name: "Fit", exact: true }).click();
    await page.getByRole("status", { name: /^New Room Garden/ }).waitFor();
  } else {
    const panel = await openCard(page, "notes.html");
    // Hold the demo Worker's answer, so the move stays under way for the shot.
    await holdWorker(page);
    await panel.getByRole("button", { name: "Move ▾" }).click();
    await panel
      .getByRole("group", { name: "Move to" })
      .getByRole("button", { name: /^Games/ })
      .click();
    await panel.getByRole("button", { name: "Close" }).click();
    await page
      .getByRole("status", { name: /^notes\.html (is moving|waits for your passkey) into Games$/ })
      .waitFor();
  }
}

async function shootLens(page: Page, shot: (typeof LENS_SHOTS)[number]) {
  // The demo's New Ask toast sits over the map of a phone: wait for it and close it.
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  await dismiss.waitFor({ timeout: 4000 }).then(
    () => dismiss.click(),
    () => undefined,
  );
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  await page.waitForTimeout(350);
  await page.getByRole("button", { name: /^Lens: / }).click();
  const menu = page.getByRole("dialog", { name: "Lenses" });
  const lens =
    shot === "lens-links" || shot === "lens-peers"
      ? "Links"
      : shot === "lens-placement"
        ? "Placement"
        : "Access";
  await menu.getByRole("button", { name: new RegExp(`^${lens} lens`) }).click();
  if (shot === "lens-access-member") {
    await menu.getByRole("button", { name: /^Who/ }).click();
    await page.getByRole("menuitem", { name: "sam", exact: true }).click();
  } else if (shot === "lens-placement") {
    await menu.getByRole("button", { name: /^Machine/ }).click();
    await page.getByRole("menuitem", { name: "@studio" }).click();
  } else if (shot === "lens-links") {
    await page.locator('[data-card="notes-api"]').dispatchEvent("pointerover", { bubbles: true });
  } else if (shot === "lens-peers") {
    await menu.getByRole("button", { name: "Stores", exact: true }).click();
    await menu.getByRole("button", { name: "Needs", exact: true }).click();
    await page.keyboard.press("Escape");
    // A real pointer: once the popover closes, Chromium hovers again what lies under the mouse, so a synthetic
    // pointerover would be undone.
    await page.locator('[data-card="pi"]').hover();
  }
}

/** Opens a view from the view nav of the topbar, as a person does. */
async function shootView(page: Page, shot: (typeof VIEW_SHOTS)[number]) {
  const nav = page.getByRole("navigation", { name: "Views" });
  if (shot === "inbox") {
    await nav.getByRole("button", { name: /^Inbox/ }).click();
    await page
      .getByRole("dialog", { name: "Inbox" })
      .getByText(/^\d+ of \d+$/)
      .waitFor();
    return;
  }
  if (shot === "health") {
    await nav.getByRole("button", { name: /^Health/ }).click();
    await page.getByRole("region", { name: "Fix now", exact: false }).waitFor();
    await page.getByText("Checking…").first().waitFor({ state: "detached" });
    return;
  }
  if (shot === "take-over") {
    await nav.getByRole("button", { name: /^Health/ }).click();
    await page.getByRole("button", { name: "Take over…" }).click();
    await page.getByRole("dialog").waitFor();
    return;
  }
  if (shot === "usage") {
    await nav.getByRole("button", { name: /^Health/ }).click();
    const area = page.getByRole("region", { name: "Cloudflare free plan", exact: true });
    await area.getByRole("button", { name: "Top cards & operations today" }).click();
    await area.getByRole("region", { name: "Top operations today" }).waitFor();
    await area.evaluate((element) => element.scrollIntoView({ block: "start" }));
    return;
  }
  await nav.getByRole("button", { name: "Activity" }).click();
  const list = page.getByRole("region", { name: "Activity", exact: true }).last();
  await list.getByRole("listitem").first().waitFor();
  if (shot === "activity") return;
  if (shot === "activity-recovery") {
    await page.getByRole("button", { name: /^Problems/ }).click();
    await page.locator('.view-page[aria-busy="false"]').waitFor();
    await list.getByRole("button", { name: /manage\.py backfill/ }).click();
    await page.getByLabel("Entry detail").waitFor();
    return;
  }
  await page.getByRole("button", { name: "Deploys", exact: true }).click();
  const live = page.getByRole("region", { name: "Live now" });
  await live.getByRole("listitem").first().waitFor();
  if (shot === "deploys") return;
  await live.getByRole("button", { name: /^trek-site/ }).click();
  await page.getByRole("button", { name: "Copy the command" }).waitFor();
}

async function shoot(page: Page, shot: Shot) {
  if (shot === "returned") return page.locator(".return-dialog .rows").first().waitFor();
  if ((VIEW_SHOTS as readonly Shot[]).includes(shot)) {
    await shootView(page, shot as (typeof VIEW_SHOTS)[number]);
    return page.waitForTimeout(400);
  }
  if ((LENS_SHOTS as readonly Shot[]).includes(shot)) {
    await shootLens(page, shot as (typeof LENS_SHOTS)[number]);
    return page.waitForTimeout(400);
  }
  if ((UI_SHOTS as readonly Shot[]).includes(shot)) {
    await shootUi(page, shot as (typeof UI_SHOTS)[number]);
    return page.waitForTimeout(400);
  }
  if (
    shot === "who" ||
    shot === "who-auto" ||
    shot === "who-lens" ||
    shot === "who-group" ||
    shot === "wizard"
  ) {
    await shootWho(page, shot);
    return page.waitForTimeout(400);
  }
  if (shot === "history" || shot === "history-split") {
    await shootHistory(page, shot === "history-split");
    return page.waitForTimeout(400);
  }
  if ((EXEC_SHOTS as readonly Shot[]).includes(shot))
    return shootExec(page, shot as (typeof EXEC_SHOTS)[number]);
  const lod = shot === "public-full" ? "full" : shot === "public-overview" ? "overview" : shot;
  if (lod !== shot) await makeGamesPublic(page);
  const fit = page.getByRole("button", { name: "Fit", exact: true });
  await fit.click();
  if (lod === "full" || lod === "overview") {
    await page.waitForTimeout(350);
    await zoomTo(page, lod);
  }
  // The pointer over Games shows its Room actions with the green Wire count. Overview hides them; the globe stays.
  if (shot === "public-full") {
    const games = page.getByRole("region", { name: "Room Games" });
    const box = await games.boundingBox();
    if (box) await games.hover({ position: { x: box.width - 30, y: box.height - 20 } });
  }
  if (shot === "settings" || shot === "installation" || shot === "copies") {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "Settings" }).waitFor();
    if (shot !== "settings") {
      const name = shot === "copies" ? "Copies" : "This installation";
      const section = page.getByRole("region", { name });
      await section.getByRole("list").first().waitFor();
      await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
    }
  }
  // Pan and zoom ease in; let the last frame settle.
  await page.waitForTimeout(400);
}

const server = await devServer(port);
const browser = await chromium.launch(OFFLINE);
const files: string[] = [];
try {
  for (const view of VIEWS) {
    for (const theme of view.themes) {
      for (const shot of view.shots) {
        if (only !== null && !only.has(shot)) continue;
        const context = await browser.newContext({
          viewport: { width: view.width, height: view.height },
          deviceScaleFactor: 2,
          colorScheme: theme,
          ...(view.name === "mobile" ? { isMobile: true, hasTouch: true } : {}),
        });
        // A sandboxed preview iframe throws on `localStorage`, so the theme goes to the top window only.
        await context.addInitScript((value) => {
          if (window !== window.top) return;
          localStorage.setItem("kitshn-theme", value);
          localStorage.setItem(
            "kitshn.ui.prefs",
            JSON.stringify({ roomsViews: { "screen-demo": "map" }, knowsViews: true }),
          );
        }, theme);
        const stayingHere = await offline(context);
        const page = await context.newPage();
        const show = async () => {
          if (shot === "ask") {
            await page.goto(`${server.url}ask/ask-prune?demo=1`);
            await page.getByText(/^\d+ of \d+$/).waitFor();
          } else {
            await page.goto(`${server.url}?demo=1${shot === "returned" ? "&returned=everything" : ""}`);
            await page.getByRole("application", { name: "Rooms map" }).waitFor();
          }
          await page.waitForLoadState("networkidle");
          await shoot(page, shot);
        };
        await stayingHere(show());
        const file = resolve(out, `${view.name}-${shot}-${theme}.png`);
        await page.screenshot({ path: file });
        files.push(file);
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await server.stop();
}
console.log(files.join("\n"));
