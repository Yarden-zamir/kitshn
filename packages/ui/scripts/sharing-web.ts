// Production map with a synthetic HTTPS authority. No network, Access login or external device.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { onRoom, onCard, world, wire } from "../../core/src/testkit.ts";

const origin = "https://home.example";
const person = { kind: "person", origin, member: "alice", email: "alice@example.org", installation: "home" };
const html = await readFile("dist/index.html", "utf8");
const browser = await chromium.launch();
try {
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [390, 1360]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 940 },
        colorScheme,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(3500);
      const direct = wire("doc-view", onCard("doc"), "bob");
      const owner = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
      const state = {
        ...world([owner, direct]),
        admin: true,
        viewer: "alice",
        pendingAsksCount: 0,
        uiLayout: {},
        siteReleases: {},
        memberEdges: [],
        siteMeta: {},
        recipeNeeds: {},
        cardHealth: {},
        cardAlerts: {},
        pauseMode: "off",
      };
      const effects = ["Bob needs approval from Alice to view doc."];
      const request = {
        id: "parent",
        installation: "home",
        caller: "alice",
        originDevice: "Browser",
        op: "wire.set",
        target: "doc",
        text: "Change access to doc",
        effects,
        decision: {
          headline: effects[0]!,
          lines: effects.map((text) => ({ text, kind: "change" })),
          undo: "history",
          access: "none",
        },
        expiresAt: Date.now() + 600000,
        state: "pending",
        rows: [
          {
            id: "verify",
            kind: "verification",
            nonce: "one",
            label: "Verify this change",
            actions: ["verify"],
            answered: false,
            validUntil: null,
          },
        ],
      };
      let commits = 0,
        enabled = false,
        verified = false,
        identityCalls = 0;
      let pending: { proposal: { requestId: string; wires: unknown[] } } | null = null;
      let defaultAgeMs = 600000;
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await context.routeWebSocket("**/*", () => {});
      await context.route("**/*", async (route) => {
        const req = route.request(),
          url = new URL(req.url()),
          path = url.pathname;
        if (url.origin !== origin) return route.abort();
        if (path === "/")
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
        if (path === "/op/passkey/identity/respond") {
          assert.equal(req.postDataJSON().response.requestId, request.id);
          verified = true;
          return route.fulfill({ json: { accepted: true } });
        }
        if (path === "/api/state") {
          assert.equal(req.headers()["kitshn-identity"], enabled ? "1" : undefined);
          return route.fulfill({ json: state });
        }
        if (path.startsWith("/api/asks")) return route.fulfill({ json: { asks: [] } });
        if (path === "/op/state.access" && enabled) {
          assert.equal(req.headers()["kitshn-identity"], "1");
          assert.equal(req.postDataJSON().call, undefined);
        }
        if (path === "/op/state.access")
          return route.fulfill({
            json: {
              ok: true,
              data: {
                kind: "card",
                caller: "alice",
                partial: false,
                cardId: "doc",
                name: "doc",
                canInvite: true,
                canRemove: true,
                canEnroll: true,
                directWiresComplete: true,
                grants: [
                  { ...direct, wireId: direct.id, on: onCard("doc"), leafId: "bob", inherited: false },
                ],
                site: null,
                wires: [direct],
                inheritedWires: [owner],
              },
            },
          });
        if (path.startsWith("/api/identity/")) {
          identityCalls++;
          assert.equal(req.method(), "POST");
          const body = req.postDataJSON();
          switch (path.slice("/api/identity/".length)) {
            case "challenge":
              return route.fulfill({
                json: { nonce: "a".repeat(43), purpose: body.purpose, expires: Date.now() + 60000 },
              });
            case "refresh":
              return route.fulfill({ json: { person, expiresAt: Date.now() + 600000 } });
            case "sharing/snapshot":
              return route.fulfill({
                json: {
                  viewer: "alice",
                  revision: commits < 2 ? "r1" : commits === 2 ? "r2" : "r3",
                  manageTrust: true,
                  extendedWrites: true,
                  methods: [{ id: "trusted-device", assurance: "verified-time", actionBound: true }],
                  trust: { defaultAgeMs, providers: [] },
                  wires: commits >= 2 ? [owner, pending!.proposal.wires[0]] : state.wires,
                },
              });
            case "sharing/review":
              if (body.wires?.[0].requirements.length === 0) {
                const invite = body.wires[0];
                assert.equal(invite.who, "bob");
                assert.equal("asks" in invite || "needsPasskey" in invite, false);
                return route.fulfill({ status: 409, json: {} });
              }
              return route.fulfill({
                json: {
                  proposal: body,
                  effects: body.trust ? ["Change the default verification window."] : effects,
                  revisionProof: "revision",
                  reviewKey: "key",
                },
              });
            case "sharing/commit":
              commits++;
              if (body.proposal.trust) {
                assert.equal(body.proposal.revision, "r2");
                assert.equal(body.proposal.trust.defaultAgeMs, 3600000);
                defaultAgeMs = 3600000;
                return route.fulfill({ json: { state: "committed" } });
              }
              if (!pending) {
                pending = body;
                return route.abort();
              }
              assert.equal(verified, true);
              assert.deepEqual(body, pending);
              return route.fulfill({ json: { state: "committed" } });
            case "sharing/status":
              assert.ok(pending);
              assert.deepEqual(body, {
                requestId: pending.proposal.requestId,
              });
              return route.fulfill({ json: { state: "pending", parent: "parent" } });
            case "inbox":
              return route.fulfill({
                json: {
                  person,
                  ...person,
                  requests:
                    pending && commits === 1
                      ? [
                          verified
                            ? {
                                ...request,
                                state: "ready",
                                rows: request.rows.map((row) => ({
                                  ...row,
                                  actions: [],
                                  answered: true,
                                  nonce: null,
                                })),
                              }
                            : request,
                        ]
                      : [],
                  devices: [],
                  sessions: [],
                  temporary: [],
                  bound: null,
                },
              });
            default:
              errors.push(path);
          }
        }
        return route.fulfill({ status: 404 });
      });
      const capture = async (label: string) => {
        const dir = process.env["KITSHN_CAPTURE_DIR"];
        if (dir)
          await page.screenshot({ path: dir + "/map-" + width + "-" + colorScheme + "-" + label + ".png" });
        assert.equal(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth > innerWidth ||
              [...document.querySelectorAll(".matrix,.identity-stack,.panel-body")].some(
                (el) => el.scrollWidth > el.clientWidth + 1,
              ),
          ),
          false,
        );
      };
      const click = (name: string | RegExp) =>
        page.getByRole("button", { name, exact: typeof name === "string" }).click();
      const shareDoc = async () => {
        if (width === 390) {
          await click("Next room");
          await click("Next room");
          await page.getByText("3 / 3").waitFor();
        }
        await click("Actions for doc");
        await page.getByRole("menuitem", { name: "Share" }).click();
        await page.getByText("Who has access").waitFor();
      };
      try {
        await page.goto(origin);
        await shareDoc();
        assert.equal(identityCalls, 0);
        enabled = true;
        await page.reload();
        await shareDoc();
        await click("Invite someone");
        await click("bob");
        await click("Review access");
        await page.getByText(/Could not review this change/).waitFor();
        assert.equal(commits, 0);
        await page.reload();
        await shareDoc();
        await click(/^bob/);
        await click("+ Add requirement");
        await click("Approval by Member or set");
        await page.getByLabel("Find an approver").fill("alice");
        await click("alice");
        await capture("editor");
        await click("Review access");
        await page.getByText(effects[0]!).waitFor();
        await click("Confirm changes");
        await click("Continue in Inbox");
        await page.reload();
        await page.getByText(/Waiting for the required responses/).waitFor();
        assert.equal(commits, 1);
        await capture("pending");
        await click(/Change access to/);
        await click("Verify");
        await click(/Cloudflare · valid passkey session/);
        await page.getByText(/Requirements met. Retry to apply/).waitFor();
        assert.equal(commits, 1);
        await click("Retry reviewed change");
        await page.getByText(/Change saved/).waitFor();
        assert.equal(commits, 2);
        await page.goto(origin + "/#card/doc");
        await click(/^doc, file/);
        await page.getByText("Who has access").waitFor();
        await click(/^bob/);
        await page.getByText("Current access", { exact: true }).click();
        await page.getByText("Approval by alice", { exact: true }).waitFor();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Control+k");
        await page.keyboard.type("Settings");
        await page.keyboard.press("Enter");
        await page.getByText("Trusted methods").waitFor();
        await capture("settings");
        await click("1 hour");
        await click("Review settings");
        await page.getByText(/10 minutes → 1 hour/).waitFor();
        await click("Confirm changes");
        await page.getByRole("button", { name: "1 hour", pressed: true, exact: true }).waitFor();
        assert.equal(commits, 3);
        person.installation = "changed";
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.getByText(/Could not check sharing/).waitFor();
        assert.equal(await page.getByText("Trusted methods").count(), 0);
        person.installation = "home";
        assert.deepEqual(errors, []);
        console.log(width, colorScheme, "passed");
      } catch (error) {
        console.log(
          errors,
          await page
            .locator("body")
            .ariaSnapshot()
            .then((s) => s.slice(-2500)),
        );
        throw error;
      } finally {
        await context.close();
      }
    }
} finally {
  await browser.close();
}
