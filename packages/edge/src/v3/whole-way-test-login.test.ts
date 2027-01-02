import { readFileSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { ACCOUNT_NAME, TestAccount, update } from "../../scripts/test-account.ts";
import { LOGIN_NAME, longer, PLAYWRIGHT, ownerOf, provesLogin } from "../../scripts/test-sign-in.ts";
import { listen, secureServer } from "./door.fixture.ts";
import { buildRelease, LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";

/** The login of the real test account (`scripts/test-sign-in.ts`), with a real browser and a stand-in for Access. */

const HOST = "kitshn.studio.workers.dev";
const TEAM = "team.cloudflareaccess.com";
const CALLBACK = `https://${TEAM}/cdn-cgi/access/callback`;
const people = { owner: "ana@example.com", stranger: "bob@example.com" };
const quiet = () => {};
const release = releaseFolder();
beforeAll(() => buildRelease(release), 120_000);
afterAll(() => rmSync(release.dir, { recursive: true, force: true }));

let cloudflare: LocalCloudflare;
const open = () => TestAccount.open("cfat_token", "acc", cloudflare.url, []);
beforeEach(async () => {
  cloudflare = (await new LocalCloudflare(release.tarball, "acc", HOST).start()).becomeNew(ACCOUNT_NAME);
});
const ends: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
  await cloudflare.stop();
});

type Provider = { fetch(request: Request, env: object): Promise<Response> };
/** The provider as the account got it, with its secrets. */
async function added() {
  const account = await open();
  await account.mark();
  const real = globalThis.fetch;
  let form: FormData | undefined;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.body instanceof FormData) form = init.body;
    return real(input, init);
  }) as typeof fetch;
  const login = await account.addLogin().finally(() => void (globalThis.fetch = real));
  const { bindings } = JSON.parse(await (form!.get("metadata") as Blob).text()) as {
    bindings: { name: string; text: string }[];
  };
  const env = Object.fromEntries(bindings.map(({ name, text }) => [name, text]));
  // @ts-expect-error A Worker of plain JavaScript.
  const provider = (await import("../../scripts/test-login.js")).default as Provider;
  const config = cloudflare.lists["identity_providers"]!.at(-1)!["config"] as Record<string, string>;
  return { account, login, config, ask: (request: Request) => provider.fetch(request, env) };
}
type Added = Awaited<ReturnType<typeof added>>;

const hasLauncher = () => cloudflare.lists["apps"]!.some(({ type }) => type === "app_launcher");
const NO_LAUNCHER =
  "<title>Access: App Launcher</title>Welcome! Please contact your administrator to enable the Access App Launcher application for your organization";
const html = (body: string, status = 200) =>
  new Response(`<!doctype html>${body}`, { status, headers: { "content-type": "text/html" } });
const go = (location: string, cookie?: string) =>
  new Response(null, { status: 302, headers: { location, ...(cookie && { "set-cookie": cookie }) } });

/**
 * Access by its documentation: a page with the login methods, the requests to the provider, and the cookie of the
 * application. Only the real account shows that Cloudflare does the same. `lets`: whom it lets in.
 */
function access(
  { login, config, ask }: Added,
  {
    lets = (email: string) => email === people.owner,
    asksPasskey = true,
    /** Whether it asks for the first passkey before it takes another one. */
    guards = true,
    blank = false,
    /** The page of kitshn itself, behind the two applications of its installer. */
    real = false,
  } = {},
) {
  const tokens = new Set<string>();
  /** The logins of the application that asks for a passkey each time. */
  const passes = new Set<string>();
  /** Who has a passkey. */
  const passkeys = new Set<string>();
  /** Each request that holds the key of the run. */
  const withKey: string[] = [];
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.clone().text() : "";
    if ([request.url, body, ...request.headers.values()].some((each) => each.includes(login.runKey)))
      withKey.push(url.host);
    if (url.host === login.host) return ask(request);
    if (url.host === HOST) {
      const passkey = url.pathname.startsWith("/op/passkey/");
      if (url.pathname === "/cdn-cgi/access/authorized" && url.searchParams.has("to"))
        return go(
          url.searchParams.get("to")!,
          `CF_Authorization=${url.searchParams.get("token")}; Path=/op/passkey; Secure`,
        );
      if (url.pathname === "/cdn-cgi/access/authorized")
        return go("/", `CF_Authorization=${url.searchParams.get("token")}; Path=/; Secure; HttpOnly`);
      const token = /CF_Authorization=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1] ?? "";
      if (real && passkey && !passes.has(token))
        return go(
          `https://${TEAM}/cdn-cgi/access/2fa?who=${people.owner}&to=${encodeURIComponent(url.pathname + url.search)}`,
        );
      if (!tokens.has(token) && !passes.has(token))
        return go(`https://${TEAM}/cdn-cgi/access/login/${HOST}?meta=a`);
      if (real) {
        const headers = { ...Object.fromEntries(request.headers), "cf-access-jwt-assertion": token };
        return cloudflare.visit(url.pathname + url.search, {
          method: request.method,
          headers,
          ...(body && { body }),
        });
      }
      if (url.pathname === "/lost") return html("", 500);
      if (url.pathname !== "/api/state")
        return html(`<title>kitshn</title><div id="root"></div><script>fetch("/lost?secret=1");
          if (!${blank}) setTimeout(() => (root.innerHTML = "<h2>Private</h2><span hidden>Cloudflare edge</span><p>Cloudflare edge</p>"), 300);</script>`);
      return cloudflare.visit(url.pathname, { headers: { "cf-access-jwt-assertion": token } });
    }
    // As Cloudflare does it: the page makes its buttons itself.
    if (url.pathname.startsWith("/cdn-cgi/access/login/"))
      return html(`<title>Sign in</title><body><script>
        for (const [name, id] of [["Cloudflare", "cf"], ["${LOGIN_NAME}", "ours"]]) {
          const button = document.body.appendChild(document.createElement("button"));
          button.textContent = name;
          button.onclick = () => (location.href = "/cdn-cgi/access/go?idp=" + id);
        }</script>`);
    if (url.pathname === "/cdn-cgi/access/go") {
      const state = url.searchParams.get("to") ?? "map";
      const query = { client_id: config["client_id"]!, redirect_uri: CALLBACK, state, nonce: "n" };
      return go(`${config["auth_url"]}?${String(new URLSearchParams(query))}`);
    }
    const who = url.searchParams.get("who") ?? "";
    const to = url.searchParams.get("to");
    const enters = async () => {
      if (to !== null) {
        const pass = await cloudflare.login({ email: who }, cloudflare.variable("ACCESS_PASSKEY_AUD")!);
        passes.add(pass);
        return go(`https://${HOST}/cdn-cgi/access/authorized?token=${pass}&to=${encodeURIComponent(to)}`);
      }
      const token = await cloudflare.login({ email: who }, cloudflare.variable("ACCESS_ADMIN_AUD")!);
      tokens.add(token);
      return go(`https://${HOST}/cdn-cgi/access/authorized?token=${token}`);
    };
    // Its first page is the real one. The guide of Cloudflare names the buttons of the next.
    if (url.pathname === "/cdn-cgi/access/2fa")
      return passkeys.has(who)
        ? html(`<body>Verify with biometrics<button onclick="verify()">Verify with biometrics</button><script>
            const verify = async () => {
              await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), userVerification: "required" } });
              location.href = "/verified?who=${who}${to === null ? "" : `&to=${encodeURIComponent(to)}`}";
            }</script>`)
        : html(`<title>MFA</title>No authentication methods set up
            <a href="https://example.com/">Learn more about MFA</a><a href="/?who=${who}">Set up MFA</a>`);
    // As the real one answered on 1 January 2027, in an account where nobody turned it on.
    if (url.pathname === "/" && !hasLauncher()) return html(NO_LAUNCHER);
    if (url.pathname === "/") return go(who === "" ? "/home" : `/AddMfaDevice?who=${who}`);
    if (url.pathname === "/AddMfaDevice" && who === "")
      return request.headers.get("cookie")?.includes("team=")
        ? go(`/AddMfaDevice?who=${/team=([^;]+)/.exec(request.headers.get("cookie")!)![1]}`)
        : go("/welcome");
    if (url.pathname === "/welcome")
      return html(`Welcome! Log in below to reach your applications behind Access<a href="/login">Login</a>`);
    if (url.pathname === "/login")
      return html(`<a href="/cdn-cgi/access/go?idp=ours&to=launcher">${LOGIN_NAME}</a>`);
    if (url.pathname === "/home")
      return html(`Your applications<a href="https://${HOST}/op/passkey">kitshn passkey</a>`);
    if (url.pathname === "/AddMfaDevice" && !launcherLets(who))
      return html("That account does not have access.");
    if (url.pathname === "/AddMfaDevice" && guards && passkeys.has(who))
      return html(
        "Select an MFA method. Verify your identity with an existing method before you add or remove one.<p>Biometrics</p>",
      );
    if (url.pathname === "/AddMfaDevice")
      return html(`<body>Cloudflare Access<button onclick="menu()">Account</button><main></main><script>
        const menu = () => document.body.append("The menu is open");
        setTimeout(() => {
          document.querySelector("main").innerHTML = '<h1>Secure your account with MFA</h1>Choose how to verify your identity at login.' +
            '<div style="cursor: pointer" id="finger"><p>Biometrics</p><p>Unlock with your fingerprint using Touch ID.</p></div>' +
            '<div style="cursor: pointer"><p>Security key</p></div><button>Cancel</button>';
          document.getElementById("finger").onclick = () => document.querySelector("main").replaceChildren(next);
        }, 400);
        const next = document.createElement("button");
        next.textContent = "Register biometrics";
        next.onclick = async () => {
          await navigator.credentials.create({ publicKey: {
            challenge: new Uint8Array(32), rp: { name: "team" }, user: { id: new Uint8Array(8), name: "a", displayName: "a" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" } } });
          location.href = "/devices?who=${who}";
        };</script>`);
    if (url.pathname === "/devices") {
      passkeys.add(who);
      return html(
        '<body>MFA setup complete!<button>Add another MFA method</button><button onclick="this.remove()">Save</button>',
      );
    }
    if (url.pathname === "/verified") return enters();
    if (url.pathname !== "/cdn-cgi/access/callback") return html("", 404);
    const exchange = new URLSearchParams({
      code: url.searchParams.get("code")!,
      client_secret: config["client_secret"]!,
      grant_type: "authorization_code",
    });
    const given = (await (
      await ask(new Request(config["token_url"]!, { method: "POST", body: exchange }))
    ).json()) as { id_token: string };
    const keys = (await (await ask(new Request(config["certs_url"]!))).json()) as JSONWebKeySet;
    expect(JSON.stringify(keys)).not.toContain('"d"');
    const { payload } = await jwtVerify(given.id_token, createLocalJWKSet(keys), {
      issuer: `https://${login.host}`,
      audience: config["client_id"]!,
    });
    expect(payload["nonce"]).toBe("n");
    const email = payload["email"] as string;
    // As the real one answered on 1 January 2027: with status 200, and with the login methods again.
    if (!lets(email))
      return html(
        `That account does not have access. Log in to kitshn admin. Sign in with:<a href="/cdn-cgi/access/go?idp=ours">OIDC ・ ${LOGIN_NAME}</a>`,
      );
    if (url.searchParams.get("state") === "launcher") return go("/home", `team=${email}; Path=/; Secure`);
    return go(`/${asksPasskey ? "cdn-cgi/access/2fa" : "verified"}?who=${email}`);
  };
  return {
    answer,
    withKey,
    passkeys,
    passes,
    get: (url: string, init: RequestInit) => answer(new Request(url, init)),
  };
}

/** Whether a policy of the App Launcher names this person. */
const launcherLets = (email: string) => {
  const its = cloudflare.lists["apps"]!.find(({ type }) => type === "app_launcher")?.["policies"] ?? [];
  const ids = (its as { id: string }[]).map(({ id }) => id);
  return cloudflare.lists["policies"]!.some(
    ({ id, include }) => ids.includes(id) && JSON.stringify(include).includes(`"${email}"`),
  );
};

/** A browser for which every address on the internet is this one server. */
async function browserFor(answer: (request: Request) => Promise<Response>) {
  const server = secureServer();
  server.on("request", async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { method = "GET", headers } = request;
    const given = await answer(
      new Request(`https://${headers.host}${request.url}`, {
        method,
        headers: Object.entries(headers).map(([name, value]): [string, string] => [name, String(value)]),
        ...(method === "POST" && { body: Buffer.concat(chunks) }),
      }),
    );
    response.writeHead(given.status, Object.fromEntries(given.headers));
    response.end(Buffer.from(await given.arrayBuffer()));
  });
  const port = await listen(server);
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP * 127.0.0.1:${port}`] });
  ends.push(async () => {
    await browser.close();
    server.close();
  });
  return { newContext: () => browser.newContext({ ignoreHTTPSErrors: true }) };
}

/** The account with the login of the run, and kitshn. */
async function installed() {
  const all = await added();
  const { account, login } = all;
  const { PATH: _, KITSHN_BUNDLE: _bundle, ...settings } = await account.settings(release.dir);
  const { status, text } = await cloudflare.install(settings);
  expect(status, text).toBe(0);
  expect(text).not.toContain(login.runKey);
  return all;
}
const nothing = () =>
  html(
    "<title>Nothing</title>There is nothing here yet. If you expect something to be here, it may take some time.",
    404,
  );

const proves = async (
  all: Added,
  { answer, get }: ReturnType<typeof access>,
  say = quiet as (line: string) => void,
) => provesLogin(HOST, all.login, people, await browserFor(answer), say, get, 3_000);

it("gives the owner the map, and nobody else, and goes with the clean-up", async () => {
  const all = await installed();
  const { account, login } = all;
  const admin = cloudflare.lists["apps"]!.find(({ name }) => name === "kitshn admin")!;
  const ours = cloudflare.lists["identity_providers"]!.find(({ name }) => name === LOGIN_NAME)!;
  expect(admin["allowed_idps"]).toContain(ours.id);
  // What an owner meets after an installer that does not turn on the App Launcher, as those of 3.0 and 3.1.
  const without = (list: string, its: (item: Record<string, unknown>) => boolean) =>
    (cloudflare.lists[list] = cloudflare.lists[list]!.filter((item) => !its(item)));
  without("apps", ({ type }) => type === "app_launcher");
  without("policies", ({ name }) => name === "kitshn passkey enrollment");
  await expect(proves(all, access(all))).rejects.toThrow(
    /^CLOUDFLARE WAS NOT READY[^]*met no App Launcher at Cloudflare \d+ times/,
  );

  await account.addLauncher();
  const good = access(all);
  // As on 1 January 2027: a place of Cloudflare does not know the address yet, first, and when the owner comes back.
  const lost = new Set(["/", "/cdn-cgi/access/authorized"]);
  // And the App Launcher is on, but not everywhere at once.
  let late = true;
  let plain = 2;
  const said: string[] = [];
  await proves(
    all,
    {
      ...good,
      answer: async (request) => {
        const url = new URL(request.url);
        if (late && url.host === TEAM && url.pathname === "/") {
          late = false;
          return html(NO_LAUNCHER);
        }
        return url.host === HOST && lost.delete(url.pathname) ? nothing() : good.answer(request);
      },
      get: async (url, init) =>
        plain-- > 0 ? new Response("error code: 1042", { status: 404 }) : good.get(url, init),
    },
    (line) => said.push(line),
  );
  const text = said.join("\n");
  expect(said.filter((line) => line.startsWith("ok:"))).toHaveLength(5);
  expect(said.filter((line) => line.includes("has no kitshn here yet"))).toHaveLength(2);
  expect(said.filter((line) => line.includes("has no App Launcher here yet"))).toHaveLength(1);
  expect(text).toMatch(
    /pressed: Set up MFA[^]*pressed: Biometrics[^]*pressed: Register biometrics[^]*pressed: Save/,
  );
  expect(text).toContain("pressed: Login");
  expect(text).not.toMatch(/secret|pressed: (Add another|Account|Cancel)/);
  const picture = /A picture: (.+)/.exec(text)![1]!;
  expect(readFileSync(picture).length).toBeGreaterThan(100);
  rmSync(dirname(picture), { recursive: true });
  // Nobody else ever gets the key.
  expect(new Set(good.withKey)).toEqual(new Set([login.host]));

  await account.clean(quiet, 0);
  expect(await account.list()).toEqual([]);
}, 240_000);

it("lets the owner register through the App Launcher that kitshn itself turned on", async () => {
  const all = await installed();
  const launcher = cloudflare.lists["apps"]!.find(({ type }) => type === "app_launcher")!;
  const policies = cloudflare.lists["policies"]!.filter(({ name }) => name === "kitshn passkey enrollment");
  expect(policies).toMatchObject([{ decision: "allow", include: [{ email: { email: people.owner } }] }]);
  expect(launcher["policies"]).toEqual([{ id: policies[0]!.id, precedence: 1 }]);
  const good = access(all);
  await proves(all, good);
  expect([...good.passkeys]).toEqual([people.owner]);
  await all.account.clean(quiet, 0);
  expect(await all.account.list()).toEqual([]);
}, 240_000);

it("fails when Cloudflare lets somebody through", async () => {
  const all = await installed();
  await expect(proves(all, access(all, { guards: false }))).rejects.toThrow(
    "A FINDING: a browser without the first passkey registers another one",
  );
  await expect(proves(all, access(all, { lets: () => true }))).rejects.toThrow(
    "A FINDING: a stranger is not refused, and got: no passkey yet",
  );
  await expect(proves(all, access(all, { asksPasskey: false }))).rejects.toThrow(
    "should need a passkey first, and got: the map",
  );
  // Somewhere the seal of a token counts for nothing.
  const blind = access(all);
  const get = async (url: string, init: RequestInit) =>
    new Headers(init.headers).has("cookie") ? Response.json({ rooms: [] }) : blind.get(url, init);
  await expect(proves(all, { ...blind, get })).rejects.toThrow(
    "A FINDING: Cloudflare lets this through. A token with a later end should get an answer of Cloudflare",
  );
}, 240_000);

it("says where it stopped when the map is blank, the address goes, or a passkey is left over", async () => {
  const all = await installed();
  await expect(proves(all, access(all, { blank: true }))).rejects.toThrow(
    /A FAULT of kitshn: the map does not show "Private"[^]*500 https:\/\/[^ ]*\/lost\n/,
  );
  const gone = access(all);
  const answer = async (request: Request) =>
    new URL(request.url).pathname === "/cdn-cgi/access/authorized" ? nothing() : gone.answer(request);
  await expect(proves(all, { ...gone, answer })).rejects.toThrow("CLOUDFLARE WAS NOT READY");
  // An earlier run left a passkey of the owner at Cloudflare. Nobody presses in circles.
  const before = access(all);
  before.passkeys.add(people.owner);
  await expect(proves(all, before)).rejects.toThrow("has a passkey of an earlier run");
}, 240_000);

it("updates a used kitshn that its owner resumed, and its owner goes on with it", async () => {
  await cloudflare.stop();
  const pages = join(import.meta.dirname, "../../../ui/dist");
  cloudflare = (await new LocalCloudflare(release.tarball, "acc", HOST, pages).start()).becomeNew(
    ACCOUNT_NAME,
  );
  const used = join(import.meta.dirname, "../../test/copies/used/3.0.txt");
  const all = await added();
  const said: string[] = [];
  const real = access(all, { real: true });
  const browser = await browserFor(real.answer);
  const build = "edge-bbbbbbbbbbbb";
  const verdict = await update(
    all.account,
    used,
    {
      // Both are the Worker of this source. Only the real account has the builds of two versions.
      from: build,
      to: build,
      install: async (_, env = {}) => {
        const { PATH: _path, KITSHN_BUNDLE: _bundle, ...settings } = await all.account.settings(release.dir);
        const { status, text } = await cloudflare.install({ ...settings, ...env });
        expect(status, text).toBe(0);
      },
      look: async (version) => version,
      owner: async () => {
        // An account has at most one, and a newer installer turns it on itself.
        if (!hasLauncher()) await all.account.addLauncher();
        return ownerOf(HOST, all.login, people.owner, browser, (line) => said.push(line), 8_000);
      },
      watchMs: 0,
      restMs: 2_000,
    },
    (line) => said.push(line),
  );
  expect(said.filter((line) => line.startsWith("ok:") && !line.includes("makes a copy"))).toHaveLength(7);
  expect(said.join("\n")).toMatch(/nothing else changed in \d+ Rooms, 15 cards, \d+ Members and \d+ shares/);
  expect(verdict).toContain("nobody checked the log");
  // Cloudflare asked for the passkey in the second window, and got it.
  expect(real.passes.size).toBeGreaterThan(0);
  expect(said.join()).not.toContain("stays open");
  await all.account.clean(quiet, 0);
  expect(await all.account.list()).toEqual([]);
}, 240_000);

it("ends by itself when an unknown page comes again and again", async () => {
  const all = await added();
  const same = access(all);
  for (const changes of [false, true]) {
    let [pages, logins] = [0, 0];
    const answer = async (request: Request) => {
      const { host, pathname } = new URL(request.url);
      if (host === all.login.host && request.method === "POST") logins++;
      if (pathname !== "/cdn-cgi/access/2fa") return same.answer(request);
      // One says the same each time. The other looks new each time, so no press seems to repeat.
      return html(
        `Something new ${changes ? ++pages : ""}<a href="/cdn-cgi/access/go?idp=ours">${LOGIN_NAME}</a>`,
      );
    };
    const start = Date.now();
    await expect(proves(all, { ...same, answer })).rejects.toThrow(
      changes ? "after 12 logins" : /did not get to "no passkey yet"[^]*Something new/,
    );
    // Twice on the page of Cloudflare and twice on the new one, or as many as one person may need.
    expect(logins).toBeLessThanOrEqual(changes ? 12 : 4);
    // Six times the three seconds of a way, and a moment to look at the page.
    expect(Date.now() - start).toBeLessThan(25_000);
  }
}, 90_000);

it("stops at a check for robots, and leaves the text and a picture of the page", async () => {
  const all = await added();
  await all.account.addLauncher();
  const { answer, get, ...rest } = access(all);
  const asked: string[] = [];
  const robots = async (request: Request) => {
    const { pathname } = new URL(request.url);
    asked.push(pathname);
    return pathname === "/AddMfaDevice"
      ? html(`<body>Verify you are human<input value="secret"><button onclick="location.href = '/pressed'">Biometrics</button>
          <div style="cursor: pointer">Box</div>`)
      : answer(request);
  };
  // A plain request needs no kitshn here: it meets the login of Cloudflare.
  const error = (await proves(all, { ...rest, answer: robots, get }).catch((each: Error) => each)) as Error;
  expect(error.message).toMatch(
    /200 https:\/\/team[^]*check for robots[^]*says: Verify you are human[^]*button "Biometrics"\n  div "Box"\n/,
  );
  expect(error.message).not.toMatch(/secret|\?/);
  expect(asked).not.toContain("/pressed");
  const folder = /picture are in (.+)$/.exec(error.message)![1]!;
  expect(readFileSync(join(folder, "page.txt"), "utf8")).toContain("Verify you are human");
  expect(readFileSync(join(folder, "page.png")).length).toBeGreaterThan(100);
  rmSync(folder, { recursive: true });
}, 60_000);

it.each([
  ["opens a page again when the network changed", "net::ERR_NETWORK_CHANGED", 2, "check for robots", 2],
  [
    "gives up when the network changes again and again",
    "net::ERR_NETWORK_CHANGED",
    9,
    "ERR_NETWORK_CHANGED",
    3,
  ],
  ["fails at once for any other error", "net::ERR_CONNECTION_RESET", 1, "ERR_CONNECTION_RESET", 0],
])(
  "%s",
  async (_, code, times, end, told) => {
    const { login } = await added();
    // The first page that loads ends the way, so this needs no kitshn.
    const browser = await browserFor(async () => html("<body>Verify you are human"));
    let left = times;
    const moving = {
      newContext: async () => {
        const context = await browser.newContext();
        // Playwright cannot make this error itself, so here it comes in its words.
        context.on("page", (page) => {
          const goto = page.goto.bind(page);
          page.goto = async (url) => {
            if (left-- > 0) throw new Error(`page.goto: ${code} at ${url}`);
            return goto(url);
          };
        });
        return context;
      },
    };
    const said: string[] = [];
    await expect(
      provesLogin(HOST, login, people, moving, (line) => said.push(line), fetch, 2_000),
    ).rejects.toThrow(end);
    expect(said.filter((line) => line.includes("network of this computer changed"))).toHaveLength(told);
  },
  60_000,
);

it("is only for people of example.com who know the key, and only at Access", async () => {
  const { login, config, ask } = await added();
  const come = async (key: string, email: string, redirect_uri = CALLBACK) => {
    const query = new URLSearchParams({ client_id: "kitshn-test", redirect_uri });
    const body = new URLSearchParams({ key, email });
    return (await ask(new Request(`${config["auth_url"]}?${String(query)}`, { method: "POST", body })))
      .status;
  };
  expect(await come(login.runKey, people.owner)).toBe(303);
  expect(await come("another", people.owner)).toBe(403);
  expect(await come(login.runKey, "ana@example.org")).toBe(403);
  expect(await come(login.runKey, people.owner, "https://example.com/")).toBe(400);
  const token = async (client_secret: string) => {
    const body = new URLSearchParams({ code: "a.b.c", client_secret });
    return (await ask(new Request(config["token_url"]!, { method: "POST", body }))).status;
  };
  expect(await token(config["client_secret"]!)).toBe(200);
  expect(await token("guess")).toBe(401);
});

it("comes into no account without the marker", async () => {
  await expect((await open()).addLogin()).rejects.toThrow("no marker");
  await expect((await open()).addLauncher()).rejects.toThrow("no marker");
  expect(cloudflare.writes).toEqual([]);
});

it("changes the end of a token and keeps its seal", () => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const [head, claims, seal] = longer(`h.${part({ exp: 1, email: "a" })}.s`).split(".");
  expect([head, claims, seal]).toEqual(["h", part({ exp: 86_401, email: "a" }), "s"]);
});

it("takes the Playwright of the repository", () => {
  const lock = readFileSync(join(import.meta.dirname, "../../../../pnpm-lock.yaml"), "utf8");
  expect(lock).toContain(
    `playwright-core@${PLAYWRIGHT.version}:\n    resolution: {integrity: ${PLAYWRIGHT.integrity}}`,
  );
});
