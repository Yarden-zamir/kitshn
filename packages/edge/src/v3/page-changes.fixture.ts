// The changes that somebody makes on the pages of kitshn, each one once: do it, reload, look whether it stayed. The page
// used to keep some of them to itself, or to say nothing after a no, and every test of one half was right. A new kind of
// change gets a row here.
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_ROOM_ID } from "@kitshn/core";
import { readOperations } from "@kitshn/core/client";
import { chromium, type Page } from "playwright";
import { ONLY_LOOKS } from "../../../core/src/levels.generated.ts";
import { builtinOperations } from "./builtins.generated.ts";
import { door, listen, secureServer } from "./door.fixture.ts";
import type { LocalCloudflare } from "./local-cloudflare.fixture.ts";

interface Named {
  readonly id: string;
  readonly name: string;
}
/** What the rows change. */
export interface Things {
  readonly room: Named;
  /** A card of the Room that gets another name. */
  readonly card: Named;
  /** Another card of the Room, which moves and gets a share. */
  readonly tile: Named;
  /** A card of the Room with the Action "Ring the bell", which goes and comes back. */
  readonly bell: Named;
  readonly machine: Named;
  /** The name of the page that somebody drops on the Room. */
  readonly page: string;
  /** The address of somebody who is not here yet. */
  readonly stranger: string;
  /** Who gets the share, and who has to approve each change of theirs. */
  readonly guest: string;
  readonly approvers: readonly string[];
}
interface Change {
  readonly press: (page: Page, things: Things) => Promise<unknown>;
  /** Whether the page shows it: no before, yes after, and yes after a reload. */
  readonly there: (page: Page, things: Things) => Promise<boolean>;
  /** The page shows it once, so nobody looks for it after a reload. */
  readonly once?: true;
  /** The share of one Room is not enough for it. */
  readonly owner?: true;
  /** Everybody signs in again after it, also a command line, so it comes after all other tests. */
  readonly ending?: true;
}

const ACTION = "Look at the disk";
/** A picture of one point. */
const DOT =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const tileOf = (page: Page, { id }: Named) => page.locator(`[data-card="${id}"]`).first();
const gridOf = (page: Page, { room }: Things) => page.locator(`[data-grid="${room.id}"]`);
const texts = async (page: Page, where: string) =>
  (await page.locator(where).allInnerTexts()).map((text) => text.trim());
/** Opens the panel of a card. After a reload the page brings back the last one, which can be another card. */
async function open(page: Page, card: Named) {
  const its = page.locator(`input[value="${card.name}"]`);
  await page.waitForTimeout(300);
  if ((await its.count()) === 0) {
    const close = page.getByRole("button", { name: "Close", exact: true });
    if ((await close.count()) > 0) await close.last().click();
    await tileOf(page, card).dblclick();
  }
  await its.first().waitFor();
}
/** Reads the open request to its end, which its button waits for, and presses that. */
export async function saysYes(page: Page, button: "Approve" | "Verify") {
  const yes = page.getByRole("button", { name: new RegExp(`^${button}`) }).first();
  await yes.waitFor();
  const more = page.getByRole("button", { name: "Read on" }).first();
  for (
    const end = Date.now() + 8000;
    !(await yes.isEnabled()) && Date.now() < end;
    await page.waitForTimeout(100)
  )
    if (await more.isVisible()) await more.click();
  await yes.click();
}
/** Drags a tile to a point of a Room, counted from its right or left edge at the bottom. */
async function drag(page: Page, tile: Named, room: string, across: number) {
  const [from, to] = [
    await tileOf(page, tile).boundingBox(),
    await page.locator(`[data-grid="${room}"]`).boundingBox(),
  ];
  const [x, y] = [from!.x + from!.width / 2, from!.y + from!.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 20, y + 10, { steps: 4 });
  await page.mouse.move(to!.x + (across < 0 ? to!.width : 0) + across, to!.y + to!.height - 40, {
    steps: 12,
  });
  await page.waitForTimeout(150);
  await page.mouse.up();
}
/** In the last column of the Room, and at rest: a tile that still flies there is not there. */
const inLastColumn = (page: Page, { room, tile }: Things) =>
  page
    .locator(`[data-grid="${room.id}"] [data-card="${tile.id}"]`)
    .first()
    .evaluate((each) => {
      const [its, all] = [each.getBoundingClientRect(), each.closest("[data-grid]")!.getBoundingClientRect()];
      return all.right - its.right < its.width / 2 && each.closest(".ghost, .drag-active") === null;
    });
/** Whether somebody took back a change of this card. */
const undone = (page: Page, { id }: Named) =>
  page.evaluate(async (cardId) => {
    const answer = await fetch(`/api/history?cardId=${cardId}`);
    const { items } = await answer.json<{ items: { undoneBy?: string | null }[] }>();
    return items.some(({ undoneBy }) => !!undoneBy);
  }, id);
/** Presses a line of the menu of a Room or a folder. */
async function roomMenu(page: Page, name: string, line: string | RegExp) {
  await page
    .locator(".room-tab", { hasText: name })
    .first()
    .dispatchEvent("contextmenu", { bubbles: true, clientX: 300, clientY: 300 });
  await page.getByRole("menuitem", { name: line }).click();
}
const roomOf = (page: Page, name: string) => page.locator(`[aria-label="Room ${name}"]`).first();
/** Presses a line of the menu of the folder that the rows make. */
async function folderMenu(page: Page, line: string) {
  await page
    .locator('[aria-label^="Folder New folder"]')
    .first()
    .dispatchEvent("contextmenu", { bubbles: true, clientX: 400, clientY: 400 });
  await page.getByRole("menuitem", { name: line }).click();
}
const capabilities = (page: Page) => page.getByRole("region", { name: "Capabilities" });
const planOf = (page: Page) =>
  page
    .getByRole("group", { name: "Cloudflare plan of this account" })
    .getByRole("button", { name: "Paid", exact: true });
async function appMenu(page: Page, line: string) {
  await page.locator("header").getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("menuitem", { name: line }).click();
}
/** The person "Ada", who the rows add and delete. */
const ada = (page: Page) => page.getByRole("option", { name: /^Ada/ });
async function members(page: Page) {
  const add = page.getByRole("button", { name: "+ Add member" });
  if (!(await add.isVisible())) await page.locator("header").getByRole("button", { name: "Who" }).click();
  await add.waitFor();
  await page.waitForTimeout(300);
}
/** The keys of a card. */
async function keys(page: Page, card: Named) {
  await open(page, card);
  const store = page.locator("section.store");
  if (!(await store.isVisible()))
    await page.getByRole("button", { name: "Secrets & values" }).first().click();
  await store.waitFor();
  return store;
}
async function settings(page: Page) {
  const panel = page.getByRole("dialog", { name: /^Settings/ });
  if (!(await panel.isVisible())) await appMenu(page, "Settings");
  await panel.waitFor();
  return panel;
}
const paused = (page: Page) => page.getByText("PAUSED", { exact: true }).isVisible();

export const CHANGES: Readonly<Record<string, Change>> = {
  "move a tile": {
    owner: true,
    press: (page, { room, tile }) => drag(page, tile, room.id, -40),
    there: inLastColumn,
  },
  "move a card to another Room, and Undo": {
    owner: true,
    async press(page, { tile }) {
      // It lands before the first tile there, and comes back to the last one here.
      await drag(page, tile, PRIVATE_ROOM_ID, 8);
      await page.getByRole("button", { name: "Undo", exact: true }).last().click();
    },
    there: async (page, things) => (await undone(page, things.tile)) && (await inLastColumn(page, things)),
  },
  "rename a Room": {
    async press(page, { room }) {
      await roomMenu(page, room.name, "Rename");
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(`New ${room.name}`);
      await page.keyboard.press("Enter");
    },
    there: (page, { room }) => roomOf(page, `New ${room.name}`).isVisible(),
  },
  "make a Room": {
    owner: true,
    async press(page) {
      await page.locator("header").getByRole("button", { name: "New", exact: true }).click();
      await page.getByRole("menuitem", { name: "New Room" }).click();
      const dialog = page.getByRole("dialog", { name: "New Room" });
      await dialog.getByRole("textbox").fill("Attic");
      await dialog.getByRole("button", { name: "Create Room" }).click();
    },
    there: (page) => roomOf(page, "Attic").isVisible(),
  },
  "make a folder": {
    owner: true,
    press: (page, { room }) => roomMenu(page, room.name, "New folder"),
    there: async (page, things) => (await gridOf(page, things).locator(".tile.folder").count()) > 0,
  },
  "move a folder to another Room": {
    owner: true,
    async press(page) {
      await folderMenu(page, "Move to…");
      // A key behind the name says that the passkey is asked.
      await page.getByRole("menuitem", { name: /^Attic/ }).click();
    },
    there: async (page) => (await roomOf(page, "Attic").locator(".tile.folder").count()) > 0,
  },
  "turn a folder into a Room": {
    owner: true,
    press: (page) => folderMenu(page, "Turn into Room"),
    there: (page) => roomOf(page, "New folder").isVisible(),
  },
  "delete a Room": {
    owner: true,
    press: (page) => roomMenu(page, "Attic", /^Delete room/),
    there: async (page) => (await roomOf(page, "Attic").count()) === 0,
  },
  "name a card": {
    async press(page, { card }) {
      await open(page, card);
      await page.locator(`input[value="${card.name}"]`).fill(`Old ${card.name}`);
      await page.getByRole("button", { name: "Save", exact: true }).first().click();
    },
    there: async (page, { card }) => (await texts(page, "[data-card]")).includes(`Old ${card.name}`),
  },
  "share a card": {
    async press(page, { guest, approvers }) {
      await page.getByRole("button", { name: "Share", exact: true }).last().click();
      const who = page.getByRole("group", { name: "Who", exact: true });
      const search = who.getByRole("searchbox");
      if ((await search.count()) > 0) await search.fill(guest);
      await who
        .getByRole("button", { name: new RegExp(`^${guest}`) })
        .first()
        .click();
      await page.getByRole("button", { name: /^VIEW/ }).last().click();
      const asks = page.getByRole("group", { name: "Who has to approve" });
      for (const name of approvers) await asks.getByRole("button", { name, exact: true }).click();
      await page.getByRole("button", { name: /Review access/ }).click();
      await page.getByRole("button", { name: "Confirm changes" }).click();
    },
    async there(page, { tile, guest }) {
      await open(page, tile);
      return (await texts(page, ".tier button")).some(
        (text) => text.startsWith(guest) && !text.includes("via"),
      );
    },
  },
  "end a share": {
    owner: true,
    async press(page, { tile, guest }) {
      await open(page, tile);
      await page.locator(".tier button").filter({ hasText: guest }).first().click();
      await page.getByRole("button", { name: "Review removal" }).click();
      await page.getByRole("button", { name: "Confirm changes" }).click();
    },
    async there(page, { tile, guest }) {
      await open(page, tile);
      await page.locator(".tier button").first().waitFor();
      return !(await texts(page, ".tier button")).some((text) => text.startsWith(guest));
    },
  },
  "share with a new address": {
    once: true,
    async press(page, { tile, stranger }) {
      await open(page, tile);
      await page.getByRole("button", { name: "Share", exact: true }).last().click();
      const who = page.getByRole("group", { name: "Who", exact: true });
      await who.getByRole("searchbox").fill(stranger);
      await who.getByRole("button").filter({ hasText: stranger }).first().click();
      await page.getByRole("button", { name: /^VIEW/ }).last().click();
      await page.getByRole("button", { name: /Review access/ }).click();
      await page
        .getByRole("button", { name: /^(Share|Request approval)$/ })
        .last()
        .click();
    },
    // The text to send to them, without another press.
    there: async (page, { stranger }) =>
      (await page.getByRole("button", { name: "Copy message" }).isVisible()) &&
      (await texts(page, ".share-message")).some((text) => text.includes(stranger)),
  },
  "drop a page": {
    async press(page, things) {
      const files = await page.evaluateHandle((name) => {
        // The types of the Worker have none.
        const data = new (globalThis as unknown as { DataTransfer: new () => any }).DataTransfer();
        data.items.add(new File(["<h1>Hello</h1>"], `${name}.html`, { type: "text/html" }));
        return data;
      }, things.page);
      const grid = gridOf(page, things);
      const { x, y, width, height } = (await grid.boundingBox())!;
      const at = { clientX: x + width - 40, clientY: y + height - 40, dataTransfer: files };
      for (const event of ["dragenter", "dragover", "drop"]) await grid.dispatchEvent(event, at);
      await page.getByRole("button", { name: "Deploy Site" }).click();
    },
    there: async (page, things) => (await texts(page, "[data-card]")).includes(things.page),
  },
  "give a card an icon": {
    owner: true,
    async press(page, { bell }) {
      await open(page, bell);
      await page.getByRole("button", { name: "Change icon" }).click();
      const dialog = page.getByRole("dialog", { name: "Card icon" });
      await dialog.getByRole("button", { name: "Custom" }).click();
      const buffer = Buffer.from(DOT, "base64");
      await dialog
        .locator('input[type="file"]')
        .setInputFiles({ name: "dot.png", mimeType: "image/png", buffer });
      await dialog.getByRole("button", { name: "Save icon" }).click();
    },
    there: async (page, { bell }) => (await tileOf(page, bell).locator("img").count()) > 0,
  },
  "delete a card with an Action, and Undo": {
    owner: true,
    async press(page, { bell }) {
      // The panel of a card can lie over its tile.
      await tileOf(page, bell).dispatchEvent("contextmenu", { bubbles: true, clientX: 300, clientY: 300 });
      await page.getByRole("menuitem", { name: /^Delete card/ }).click();
      await tileOf(page, bell).waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Undo", exact: true }).last().click();
    },
    async there(page, { bell }) {
      if ((await tileOf(page, bell).count()) === 0) return false;
      if (!(await undone(page, bell))) return false;
      await open(page, bell);
      const actions = page.getByRole("region", { name: "Actions" });
      return (await actions.getByText("Ring the bell").count()) > 0;
    },
  },
  "set a secret and a value": {
    owner: true,
    async press(page, { card }) {
      const form = (await keys(page, renamed(card))).getByRole("form", { name: "Add a key" });
      for (const [key, secret] of [
        ["TOKEN", true],
        ["COLOR", false],
      ] as const) {
        await form.getByLabel("Key", { exact: true }).fill(key);
        await form.getByLabel("Value").fill("green");
        await form.getByLabel("Secret").setChecked(secret);
        await form.getByRole("button", { name: "Add key" }).click();
        await page.locator(`.store li[aria-label="${key}"]`).waitFor();
      }
    },
    there: async (page, { card }) => {
      const all = (await (await keys(page, renamed(card))).innerText()).replace(/\s+/g, " ");
      return all.includes("TOKEN") && all.includes("COLOR") && all.includes("green");
    },
  },
  "give previews no keys": {
    owner: true,
    press: async (page, { card }) => (await keys(page, renamed(card))).getByText("Allow in previews").click(),
    async there(page, { card }) {
      await open(page, renamed(card));
      return (await capabilities(page).innerText()).includes("Previews get no keys");
    },
  },
  "delete a secret and a value": {
    owner: true,
    async press(page) {
      for (const key of ["TOKEN", "COLOR"]) {
        const row = page.locator(`.store li[aria-label="${key}"]`);
        await row.getByRole("button", { name: "Edit" }).click();
        await row.getByRole("button", { name: "Delete key" }).click();
        await page.waitForTimeout(400);
        const sure = page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true });
        if ((await sure.count()) > 0) await sure.click();
        await row.waitFor({ state: "detached" });
      }
    },
    there: async (page, { card }) => {
      await (await keys(page, renamed(card))).getByRole("button", { name: "Add key" }).waitFor();
      await page.waitForTimeout(300);
      return (
        (await page.locator('.store li[aria-label="TOKEN"], .store li[aria-label="COLOR"]').count()) === 0
      );
    },
  },
  "remove a capability": {
    owner: true,
    async press(page) {
      await capabilities(page)
        .getByRole("button", { name: /^Remove/ })
        .click();
      const sure = page.getByRole("dialog", { name: /^Remove / });
      await sure.getByRole("button", { name: "Remove", exact: true }).click();
    },
    async there(page, { card }) {
      await open(page, renamed(card));
      return (await capabilities(page).innerText()).includes("A plain card");
    },
  },
  "add a person": {
    owner: true,
    async press(page) {
      await page.getByRole("button", { name: "+ Add member" }).click();
      await page.getByRole("button", { name: /^Person/ }).click();
      await page.getByPlaceholder("alex@example.com").fill("ada@example.net");
      await page.getByPlaceholder("alex", { exact: true }).fill("Ada");
      await page.getByRole("button", { name: "Just create" }).click();
    },
    async there(page) {
      await members(page);
      return (await ada(page).count()) > 0;
    },
  },
  "delete a person": {
    owner: true,
    async press(page) {
      await ada(page).click();
      await page.getByRole("button", { name: "Delete member…" }).click();
      await page
        .getByRole("dialog")
        .last()
        .getByRole("button", { name: /^(Delete|Remove)/ })
        .last()
        .click();
    },
    async there(page) {
      await members(page);
      return (await ada(page).count()) === 0;
    },
  },
  "keep History for another time": {
    owner: true,
    async press(page) {
      await page.getByRole("button", { name: "Change…" }).click();
      await page.getByLabel("Days for changes and requests").fill("91");
      await page.getByRole("button", { name: "Save", exact: true }).last().click();
    },
    there: async (page) => (await (await settings(page)).getByText("Keeps History for 91 days").count()) > 0,
  },
  "turn connected apps off": {
    owner: true,
    async press(page) {
      await page.getByRole("button", { name: "Turn off…" }).click();
      await page.getByRole("button", { name: "Yes, turn off" }).click();
    },
    there: async (page) => (await settings(page)).getByRole("button", { name: /^Turn on/ }).isVisible(),
  },
  "turn connected apps on": {
    owner: true,
    press: (page) => page.getByRole("button", { name: /^Turn on/ }).click(),
    there: async (page) => (await settings(page)).getByRole("button", { name: "Turn off…" }).isVisible(),
  },
  "mute a kind of notification": {
    owner: true,
    press: (page) => page.getByRole("button", { name: "Mute" }).first().click(),
    there: async (page) => (await settings(page)).getByText("Muted").first().isVisible(),
  },
  "say which plan Cloudflare has": {
    owner: true,
    press: (page) => planOf(page).click(),
    async there(page) {
      const health = page.getByRole("button", { name: "Health", exact: true }).first();
      if (!(await planOf(page).isVisible())) await health.click();
      await planOf(page).waitFor();
      return (await planOf(page).getAttribute("aria-pressed")) === "true";
    },
  },
  "set a schedule": {
    owner: true,
    async press(page) {
      await page.getByRole("button", { name: "+ Add capability" }).click();
      await page.getByText("Run a new action on a UTC schedule.").click();
      await page.getByLabel("Action name").fill(ACTION);
      await page.getByLabel("Command", { exact: true }).fill("df -h");
      await page.getByRole("button", { name: "Schedule action" }).click();
      // It goes on by itself for good, so its person reads what it may do before their passkey counts for it.
      // The request stands in the corner of the map, below this dialog.
      await page.getByText("See the request").waitFor();
      await page
        .getByRole("dialog", { name: "Schedule an action" })
        .getByText("Close", { exact: true })
        .click();
      await saysYes(page, "Verify");
    },
    async there(page, { machine }) {
      await open(page, machine);
      const row = page.getByRole("region", { name: "Actions" }).getByRole("listitem", { name: ACTION });
      return (await row.count()) > 0 && (await row.first().innerText()).includes("0 3 * * *");
    },
  },
  "run an Action": {
    owner: true,
    press: (page) =>
      page
        .getByRole("region", { name: "Actions" })
        .getByRole("button", { name: new RegExp(`^${ACTION}`) })
        .click(),
    async there(page, { machine }) {
      await open(page, machine);
      const jobs = page.getByRole("region", { name: "Deploys / Jobs" });
      // A run by a press has the name of the Action in it, and one by itself has the title.
      const name = new RegExp(ACTION.replaceAll(" ", "."), "i");
      return (await jobs.getByRole("listitem", { name }).count()) > 0;
    },
  },
  "change the settings of a machine": {
    owner: true,
    async press(page, { machine }) {
      for (const each of SETTINGS) {
        await settingOf(page, machine, each).click();
        await page.waitForTimeout(300);
      }
    },
    async there(page, { machine }) {
      await open(page, machine);
      const on = await Promise.all(
        SETTINGS.map((each) => settingOf(page, machine, each).getAttribute("aria-pressed")),
      );
      return on.every((each) => each === "true");
    },
  },
  Pause: {
    owner: true,
    async press(page) {
      await page.locator("header").getByRole("button", { name: "Menu", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Pause/ }).click();
      await page
        .getByRole("dialog")
        .last()
        .getByRole("button", { name: /^Pause/ })
        .last()
        .click();
    },
    there: paused,
  },
  Resume: {
    owner: true,
    async press(page) {
      await page
        .getByRole("button", { name: /Resume/ })
        .first()
        .click();
      await page.waitForTimeout(300);
      const sure = page.getByRole("dialog").getByRole("button", { name: /Resume/ });
      if ((await sure.count()) > 0) await sure.last().click();
    },
    there: async (page) => !(await paused(page)),
  },
  "put a card in a new Room": {
    owner: true,
    async press(page, { tile }) {
      await open(page, tile);
      await page.getByRole("button", { name: "⇪ New Room" }).click();
      await page.getByRole("button", { name: "Confirm", exact: true }).click();
    },
    there: async (page, things) => {
      await tileOf(page, things.tile).waitFor();
      return (await gridOf(page, things).locator(`[data-card="${things.tile.id}"]`).count()) === 0;
    },
  },
  "change how long a verification counts": {
    owner: true,
    ending: true,
    async press(page) {
      const panel = await settings(page);
      await panel.getByRole("button", { name: "9 hours" }).click();
      await panel.getByRole("button", { name: "Review settings" }).click();
      await panel.getByRole("button", { name: "Confirm changes" }).click();
    },
    there: async (page) =>
      (await (
        await settings(page)
      )
        .getByRole("button", { name: "9 hours", exact: true })
        .getAttribute("aria-pressed")) === "true",
  },
};
/** The card that "name a card" renamed before. */
const renamed = ({ id, name }: Named): Named => ({ id, name: `Old ${name}` });
const SETTINGS = ["Build cache", "Loopback mesh", "Local network"] as const;
const settingOf = (page: Page, { name }: Named, setting: (typeof SETTINGS)[number]) =>
  page
    .getByRole("group", { name: `${setting} of ${name}` })
    .getByRole("button", { name: "Off", exact: true });

const PAGES = join(import.meta.dirname, "../../../ui/src");
/** Why no row makes a change that the pages name. Each operation stands under one reason. */
const NO_ROW: Readonly<Record<string, string>> = {
  "needs a running app":
    "backup.restore backup.run card.set_place cf-app.deploy cf-app.teardown compose.remove compose.restart compose.rollback deploy.redeploy deploy.start jobs.stop place.update stores.set_bindings",
  "ends with the page":
    "card.look card.look_end exec.forward exec.ssh exec.ssh_key jobs.attach ports.connect",
  "needs the real Cloudflare or GitHub":
    "deploy.ask_again domains.add domains.remove github.link_repo github.rerun_on_allow localhost.share ports.set storage.create_bucket storage.test",
  "needs an Active Site with data":
    "site.block_visitor site.configure site.go_back site.import site.kv_set site.remove site.replay site.rows_mutate site.unblock_visitor site.undo_go_back",
  "another program asks first":
    "client.disconnect client.grant client.propose client.revoke machine.join oauth.deny oauth.disconnect oauth.grant",
  "copies of kitshn, which it also makes by itself":
    "copies.keep_on copies.list copies.make copies.read copies.recovery_key",
  "shows something once": "actions.webhook_token device.invite secrets.inject",
  "needs something that waits or failed":
    "ask.cancel deliveries.cancel deliveries.replay device.revoke release.cancel release.revise subscriptions.delete subscriptions.end subscriptions.update",
  "only a name in a text":
    "action.run card.set_tags deploy.ensure_card deploy.preview_ensure exec.run subscriptions.create",
};
/** What the pages can send and no row sent, and each reason of `NO_ROW` that is not true any more. */
export function unpressed(sent: ReadonlySet<string>): string[] {
  const code = globSync("**/*.{ts,tsx}", { cwd: PAGES })
    .filter((file) => !/\.test\.|demo|fixture/.test(file))
    .map((file) => readFileSync(join(PAGES, file), "utf8").replaceAll(/^\s*(\/\/|\/?\*).*$/gm, ""))
    .join("\n");
  const reasons = new Set(Object.values(NO_ROW).flatMap((each) => each.split(" ")));
  // A row can also open what ends with the page, such as the output of a Job that still runs.
  const ends = NO_ROW["ends with the page"]!.split(" ");
  const named = [...builtinOperations].filter(
    (op) => !readOperations.has(op) && !ONLY_LOOKS.has(op) && code.includes(`"${op}"`),
  );
  return [
    ...named
      .filter((op) => !sent.has(op) && !reasons.has(op))
      .map((op) => `${op}: no row sends it. Add one to CHANGES, or say in NO_ROW why not.`),
    ...[...reasons]
      .filter((op) => sent.has(op) && !ends.includes(op))
      .map((op) => `${op}: a row sends it, so NO_ROW is wrong.`),
    ...[...reasons]
      .filter((op) => !named.includes(op))
      .map((op) => `${op}: the pages do not name it any more, so it goes from NO_ROW.`),
  ];
}

/** Makes each change and answers what did not stay. `approve`: the others say yes to what this person asks. */
export async function lost(
  page: Page,
  url: string,
  things: Things,
  {
    sent,
    approve,
    only,
    ending = false,
  }: {
    /** Gets the name of each operation that the page sends. */
    readonly sent: Set<string>;
    readonly approve?: () => Promise<unknown>;
    readonly only?: string;
    /** Only the changes that end every login, or only the others. */
    readonly ending?: boolean;
  },
): Promise<string[]> {
  const problems: string[] = [];
  page.setDefaultTimeout(8000);
  page.on("request", (request) => {
    const op = /^\/op\/(?:passkey\/)?([^/]+)$/.exec(new URL(request.url()).pathname)?.[1];
    if (op) sent.add(op);
  });
  /** What kitshn said no to, because a page does not show each no. */
  let noes: Promise<string>[] = [];
  page.on("response", (answer) => {
    const { pathname } = new URL(answer.url());
    if (!pathname.startsWith("/op/") || answer.ok()) return;
    const text = answer.text().catch(() => "");
    noes.push(text.then((body) => `${pathname} ${answer.status()} ${body.slice(0, 300)}`));
  });
  const load = async () => {
    await page.goto(url);
    await gridOf(page, things).waitFor();
  };
  for (const [name, { press, there, once, owner, ending: ends = false }] of Object.entries(CHANGES)) {
    if (ends !== ending || (approve && owner) || (only && !name.includes(only))) continue;
    const shows = async () => {
      for (const end = Date.now() + 10_000; Date.now() < end; await page.waitForTimeout(100))
        if (await there(page, things)) return true;
      return false;
    };
    const says = () => page.locator("[role=status]:visible, [role=alert]:visible").allInnerTexts();
    let said: string[] = [];
    noes = [];
    const at = Date.now();
    try {
      await load();
      await page.waitForTimeout(300);
      if (await there(page, things)) throw new Error("it is there before anybody did it");
      await press(page, things);
      if (approve) {
        // A no goes away again before the others give up looking for a request.
        await page.waitForTimeout(500);
        said = await says();
        await approve();
      }
      if (!(await shows())) throw new Error("the page does not show it");
      if (!once) {
        await page.waitForTimeout(700);
        await load();
        if (!(await shows())) throw new Error("it is gone after a reload");
      }
      console.log(`${name}: ${Date.now() - at} ms`);
    } catch (error) {
      said = [...new Set([...said, ...(await says())])];
      problems.push(
        `${name}: ${String(error).split("\n").slice(0, 4).join(" ")} The page says: ${said.join(" / ")} kitshn says: ${(await Promise.all(noes)).join(" / ")}`,
      );
    }
  }
  return problems;
}

/**
 * A browser for the pages of this kitshn, with Access in front of it as Cloudflare has it: each person has their login,
 * and the address of the passkey gives the one after a passkey.
 */
export async function openPages(cloudflare: LocalCloudflare) {
  const logins = new Map<string, Promise<string>>();
  /** It signs one second ahead, and kitshn takes no login before its time. */
  const signIn = async (email: string, audience: string) => {
    const login = await cloudflare.login({ email }, cloudflare.variable(audience)!);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    return login;
  };
  const loginOf = (email: string, audience: string) => {
    const key = `${email} ${audience}`;
    if (!logins.has(key)) logins.set(key, signIn(email, audience));
    return logins.get(key)!;
  };
  const { server } = door(
    async () => Number((await cloudflare.address()).port),
    async ({ headers, url }) => {
      const email = /(?:^|; )person=([^;]+)/.exec(headers.cookie ?? "")?.[1];
      const audience = url!.startsWith("/op/passkey/") ? "ACCESS_PASSKEY_AUD" : "ACCESS_ADMIN_AUD";
      return {
        ...headers,
        ...(email && { "cf-access-jwt-assertion": await loginOf(email, audience) }),
        "x-forwarded-proto": "https",
        "mf-original-url": `https://${headers.host}${url}`,
      };
    },
    secureServer(),
  );
  const port = await listen(server);
  const browser = await chromium.launch({
    args: [`--host-resolver-rules=MAP *.localhost 127.0.0.1:${port}`],
  });
  return {
    async as(email: string, url: string) {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1600, height: 1000 },
      });
      await context.addCookies([{ name: "person", value: email, url }]);
      return context.newPage();
    },
    async close() {
      await browser.close();
      server.close();
    },
  };
}
