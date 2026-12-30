// After the production build, run pnpm --filter @kitshn/ui exec node scripts/inbox.ts [--out <dir>] [--dist <dir>].
// How many presses a yes takes: from the map, from the note that a request came, and from a notification. A single
// request takes Inbox and Approve, and nothing between. With --out it saves pictures of one, three and ten requests.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { line, type RequestView } from "@kitshn/core/client";
import { type BrowserContextOptions, type Page, chromium } from "playwright";
import { stateBody } from "../src/lib/kernel-fixture.ts";

const { values: args } = parseArgs({
  options: {
    out: { type: "string" },
    dist: { type: "string" },
    measure: { type: "boolean" },
    shots: { type: "boolean" },
    arrived: { type: "boolean" },
  },
});
if (args.out) mkdirSync(args.out, { recursive: true });
const origin = "https://home.example";
const dist = (file: string) =>
  readFileSync(resolve(args.dist ?? resolve(import.meta.dirname, "../dist"), file));
const TYPES = {
  html: "text/html",
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  woff2: "font/woff2",
};

const MINUTE = 60_000;
type Kind = "deploy" | "command" | "share" | "new app" | "machine";
/** One request of each common kind, in the words of the Worker. */
function requestOf(kind: Kind, id: string, passkey = false): RequestView {
  const base = {
    id,
    installation: "home",
    caller: "claude",
    originDevice: null,
    effects: [],
    expiresAt: Date.now() + 50 * MINUTE,
    state: "pending",
    rows: [
      {
        id: "you",
        kind: "approval",
        label: "Ana",
        answered: false,
        validUntil: null,
        actions: ["approve", "deny"],
        nonce: `${id}${passkey ? "-passkey" : ""}`,
      },
    ],
  } as const;
  const names = (target: string) => ({ caller: "claude-laptop", target });
  switch (kind) {
    case "deploy":
      return {
        ...base,
        op: "release.deploy",
        target: "card:recipes",
        names: names("Recipes"),
        text: 'release a new version of "Recipes" (recipes) at https://recipes.example.com',
        intent: "The new list of ingredients is ready to try.",
        decision: {
          headline: 'Deploy "Recipes"',
          lines: [line.change("3 files change. Who can open it stays the same.")],
          undo: "call",
          access: "none",
        },
      };
    case "command":
      return {
        ...base,
        op: "exec.run",
        target: "card:studio",
        names: names("Studio"),
        text: "run a command on Studio",
        command: {
          argv: ["brew", "upgrade", "ffmpeg"],
          facts: [
            { label: "Machine", value: "Studio" },
            { label: "As the user", value: "ana" },
            { label: "Folder", value: "the home folder" },
            { label: "What it runs", value: "programs and scripts as they are at that moment" },
            { label: "Input", value: "none" },
          ],
          variables: [],
          input: "none",
        },
        decision: {
          headline: null,
          lines: [],
          undo: { lost: "Undo cannot take back what a command did." },
          access: "none",
        },
      };
    case "share":
      return {
        ...base,
        op: "wire.share",
        target: "card:journal",
        names: names("Journal"),
        text: "give dana use on the card journal",
        decision: {
          headline: "Dana can use Journal, with no end.",
          lines: [line.change("Dana can use Journal, with no end."), line.power("Dana can write entries.")],
          undo: "history",
          access: "forever",
        },
      };
    case "new app":
      return {
        ...base,
        op: "deploy.ensure_card",
        target: "room:home-lab",
        names: names("Home lab"),
        text: "deploy a new app trips at https://trips.example.com",
        decision: {
          headline: 'Create "Trips" in Home lab',
          lines: [
            line.change("It opens at https://trips.example.com."),
            line.power("claude-laptop can deploy it from now on."),
            line.open("Everybody on the internet can open it."),
          ],
          undo: "call",
          access: "forever",
        },
      };
    case "machine":
      return {
        ...base,
        op: "place.join",
        target: "room:home-lab",
        names: names("Home lab"),
        text: "add the machine attic to Home lab",
        decision: {
          headline: "Add the machine Attic to Home lab",
          lines: [line.power("Whoever controls Home lab can run commands on Attic.")],
          undo: "call",
          access: "forever",
        },
      };
  }
}
const KINDS: readonly Kind[] = ["deploy", "command", "share", "new app", "machine"];
const several = (count: number) =>
  Array.from({ length: count }, (_, at) => requestOf(KINDS[at % KINDS.length]!, `r${at}`));

interface World {
  requests: RequestView[];
  /** The answers that kitshn took. */
  readonly answered: string[];
  readonly proved: Set<string>;
  passkeys: number;
  /** Each call to kitshn takes this much longer. */
  delay: number;
  /** Each call that kitshn got, when it left and when its answer was there. */
  readonly trips: { readonly call: string; readonly from: number; to: number }[];
  /** Cloudflare forgot the passkey login, so its address asks for it again. */
  loginEnded: boolean;
  /** So many answers get an error of the server. */
  errors: number;
  readonly events: (() => void)[];
  readonly arrive: (request: RequestView) => void;
}
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
};
const NEEDS = [{ id: "fresh", methods: ["access-passkey"] }];
const browser = await chromium.launch();

async function open(
  path: string,
  requests: RequestView[],
  run: (page: Page, world: World) => Promise<void>,
  options: BrowserContextOptions = {},
) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  const world: World = {
    requests,
    answered: [],
    proved: new Set(),
    passkeys: 0,
    errors: 0,
    delay: 0,
    loginEnded: false,
    trips: [],
    events: [],
    arrive(request) {
      world.requests = [...world.requests, request];
      world.events.forEach((send) => send());
    },
  };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const person = { origin, installation: "home", member: "ana", email: "ana@example.com", kind: "person" };
  const unproved = (nonce: string) => nonce.endsWith("-passkey") && !world.proved.has(nonce);
  await context.routeWebSocket("**/*", (socket) => {
    world.events.push(() => socket.send('{"type":"identity.changed"}'));
  });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const { pathname } = url;
    const file = (name: string) =>
      route.fulfill({
        contentType: TYPES[name.split(".").at(-1) as keyof typeof TYPES],
        body: name.endsWith(".html")
          ? dist(name).toString().replace("<head>", '<head><meta name="kitshn-identity" content="1">')
          : dist(name),
      });
    const json = (body: object, status = 200) =>
      route.fulfill({ status, headers: { "Kitshn-Identity": "on" }, json: body });
    const body = () => (route.request().postDataJSON() ?? {}) as Record<string, any>;
    if (pathname === "/") return file("index.html");
    if (pathname.startsWith("/ask/")) return file("ask.html");
    if (pathname.startsWith("/assets/")) return file(pathname.slice(1));
    if (pathname === "/favicon.svg") return file("favicon.svg");
    if (pathname.startsWith("/api/asks")) return json({ asks: [] });
    if (pathname === "/api/state") return json({ ...stateBody(), viewer: "ana", admin: true });
    if (pathname === "/op/passkey/start") {
      if (route.request().isNavigationRequest()) {
        world.passkeys += 1;
        world.loginEnded = false;
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<script>for (const type of ["kitshn:passkey-ready", "passkey-ready"]) opener.postMessage({ type }, "${origin}"); setTimeout(close, 50)</script>`,
      });
    }
    const [, passkey, call] = /^(\/op\/passkey)?(?:\/api)?\/identity\/(\w+)$/.exec(pathname) ?? [];
    if (call) {
      const trip = { call, from: Date.now(), to: Infinity };
      world.trips.push(trip);
      page.once("close", () => (trip.to = Date.now()));
      if (world.delay) await new Promise((done) => setTimeout(done, world.delay));
      trip.to = Date.now();
    }
    if (passkey && world.loginEnded)
      return route.fulfill({ status: 302, headers: { location: "https://team.example/login" } });
    switch (call) {
      case "refresh":
      case "capabilities":
        return json({ person, expiresAt: Date.now() + 60 * MINUTE });
      case "ready":
        return json({});
      case "inbox": {
        const { opened = [] } = body() as { opened?: string[] };
        const live = world.requests.filter((item) => item.state === "pending" || opened.includes(item.id));
        const needs = live.flatMap(({ id, rows }) =>
          rows.flatMap(({ id: rowId, nonce, actions }) =>
            nonce !== null && unproved(nonce)
              ? actions.map((action) => ({ requestId: id, rowId, action, requirements: NEEDS }))
              : [],
          ),
        );
        return json({ ...person, person, requests: live, devices: [], moves: {}, needs });
      }
      case "requirements": {
        const { nonce } = body().response;
        return json({ requirements: unproved(nonce) ? NEEDS : [] });
      }
      case "challenge":
        return json({ purpose: body().purpose, nonce: "n".repeat(43), expires: Date.now() + MINUTE });
      case "answer":
      case "respond": {
        const { requestId, nonce, action } = body().response;
        if (passkey) world.proved.add(nonce);
        if (passkey && call === "respond") return json({ accepted: true });
        if (world.errors > 0) {
          world.errors -= 1;
          return json({}, 500);
        } else if (unproved(nonce)) {
          return json(
            { error: { code: "refused", reason: "verify-first", message: "Verify first.", next: null } },
            409,
          );
        } else {
          world.answered.push(requestId);
          const state = action === "deny" ? ("denied" as const) : ("consumed" as const);
          world.requests = world.requests.map((item) =>
            item.id === requestId
              ? {
                  ...item,
                  state,
                  rows: item.rows.map((row) => ({ ...row, answered: true, actions: [], nonce: null })),
                }
              : item,
          );
          world.events.forEach((send) => send());
        }
        return json({ accepted: true });
      }
      default:
        return json({}, 404);
    }
  });
  try {
    await page.goto(origin + path);
    await run(page, world);
    assert.deepEqual(errors, []);
  } catch (error) {
    console.log(
      path,
      { errors, answered: world.answered },
      (await page.locator("body").ariaSnapshot()).slice(-3_000),
    );
    throw error;
  } finally {
    await context.close();
  }
}

async function assertSoon(holds: () => boolean) {
  for (let step = 0; step < 100 && !holds(); step += 1) await new Promise((done) => setTimeout(done, 100));
  assert.ok(holds());
}
const ready = (page: Page) => page.getByText("Riffle").first().waitFor();
const inbox = (page: Page) => page.getByRole("button", { name: /^Inbox/ }).first();

/** Presses what leads to a yes, as a person would, until kitshn has it. Gives how many presses that took. */
async function presses(page: Page, world: World) {
  let count = 0;
  for (let step = 0; step < 12 && world.answered.length === 0; step += 1) {
    const approve = page.getByRole("button", { name: /^Approve/ }).first();
    const next = page.locator(".request-pick, .inbox-list .request-pick").first();
    if (await approve.isVisible()) {
      const on = await approve
        .elementHandle()
        .then((element) => element!.waitForElementState("enabled", { timeout: 1_500 }))
        .then(
          () => true,
          () => false,
        );
      count += 1;
      if (on) await approve.click();
      else await page.getByRole("button", { name: "Read on" }).first().click();
    } else {
      const review = page.getByRole("button", { name: "Review" }).first();
      const way = (await next.isVisible()) ? next : (await review.isVisible()) ? review : null;
      if (way) {
        count += 1;
        await way.click();
      }
    }
    await page.waitForTimeout(700);
  }
  assert.equal(world.answered.length, 1, "kitshn has one answer");
  return count;
}

const table: Record<string, Record<string, number>> = {};
for (const [screen, options] of [
  ["desktop", {}],
  ["phone", PHONE],
] as const)
  for (const kind of args.shots ? [] : KINDS)
    for (const passkey of [false, true]) {
      const name = `${kind}${passkey ? ", with a passkey" : ""}`;
      const row = (table[name] ??= {});
      const one = () => [requestOf(kind, "one", passkey)];
      await open(
        "/",
        one(),
        async (page, world) => {
          await ready(page);
          await inbox(page).click();
          row[`${screen}: map`] = 1 + (await presses(page, world));
          assert.equal(world.passkeys, passkey ? 1 : 0, "One touch of the passkey, only if the share asks");
        },
        options,
      );
      await open(
        "/ask/one?request=1",
        one(),
        async (page, world) => void (row[`${screen}: notification`] = 1 + (await presses(page, world))),
        options,
      );
    }
/** The buttons of these stay under the finger: what happens to one moves no other. */
const topOf = (page: Page, at: number) =>
  page
    .getByRole("button", { name: /^Approve/ })
    .nth(at)
    .evaluate((element) => element.getBoundingClientRect().top);
for (const [screen, options] of args.shots
  ? []
  : ([
      ["desktop", {}],
      ["phone", PHONE],
    ] as const)) {
  const row = (name: string) => (table[name] ??= {});
  await open(
    "/",
    [],
    async (page, world) => {
      await ready(page);
      await inbox(page).click();
      await page.getByText("Nothing waits for your answer.").waitFor();
      world.arrive(requestOf("deploy", "late"));
      row("it comes while the Inbox is open")[`${screen}: map`] = 1 + (await presses(page, world));
    },
    options,
  );
  if (!args.measure)
    await open(
      "/",
      [requestOf("deploy", "one")],
      async (page, world) => {
        // Somebody else answers, and kitshn sends a message, while a person reads.
        const [mine] = world.requests[0]!.rows;
        const kim = { ...mine!, id: "kim", label: "Kim", actions: [], nonce: null };
        const show = (answered: boolean) => {
          world.requests = world.requests.map((item) => ({ ...item, rows: [mine!, { ...kim, answered }] }));
          world.events.forEach((send) => send());
        };
        show(false);
        await ready(page);
        await inbox(page).click();
        await page.locator(".decision-details > summary").click();
        const deny = page.getByRole("button", { name: "Deny" });
        // They rest first, and a button at rest takes no focus.
        await deny.click({ trial: true });
        await deny.focus();
        const before = await deny.elementHandle();
        show(true);
        await page.getByText("1 of 2 approved").waitFor();
        assert.ok(
          await page
            .locator(".decision-details")
            .getAttribute("open")
            .then((open) => open !== null),
          "Details stay open",
        );
        assert.ok(await before!.evaluate((element) => element === document.activeElement), "The focus stays");
      },
      options,
    );
  if (!args.measure)
    await open(
      "/",
      [requestOf("deploy", "one")],
      async (page, world) => {
        await ready(page);
        await inbox(page).click();
        for (const [name, count] of [
          ["Deny", 0],
          ["Approve once", 1],
        ] as const) {
          world.errors = 1 - count;
          const button = page.getByRole("button", { name });
          await button.click();
          if (count === 0) await page.getByText(/^Response unconfirmed/).waitFor();
          await page.waitForTimeout(900);
          assert.equal(
            await button.count(),
            1 - count,
            "The buttons come back after an answer that did not go out",
          );
        }
        assert.deepEqual(world.answered, ["one"]);
      },
      options,
    );
  await open(
    "/",
    several(3),
    async (page, world) => {
      await ready(page);
      await inbox(page).click();
      if (args.measure)
        return void (row("the first of three")[`${screen}: map`] = 1 + (await presses(page, world)));
      const before = await topOf(page, 1);
      row("the first of three")[`${screen}: map`] = 1 + (await presses(page, world));
      // The first one has no buttons any more.
      assert.ok(Math.abs((await topOf(page, 0)) - before) < 1, "The second request stays where it was");
      world.arrive(requestOf("share", "later"));
      await page.waitForTimeout(700);
      assert.ok(Math.abs((await topOf(page, 0)) - before) < 1, "A new one comes last");
    },
    options,
  );
  await open(
    "/",
    [],
    async (page, world) => {
      await ready(page);
      world.arrive(requestOf("deploy", "new"));
      await page.getByRole("region", { name: "New request" }).waitFor();
      if (!args.measure) {
        // An answer that does not go out leaves it there with its buttons, and the next one waits.
        world.arrive(requestOf("command", "newer"));
        await page.getByText("1 of 2").waitFor();
        world.errors = 1;
        await page.getByRole("button", { name: "Deny" }).click();
        await page.getByText(/^Response unconfirmed/).waitFor();
        await page.waitForTimeout(2_000);
        assert.equal(await page.getByText("1 of 2").count(), 1, "The next one waits");
        assert.ok(await page.getByRole("button", { name: "Deny" }).isEnabled(), "The buttons come back");
        assert.deepEqual(world.answered, []);
      }
      row("it comes while the map is open")[`${screen}: map`] = await presses(page, world);
      if (screen === "desktop") {
        // The next one takes the same place, with buttons that rest first.
        if (args.measure) world.arrive(requestOf("command", "newer"));
        await page.getByText("2 of 2").waitFor({ timeout: 4_000 });
        const deny = page.getByRole("button", { name: "Deny" });
        assert.ok(await deny.isDisabled(), "New buttons rest first");
        if (args.out) await page.screenshot({ path: resolve(args.out, "arrived-second.png") });
        // It never covers an open panel, whose newest lines stand at the bottom.
        await page.getByRole("button", { name: /^Riffle, / }).click();
        const boxOf = async (name: string) => (await page.locator(name).first().boundingBox())!;
        await page.locator(".overlay").first().waitFor();
        await page.waitForTimeout(700);
        const [notice, panel] = [await boxOf(".ask-toasts"), await boxOf(".overlay")];
        assert.ok(notice.x + notice.width <= panel.x, "The request stands beside the open panel");
        if (args.out) await page.screenshot({ path: resolve(args.out, "arrived-beside-panel.png") });
        return;
      }
      if (!args.measure) {
        await page.getByText("2 of 2").waitFor();
        await page.getByRole("button", { name: "Deny" }).click();
      }
      // What became of it stays for a moment, and then the map is free again.
      await page.getByRole("region", { name: "New request" }).waitFor({ state: "detached", timeout: 9_000 });
    },
    options,
  );
}
console.table(table);

/** How many of these calls go one after the other: each starts after the one before it was answered. */
function inARow(trips: World["trips"]) {
  let end = -Infinity;
  let count = 0;
  for (const { from, to } of [...trips].sort((a, b) => a.to - b.to))
    if (from >= end - 5) {
      count += 1;
      end = to;
    }
  return count;
}
// A passkey login counts for ten minutes. The next answer opens no window, unless Cloudflare asks for one.
if (!args.shots && !args.measure)
  for (const late of ["counts", "ended", "ended, and the browser blocks the window"] as const)
    await open(
      "/",
      ["a", "b"].map((id) => requestOf("deploy", id, true)),
      async (page, world) => {
        await ready(page);
        await inbox(page).click();
        const approve = async (id: string) => {
          const button = page.getByRole("button", { name: /^Approve/ }).first();
          await button.elementHandle().then((element) => element!.waitForElementState("enabled"));
          await button.click();
          if (late.endsWith("window") && id === "b")
            await page
              .getByRole("dialog", { name: "Verify this request" })
              .getByRole("button", { name: /passkey/i })
              .click();
          await assertSoon(() => world.answered.includes(id));
        };
        await approve("a");
        assert.equal(world.passkeys, 1);
        world.loginEnded = late !== "counts";
        world.delay = 1_500;
        if (late.endsWith("window"))
          await page.evaluate(() => {
            const real = window.open.bind(window);
            let blocks = 1;
            window.open = (...given) => (blocks-- > 0 ? null : real(...given));
          });
        await approve("b");
        assert.equal(world.passkeys, late === "counts" ? 1 : 2, late);
        assert.deepEqual(world.answered, ["a", "b"], "each one once");
        const counted = page.getByText(/Your passkey of .* counted\./);
        if (late === "counts") await counted.waitFor();
        else assert.equal(await counted.count(), 0);
      },
    );
// On a slow line, each call that waits for another one is time in front of the person.
const TRIP_MS = 300;
const waits: Record<string, Record<string, number>> = {};
if (!args.shots)
  for (const count of [1, 3])
    for (const passkey of [false, true]) {
      const name = `${count} waiting${passkey ? ", with a passkey" : ""}`;
      await open(
        "/",
        [requestOf("deploy", "r0", passkey), ...several(3).slice(1, count)],
        async (page, world) => {
          await ready(page);
          await inbox(page).click();
          const approve = page.getByRole("button", { name: /^Approve/ }).first();
          await approve.elementHandle().then((element) => element!.waitForElementState("enabled"));
          await page.waitForTimeout(300);
          world.delay = TRIP_MS;
          world.trips.length = 0;
          const pressed = Date.now();
          await approve.click();
          // Each frame, because a locator looks only every half second.
          await page.waitForFunction(
            () =>
              /(You|Everybody) approved/.test(document.querySelector(".decision-outcome")?.textContent ?? ""),
            null,
            { polling: "raf", timeout: 15_000 },
          );
          const said = Date.now();
          const before = world.trips.filter(({ to }) => to <= said);
          await page.waitForTimeout(8 * TRIP_MS);
          const reads = world.trips.filter(({ call }) => call === "inbox");
          const together = Math.max(
            0,
            ...reads.map(({ from }) => reads.filter((other) => other.from <= from && other.to > from).length),
          );
          waits[name] = {
            "calls in a row": inARow(before),
            "until Approved (ms)": said - pressed,
            "reads of the Inbox": reads.length,
            "at the same moment": together,
          };
          if (args.measure)
            console.log(name, world.trips.map(({ call, from }) => `${call} ${from - pressed}`).join(", "));
        },
      );
    }
console.table(waits);
if (!args.measure)
  for (const [name, row] of Object.entries(waits)) {
    // The answer, and with a passkey its proof in the same call.
    const most = 1;
    assert.ok(row["calls in a row"]! <= most, `${name}: no more than ${most} calls one after the other`);
    assert.ok(
      row["reads of the Inbox"]! <= 2,
      `${name}: the Inbox is read once more for the message, and not for each part`,
    );
    assert.equal(row["at the same moment"], 1, `${name}: one read of the Inbox at a time`);
  }
if (!args.measure)
  for (const [name, row] of Object.entries(table))
    for (const [from, count] of Object.entries(row))
      assert.equal(
        count,
        name === "it comes while the map is open" ? 1 : 2,
        `${name}, from ${from}: open it, and Approve`,
      );

if (args.out)
  for (const colorScheme of ["light", "dark"] as const)
    for (const [screen, options] of [
      ["desktop", {}],
      ["wide", { viewport: { width: 1600, height: 900 } }],
      ["phone", PHONE],
    ] as const)
      for (const kind of ["deploy", "command"] as const)
        await open(
          "/",
          [],
          async (page, world) => {
            await ready(page);
            world.arrive(requestOf(kind, "new"));
            await page.waitForTimeout(1_500);
            await page.screenshot({
              path: resolve(args.out!, `arrived-${kind}-${screen}-${colorScheme}.png`),
            });
          },
          { ...options, colorScheme },
        );
if (args.out && !args.arrived)
  for (const colorScheme of ["light", "dark"] as const)
    for (const [screen, options] of [
      ["desktop", {}],
      ["phone", PHONE],
    ] as const)
      for (const count of [1, 3, 10])
        await open(
          "/",
          several(count),
          async (page) => {
            await ready(page);
            await inbox(page).click();
            await page.waitForTimeout(1_200);
            const shot = (name: string) =>
              page.screenshot({ path: resolve(args.out!, `${count}-${screen}-${colorScheme}${name}.png`) });
            await shot("");
            if (count === 1) return;
            await page
              .getByRole("button", { name: /^Approve/ })
              .first()
              .click();
            await page.waitForTimeout(900);
            await shot("-answered");
          },
          { ...options, colorScheme },
        );
await browser.close();
