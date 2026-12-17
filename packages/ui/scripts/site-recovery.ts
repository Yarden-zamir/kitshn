// Run with node scripts/site-recovery.ts in packages/ui. No installation or network needed.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { SDK_SOURCE } from "../../edge/src/v3/shared/site-sdk.ts";

const browser = await chromium.launch();
try {
  for (const scenario of ["save", "conflict", "external", "edit"]) {
    const page = await browser.newPage();
    const operations: string[] = [];
    let revision = "one";
    await page.route("**/*", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/_kitshn/sdk.js")
        return route.fulfill({ contentType: "text/javascript", body: SDK_SOURCE });
      if (path === "/_kitshn/me") return route.fulfill({ json: { saveScope: "editor" } });
      if (path === "/_kitshn/autosave/state") {
        operations.push("save");
        assert.deepEqual(request.postDataJSON(), { text: "keep this" });
        if (scenario === "edit") await page.locator("input").fill("changed again");
        return route.fulfill(
          scenario === "conflict"
            ? { status: 409, json: { error: { code: "conflict" } } }
            : { json: { version: 1 } },
        );
      }
      if (path !== "/") return route.fulfill({ status: 404 });
      const headers = { "x-kitshn-release": revision, "server-timing": `kitshn;desc="${revision}"` };
      if (request.method() === "HEAD") return route.fulfill({ headers });
      operations.push("load " + revision);
      return route.fulfill({
        contentType: "text/html",
        headers,
        body: `<input><button hidden>Update</button><output></output><script type=module>
        import kitshn from "/_kitshn/sdk.js";
        const draft=kitshn.state({debounceMs:60000});
        const input=document.querySelector("input"), button=document.querySelector("button");
        input.oninput=()=>draft.set({text:input.value}).catch(()=>{});
        const watch=kitshn.watchRelease(({from,to,update})=>{
          button.hidden=false;
          button.textContent=from+" to "+to;
          button.onclick=()=>update().catch(()=>document.querySelector("output").textContent="Kept open");
        },()=>${scenario !== "external"});
        await watch.check();
        input.placeholder="Ready";
      </script>`,
      });
    });
    await page.goto("https://board.example/");
    await page.getByPlaceholder("Ready").fill("keep this");
    revision = "two";
    await page.evaluate(() => {
      const script = document.createElement("script");
      script.src = "/gone.js";
      document.head.append(script);
    });
    await page.getByRole("button", { name: "one to two" }).click();
    if (scenario === "save") {
      await page.waitForFunction(() =>
        performance
          .getEntriesByType("navigation")
          .some((e) => (e as PerformanceNavigationTiming).serverTiming.some((t) => t.description === "two")),
      );
      assert.deepEqual(operations, ["load one", "save", "load two"]);
    } else {
      await page.getByText("Kept open").waitFor();
      assert.equal(
        await page.locator("input").inputValue(),
        scenario === "edit" ? "changed again" : "keep this",
      );
      assert.deepEqual(operations, ["load one", "save"]);
    }
    await page.close();
    console.log("Passed", scenario);
  }
} finally {
  await browser.close();
}
