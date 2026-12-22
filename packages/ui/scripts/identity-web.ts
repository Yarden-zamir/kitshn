// Run against a production build. No external server, Access login or hardware is needed.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const origin = "https://home.example";
const person = { kind: "person", origin, member: "sam", email: "sam@example.org", installation: "home" };
const browser = await chromium.launch();
try {
  for (const colorScheme of ["light", "dark"] as const) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const review = {
      id: "one",
      installation: "home",
      op: "Deploy",
      target: "Blog",
      text: "deploy blog",
      originDevice: "Laptop",
      caller: "Sam",
      state: "pending",
      effects: ["Replace the current site"],
      expiresAt: Date.now() + 120000,
      rows: [
        {
          id: "verify",
          kind: "verification",
          nonce: "row",
          label: "Verify this deployment once",
          actions: ["verify"],
          answered: false,
          validUntil: null,
        },
      ],
    };
    let enabled = false,
      loggedIn = false,
      complete = false,
      expired = false,
      keyId = "",
      nonce = "",
      responses = 0,
      logins = 0;
    const html = await readFile("dist/ask.html", "utf8");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await context.routeWebSocket(origin.replace("https", "wss") + "/api/identity/events", () => {});
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      if (path === "/ask/one")
        return route.fulfill({
          contentType: "text/html",
          body: enabled ? html.replace("<head>", '<head><meta name="kitshn-identity" content="1">') : html,
        });
      if (path.startsWith("/assets/")) return route.fulfill({ path: "dist" + path });
      if (path === "/op/passkey/start")
        return route.fulfill({
          contentType: "text/html",
          body: '<script>opener.postMessage({type:"kitshn:passkey-ready"},location.origin);window.close()</script>',
        });
      if (path === "/op/passkey/identity/ready") return route.fulfill({ json: { ready: true } });
      if (route.request().method() !== "POST") return route.abort();
      const body = route.request().postDataJSON();
      if (!enabled) errors.push("Disabled identity call");
      const login = { person, expiresAt: Date.now() + 600000 };
      switch (path) {
        case "/api/identity/refresh":
          return route.fulfill(loggedIn ? { json: login } : { status: 401 });
        case "/api/identity/capabilities":
          loggedIn = true;
          logins++;
          return route.fulfill({ json: login });
        case "/api/identity/inbox":
          return route.fulfill({
            json: {
              ...person,
              person,
              requests: complete ? [] : [review],
              devices: keyId ? [{ id: keyId, label: "browser", expiresAt: null }] : [],
              sessions: [],
              temporary: [],
              bound: null,
            },
          });
        case "/api/identity/challenge":
          if (body.response && body.code !== "ABCDef12") return route.fulfill({ status: 409 });
          nonce = randomBytes(32).toString("base64url");
          return route.fulfill({
            json: { nonce, purpose: body.purpose, expires: Date.now() + (expired ? -1 : 60000) },
          });
        case "/op/passkey/identity/enroll":
        case "/api/identity/respond": {
          const credential = body.credential;
          const data = JSON.parse(Buffer.from(credential.response.clientDataJSON, "base64url").toString());
          assert.equal(data.origin, origin);
          assert.equal(data.challenge, nonce);
          assert.equal(body.nonce, nonce);
          const id = createHash("sha256")
            .update(JSON.stringify(["browser", credential.id]))
            .digest("base64url");
          if (path.endsWith("enroll")) {
            assert.equal(data.type, "webauthn.create");
            keyId = id;
            return route.fulfill({ json: { keyId } });
          }
          responses++;
          assert.equal(data.type, "webauthn.get");
          assert.equal(id, keyId);
          assert.equal(body.purpose, "key:" + id);
          assert.equal(body.code, "ABCDef12");
          assert.deepEqual(body.response, {
            requestId: "one",
            rowId: "verify",
            nonce: "row",
            action: "verify",
          });
          complete = true;
          return route.fulfill({ json: { accepted: true } });
        }
        case "/api/identity/logout":
        case "/op/passkey/identity/logout":
          return route.fulfill({ json: { accepted: true } });
        default:
          errors.push("Unexpected path " + path);
          return route.abort();
      }
    });
    await page.goto(origin + "/ask/one?request=1");
    await page.getByText(/unavailable/).waitFor();
    enabled = true;
    await page.reload();
    const click = (name: string | RegExp) =>
      page.getByRole("button", { name, exact: typeof name === "string" }).click();
    // The controls of the account fold under its name, so an open request keeps the screen.
    const account = page.locator(".request-account > summary");
    await account.click();
    await click("Enroll a passkey");
    await page.getByText("Passkey enrolled.").waitFor();
    await account.click();
    await click("Verify");
    await click("Cancel");
    await page.getByText(/Response unconfirmed/).waitFor();
    for (const code of ["mismatch", "ABCDef12", "ABCDef12"]) {
      await click("Verify");
      await page.getByLabel("Request code").fill(code);
      if (process.env["KITSHN_CAPTURE_DIR"])
        await page.screenshot({
          path: process.env["KITSHN_CAPTURE_DIR"] + "/verify-" + colorScheme + ".png",
        });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await click(/Use browser passkey/);
      if (code === "mismatch" || expired) {
        await page.getByText(/Response unconfirmed/).waitFor();
        assert.equal(responses, 0);
        expired = !expired;
      }
    }
    await page.getByText(/no longer pending/).waitFor();
    assert.equal(responses, 1);
    assert.equal(logins, 1);
    await account.click();
    await click("Sign out of requests");
    await page.getByText("Signed out of requests.").waitFor();
    assert.deepEqual(errors, []);
    await context.close();
    console.log(colorScheme, "passed");
  }
} finally {
  await browser.close();
}
