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
            const account = people.find((a) => a.id === args.id);
            if (args.action.type === "signOut") {
              window.mode = "logout";
              throw "Sign-out is pending.";
            }
            if (window.mode === "logout" && account.id === "studio") return null;
            if (window.mode === "offline" && account.id === "studio") throw "Cannot reach Kitshn.";
            if (args.action.type === "respond") {
              window.response = args.action;
              window.mode = "resolved";
            }
            const verify = window.mode === "verify";
            return {
              account,
              bound: verify ? "device" : null,
              requests:
                account.id === "studio" && (window.mode === "pending" || verify)
                  ? [
                      {
                        installation: "studio",
                        caller: verify ? "Lee" : "Alex",
                        originDevice: "Laptop",
                        id: "abc",
                        text: "Publish the garden notes",
                        state: "pending",
                        expiresAt: deadline,
                        op: "Publish",
                        target: "Garden notes",
                        effects: ["Replace the public site with revision 18ab92."],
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
              sessions: [{ id: "s", label: "Phone" }],
              devices: [],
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
    await first.getByText("Publish the garden notes").waitFor();
    await page.getByText("All caught up.").waitFor();
    await first.getByRole("button", { name: "Close", exact: true }).click();
    await page.screenshot({ path: out + "/inbox-" + colorScheme + ".png", fullPage: false });
    await first.getByRole("button", { name: "Review", exact: true }).click();
    const approve = first.getByRole("button", { name: "Approve once" });
    await approve.waitFor();
    await page.waitForFunction(() => document.querySelector(".review")?.getBoundingClientRect().top < 260);
    const bounds = await approve.boundingBox();
    assert.ok(bounds && bounds.y + bounds.height <= 620);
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
    const code = first.getByLabel("Code from the requesting device");
    assert.ok(await first.getByRole("button", { name: "Verify", exact: true }).isDisabled());
    await code.fill("A101FE09");
    const verifyBounds = await first.getByRole("button", { name: "Verify", exact: true }).boundingBox();
    assert.ok(verifyBounds && verifyBounds.y + verifyBounds.height <= 620);
    await page.screenshot({ path: out + "/verification-" + colorScheme + ".png", fullPage: false });
    await first.getByRole("button", { name: "Verify", exact: true }).click();
    await first.getByText("All caught up.").waitFor();
    assert.equal(await page.evaluate(() => window.response.code), "a101fe09");
    assert.equal(await page.evaluate(() => "code" in window.response.response), false);
    await page.evaluate(() => {
      window.mode = "pending";
      window.dispatchEvent(new Event("focus"));
    });
    await first.getByText("Publish the garden notes").waitFor();
    await first.getByRole("button", { name: "Manage access" }).click();
    await page.screenshot({ path: out + "/manage-" + colorScheme + ".png" });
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
