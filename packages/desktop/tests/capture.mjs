import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";

// Intercept the packaged UI entirely in memory. No service or desktop credentials.
const out = process.argv[2] ?? "dist/evidence";
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const colorScheme of ["light", "dark"]) {
    const page = await browser.newPage({ colorScheme, viewport: { width: 440, height: 620 } });
    const failures = [];
    page.on("pageerror", (e) => failures.push(e.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://desktop.invalid") {
        failures.push(url.origin);
        return route.abort();
      }
      return route.fulfill({ path: resolve("dist", url.pathname.slice(1) || "index.html") });
    });
    await page.addInitScript(() => {
      const people = (location.search === "?single" ? ["studio"] : ["studio", "home"]).map(
        (installation, i) => ({
          installation,
          id: installation,
          email: i ? "sam@example.org" : "lee@example.org",
          origin: "https://" + installation + ".example.org",
          member: "demo",
          version: "1",
          fingerprint: null,
          expiresAt: Date.now() + 7200000,
        }),
      );
      window.sent = 0;
      const deadline = Date.now() + 180000;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };

      window.mode = "pending";
      window.__TAURI_INTERNALS__ = {
        transformCallback: (fn) => fn,
        invoke: async (cmd, args) => {
          if (cmd === "accounts") return [people, 0];
          if (cmd === "plugin:event|listen" || cmd === "plugin:event|unlisten") return 1;
          if (cmd === "notify") {
            window.sent++;
            return;
          }
          if (cmd === "temporary") {
            const { action } = args.body;
            if (action === "list")
              return {
                revision: "one",
                writable: true,
                grants: [{ id: "t", label: "Alex · Garden · edit", expiresAt: deadline }],
                suggestions: [
                  { id: "offer", label: "Lee · Garden · card.set_tags", count: 3, expiresAt: deadline },
                ],
              };
            if (action === "review")
              return { effects: ["Grant Lee permission to edit tags on Garden."], binding: "reviewed" };
            throw new Error(action);
          }
          if (cmd === "act") {
            (window.acts ??= []).push(args.action.type);
            if (window.slow) await new Promise((resolve) => (window.waiting ??= []).push(resolve));
            const account = people.find((a) => a.id === args.id);
            if (args.action.type === "signOut") {
              window.mode = "logout";
              throw "Sign-out is pending.";
            }
            if (window.mode === "logout" && account.id === "studio") return null;
            if (window.mode === "offline" && account.id === "studio") throw "Cannot reach Kitshn.";
            if (args.action.type === "disown") {
              if (window.refuse) throw "This request comes from the login that you use now.";
              window.mode = "resolved";
              window.notice = "Chrome on a Mac is signed out, and the request is closed.";
            }
            if (args.action.type === "respond") {
              window.response = args.action;
              window.mode = "resolved";
            }
            const verify = window.mode === "verify";
            const long = window.mode === "long";
            return {
              account,
              ...(window.notice && { notice: window.notice }),
              bound: "device",
              requests:
                account.id === "studio" && (window.mode === "pending" || verify || long)
                  ? [
                      {
                        installation: "studio",
                        caller: verify ? "Lee" : "Alex",
                        originDevice: verify ? "Chrome on a Mac" : null,
                        ...(verify && {
                          login: { since: deadline - 5400000, current: false, shared: false },
                        }),
                        id: "abc",
                        text: "Publish the garden notes",
                        state: "pending",
                        expiresAt: deadline,
                        op: "Publish",
                        target: "Garden notes",
                        effects: long
                          ? Array.from(
                              { length: 24 },
                              (_, i) => "Delete page " + (i + 1) + " of the garden notes.",
                            )
                          : ["Replace the public site with revision 18ab92."],
                        // The long one comes from a Worker that does not say what each line means.
                        ...(!long && {
                          decision: {
                            headline: null,
                            lines: [
                              { text: "Replace the public site with revision 18ab92.", kind: "change" },
                            ],
                            undo: "history",
                            access: "none",
                          },
                        }),
                        rows: [
                          {
                            id: "owner",
                            kind: verify ? "verification" : "approval",
                            label: verify
                              ? "Verify once on this trusted device"
                              : "One approval from Maintainers",
                            nonce: "demo",
                            validUntil: null,
                            actions: verify ? ["verify"] : ["approve", "deny"],
                            answered: false,
                          },
                        ],
                      },
                    ]
                  : [],
              sessions: [
                { id: "s", label: "Phone", expiresAt: deadline, shared: true },
                {
                  id: "c",
                  label: "Chrome on a Mac",
                  expiresAt: deadline,
                  shared: false,
                  sites: true,
                  ports: [
                    { name: "Dev server", card: "dev", until: null },
                    { name: "Game server", card: "game", ip: "203.0.113.7", until: deadline },
                  ],
                },
              ],
              devices: [
                { id: "device", label: "native", expiresAt: null, shared: false },
                { id: "Zq3xW9ab_more", label: "browser", expiresAt: null, shared: false },
              ],
            };
          }
          throw new Error(cmd);
        },
      };
    });
    await page.goto("https://desktop.invalid/?single");
    await page.getByText("Approve once").waitFor();
    assert.equal(await page.locator(".initial").isVisible(), false);
    await page.screenshot({ path: out + "/single-" + colorScheme + ".png" });
    await page.goto("https://desktop.invalid/");
    const first = page.getByRole("region", { name: "lee@example.org" });
    await first.getByRole("heading", { name: "Change Garden notes" }).waitFor();
    await page.getByText("All caught up.").waitFor();
    await first.getByRole("button", { name: "Close", exact: true }).click();
    await page.screenshot({ path: out + "/inbox-" + colorScheme + ".png", fullPage: false });
    await first.getByRole("button", { name: "Review", exact: true }).click();
    const approve = first.getByRole("button", { name: "Approve once" });
    await approve.waitFor();
    // Both answers, and the account they are for, share the first screen.
    const shown = async (button) => {
      const box = await button.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= 620, JSON.stringify(box));
    };
    await page.waitForFunction(() => document.querySelector(".identity").getBoundingClientRect().top >= 0);
    await shown(approve);
    await shown(first.getByRole("button", { name: "Deny" }));
    await shown(first.getByText("lee@example.org").first());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 440);
    await page.screenshot({ path: out + "/prompt-" + colorScheme + ".png", fullPage: false });
    await page.evaluate(() => {
      window.mode = "resolved";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByText("All caught up.").waitFor();
    assert.equal(await approve.count(), 0);
    await page.evaluate(() => {
      window.mode = "verify";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByRole("button", { name: "Review", exact: true }).click();
    await shown(first.getByRole("button", { name: "Verify", exact: true }));
    await page.screenshot({ path: out + "/verification-" + colorScheme + ".png", fullPage: false });
    await first.getByRole("button", { name: "This wasn’t me" }).click();
    await shown(first.getByRole("button", { name: "Sign it out" }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 440);
    await page.screenshot({ path: out + "/disown-" + colorScheme + ".png", fullPage: false });
    // A tap during a refresh waits for its turn, and the review stays until kitshn answers.
    await page.evaluate(() => {
      window.slow = true;
      window.acts = [];
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByRole("button", { name: "Sign it out" }).click();
    assert.equal(await page.evaluate(() => window.acts.includes("disown")), false);
    assert.ok(await first.getByRole("group", { name: "This wasn’t me" }).isVisible());
    await page.evaluate(() => {
      window.slow = false;
      for (const release of window.waiting) release();
    });
    await first.getByText("Chrome on a Mac is signed out, and the request is closed.").waitFor();
    assert.ok(await page.evaluate(() => window.acts.includes("disown")));
    // The next refresh keeps what happened on the screen, also with a linked device.
    await page.evaluate(() => {
      window.notice = undefined;
      window.dispatchEvent(new Event("focus"));
    });
    await page.waitForTimeout(200);
    assert.ok(await first.getByText("Chrome on a Mac is signed out, and the request is closed.").isVisible());
    await page.evaluate(() => {
      window.notice = undefined;
      window.mode = "verify";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByRole("button", { name: "Review", exact: true }).click();
    await first.getByRole("button", { name: "Verify", exact: true }).click();
    await first.getByText("All caught up.").waitFor();
    assert.equal(await page.evaluate(() => window.response.response.action), "verify");
    await page.evaluate(() => {
      window.mode = "pending";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByText("Publish the garden notes").first().waitFor();
    // More than the window holds: Approve waits until all of it was on screen.
    await page.evaluate(() => {
      window.mode = "long";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByRole("button", { name: "Review", exact: true }).click();
    await first.getByText("Read them all to approve.").waitFor();
    await shown(approve);
    await shown(first.getByRole("button", { name: "Deny" }));
    await page.screenshot({ path: out + "/long-" + colorScheme + ".png" });
    await page.waitForTimeout(700);
    assert.ok(await approve.isDisabled());
    const readOn = first.getByRole("button", { name: "Read on" });
    while (await readOn.isVisible()) await readOn.click({ timeout: 1000 }).catch(() => {});
    await approve.click({ trial: true });
    assert.ok(await first.getByText("Delete page 24 of the garden notes.").isVisible());
    await page.evaluate(() => {
      window.mode = "pending";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByText("Publish the garden notes").first().waitFor();
    await first.getByRole("button", { name: "Manage access" }).click();
    await page.screenshot({ path: out + "/manage-" + colorScheme + ".png" });
    // It asks once, says what ends and what goes on, and does nothing until the person confirms.
    const devices = first.getByText("Devices and sessions");
    await devices.click();
    const acted = () => page.evaluate(() => window.acts?.includes("revoke") ?? false);
    await first.getByRole("button", { name: "Revoke Phone" }).click();
    const question = first.getByRole("group", { name: "Revoke Phone" });
    await question.getByText(/^This also closes what it has open/).waitFor();
    await question.getByText(/This signs you out here too/).waitFor();
    assert.equal(await acted(), false);
    await page.screenshot({ path: out + "/revoke-" + colorScheme + ".png" });
    await question.getByRole("button", { name: "Keep it" }).click();
    assert.equal(await acted(), false);
    await first.getByRole("button", { name: "Revoke Phone" }).click();
    await question.getByRole("button", { name: "Sign it out" }).click();
    await question.waitFor({ state: "detached" });
    assert.equal(await acted(), true);
    // What stays open is named, and the device of this login says that the person is signed out here.
    await first.getByRole("button", { name: "Revoke Chrome on a Mac" }).click();
    const chrome = first.getByRole("group", { name: "Revoke Chrome on a Mac" });
    await chrome.getByText("Dev server stays open at its address until somebody stops it.").waitFor();
    await chrome.getByText(/^Game server stays open for 203\.0\.113\.7 until /).waitFor();
    await chrome.getByText("If that login signed in to a Site, it stays signed in there.").waitFor();
    await chrome.getByRole("button", { name: "Keep it" }).scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 440);
    await page.screenshot({ path: out + "/revoke-stays-" + colorScheme + ".png" });
    await chrome.getByRole("button", { name: "Keep it" }).click();
    await first.getByRole("button", { name: "Revoke Kitshn Desktop on this computer" }).click();
    const device = first.getByRole("group", { name: "Revoke Kitshn Desktop on this computer" });
    await device.getByText(/You are signed in with it, so you are signed out here\./).waitFor();
    await page.screenshot({ path: out + "/revoke-device-" + colorScheme + ".png" });
    await device.getByRole("button", { name: "Keep it" }).click();
    await devices.click();
    await first.getByText("Temporary access").click();
    await first.getByText("Alex · Garden · edit").waitFor();
    await page.setViewportSize({ width: 340, height: 620 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 340);
    await page.screenshot({ path: out + "/settings-" + colorScheme + ".png", fullPage: false });
    await first.getByText("Review temporary grant").click();
    await first.getByText("Grant access").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 340);
    await page.screenshot({ path: out + "/temporary-" + colorScheme + ".png", fullPage: false });
    await first.getByText("Cancel", { exact: true }).click();
    await page.evaluate(() => {
      window.mode = "offline";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByText("Cannot reach Kitshn.").waitFor();
    assert.equal(await page.getByText("Publish the garden notes").count(), 0);
    await page.getByText("All caught up.").waitFor();
    await page.evaluate(() => {
      window.mode = "resolved";
      window.dispatchEvent(new Event("online"));
    });
    await first.getByText("All caught up.").waitFor();
    assert.equal(await page.evaluate(() => window.sent), 1);
    await first.getByRole("button", { name: "Manage access" }).click();
    await first.getByText("Sign out").click();
    await first.getByText("Sign-out is pending.").waitFor();
    await first.getByText("Refresh").click();
    await first.waitFor({ state: "detached" });
    assert.deepEqual(failures, []);
    await page.close();
  }
} finally {
  await browser.close();
}
