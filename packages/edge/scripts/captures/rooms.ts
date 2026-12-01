// Rooms main screen (K-501, K-509, K-517, K-518, K-528): desktop light/dark, Access Matrix popover, Who drawer, Stack window, and phone snap.
import { DESKTOP, PHONE, type Scenario } from "../capture-views.ts";

export default {
  views: [DESKTOP, PHONE],
  run: async ({ page, view, shot }) => {
    await page.locator(".lroom").first().waitFor({ state: "attached", timeout: 60_000 });
    await page.waitForTimeout(300);

    if (view.name === "desktop") {
      // Dismiss the initial right-hand panel on desktop so the full Rooms canvas is unobstructed.
      const closeBtn = page.locator(".overlay-panel button[aria-label='Close']");
      if (await closeBtn.isVisible()) await closeBtn.click();
      await page.waitForTimeout(250);
      await shot("rooms-overview");

      // Open the collapsible Who drawer and highlight owner@example.com.
      await page.locator(".who-fab").click();
      await page.locator(".pier").waitFor();
      await page.locator(".pier .dk", { hasText: "owner@example.com" }).click();
      await page.waitForTimeout(250);
      await shot("who-highlight");
      await page.locator(".pier button", { hasText: "Clear" }).click();
      await page.locator(".pier button[aria-label='Collapse Who drawer']").click();

      // Open the Access Matrix popover on the Owner room.
      const ownerRoom = page.locator(".lroom", { hasText: "Owner" }).first();
      await ownerRoom.hover({ position: { x: 120, y: 12 } });
      await page.waitForTimeout(150);
      await ownerRoom.locator("[data-act='roomsock']").click();
      await page.locator(".sk-matrix").waitFor();
      await page.waitForTimeout(200);
      await shot("access-matrix");
      await page.keyboard.press("Escape");

      // Open the riffle Stack mini-canvas window.
      await page.locator(".lf").first().click();
      await page.locator(".fpop").waitFor();
      await page.waitForTimeout(200);
      await shot("stack-window");
    } else {
      await shot("mobile-overview");
      // Tap Focus on the Owner room to verify top-aligned room snap + bottom room pager (K-528).
      const ownerRoom = page.locator(".lroom", { hasText: "Owner" }).first();
      await ownerRoom.locator("button[aria-label='Focus Owner']").click({ force: true });
      await page.locator(".mob-snapbar").waitFor();
      await page.waitForTimeout(350);
      await shot("mobile-snapped");
    }
  },
} satisfies Scenario;
