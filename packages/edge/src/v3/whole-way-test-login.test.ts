import { readFileSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { ACCOUNT_NAME, TestAccount } from "../../scripts/test-account.ts";
import { claimsOf, LOGIN_NAME, longer, PLAYWRIGHT, provesLogin } from "../../scripts/test-sign-in.ts";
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
  lets = (email: string) => email === people.owner,
  asksPasskey = true,
  /** Whether it asks for the first passkey before it takes another one. */
  guards = true,
  blank = false,
) {
  /** A new kitshn starts without the approvals of 3.0, and the first look at its data changes it over. */
  let combined = false;
  const tokens = new Set<string>();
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
      if (url.pathname === "/cdn-cgi/access/authorized")
        return go("/", `CF_Authorization=${url.searchParams.get("token")}; Path=/; Secure; HttpOnly`);
      const token = /CF_Authorization=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1] ?? "";
      if (!tokens.has(token)) return go(`https://${TEAM}/cdn-cgi/access/login/${HOST}?meta=a`);
      if (url.pathname === "/lost") return html("", 500);
      if (url.pathname !== "/api/state")
        return html(`${combined ? '<meta name="kitshn-identity" content="1">' : ""}<title>kitshn</title><div id="root"></div>
          <script>fetch("/lost?secret=1");
          if (!${blank}) setTimeout(() => (root.innerHTML = "<h2>Private</h2><p>Cloudflare edge</p>"), 300);</script>`);
      if (request.headers.has("kitshn-identity") !== combined)
        return Response.json({ error: "Combined approvals changed. Reload the page." }, { status: 403 });
      combined = true;
      const headers = { "cf-access-jwt-assertion": token, "kitshn-identity": "1" };
      return cloudflare.visit(url.pathname, { headers });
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
    const enters = async () => {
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
              location.href = "/verified?who=${who}";
            }</script>`)
        : html(`<title>MFA</title>No authentication methods set up
            <a href="https://example.com/">Learn more about MFA</a><a href="/?who=${who}">Set up MFA</a>`);
    // As the real one answered on 1 January 2027, in an account where nobody turned it on.
    if (url.pathname === "/" && !hasLauncher())
      return html(
        "<title>Access: App Launcher</title>Welcome! Please contact your administrator to enable the Access App Launcher application for your organization",
      );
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
      return html(`Your applications<a href="https://${HOST}/op/passkey">kitshn passkey</a><button onclick="menu.hidden = false">Account</button>
        <div id="menu" hidden><a href="/devices?look=1">Account</a></div>`);
    if (url.pathname === "/devices" && url.searchParams.has("look"))
      return html("<h1>Your account</h1><p>MFA devices</p><p>Unnamed Authenticator</p>");
    if (url.pathname === "/AddMfaDevice" && guards && passkeys.has(who))
      return html(`<body>Use your device's biometrics to continue.<button onclick="verify()">Verify with biometrics</button><script>
        const verify = () => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32) } });</script>`);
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
    if (!lets(email)) return html("<title>Forbidden</title>No access", 403);
    if (url.searchParams.get("state") === "launcher") return go("/home", `team=${email}; Path=/; Secure`);
    return go(`/${asksPasskey ? "cdn-cgi/access/2fa" : "verified"}?who=${email}`);
  };
  return {
    answer,
    withKey,
    passkeys,
    get: (url: string, init: RequestInit) => answer(new Request(url, init)),
  };
}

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

it("gives the owner the map, and nobody else, and goes with the clean-up", async () => {
  const all = await installed();
  const { account, login } = all;
  const admin = cloudflare.lists["apps"]!.find(({ name }) => name === "kitshn admin")!;
  const ours = cloudflare.lists["identity_providers"]!.find(({ name }) => name === LOGIN_NAME)!;
  expect(admin["allowed_idps"]).toContain(ours.id);

  const said: string[] = [];
  const good = access(all);
  // What an owner meets after the installer alone.
  await expect(
    provesLogin(HOST, login, people, await browserFor(good.answer), quiet, good.get, 3_000),
  ).rejects.toThrow(/there is no passkey[^]*contact your administrator to enable the Access App Launcher/);
  expect(await account.addLauncher()).toBe(true);
  expect(await account.addLauncher()).toBe(false);
  good.withKey.length = 0;
  // At first some places of Cloudflare do not know the new address yet.
  const late = <T extends unknown[]>(times: number, answer: (...asked: T) => Promise<Response>) => {
    let left = times;
    return async (...asked: T) =>
      left-- > 0 ? new Response("error code: 1042", { status: 404 }) : answer(...asked);
  };
  // And once more in the middle of the way, as on 1 January 2027: when the owner comes back with the passkey.
  let first = true;
  const halfway = async (request: Request) => {
    if (!first || new URL(request.url).pathname !== "/cdn-cgi/access/authorized") return good.answer(request);
    first = false;
    return nothing();
  };
  const browser = await browserFor(late(2, halfway));
  await provesLogin(HOST, login, people, browser, (line) => said.push(line), late(2, good.get), 3_000);
  expect(said).toContain("  /api/state answered 404 2 times before 302.");
  expect(said).toContain(
    `  Cloudflare has no kitshn at ${HOST}/cdn-cgi/access/authorized yet. The browser opens the map again, time 1.`,
  );
  expect(said).toContain("  A changed token: refused by Cloudflare with 302.");
  expect(said.filter((line) => line.startsWith("ok:"))).toHaveLength(6);
  expect(said.join("\n")).toMatch(/page of kitshn: GET \/lost 500\n/);
  expect(said.join("\n")).not.toContain("secret");
  expect(said.join("\n")).toMatch(
    /pressed: Login\n[^]*The list of devices does not ask .*Your account MFA devices Unnamed Authenticator/,
  );
  expect(said).toContain("  kitshn asks for a reload, as its page does.");
  const picture = /A picture: (.+)/.exec(said.join("\n"))![1]!;
  expect(readFileSync(picture).length).toBeGreaterThan(100);
  rmSync(dirname(picture), { recursive: true });
  expect(said.join("\n")).toMatch(
    /page: Use your device's biometrics to continue. ?Verify with biometrics\nok: Cloudflare asks for the first/,
  );
  expect(said.join("\n")).toMatch(
    /pressed: Set up MFA[^]*pressed: Biometrics[^]*pressed: Register biometrics[^]*pressed: Save/,
  );
  expect(said.join("\n")).not.toMatch(/pressed: (Add another|Account|Cancel)/);
  // Nobody else ever gets it.
  expect(good.withKey.length).toBeGreaterThan(2);
  expect(new Set(good.withKey)).toEqual(new Set([login.host]));

  await account.clean(quiet, 0);
  expect(await account.list()).toEqual([]);
}, 240_000);

it("fails at the end when the owner gets a second passkey, and at once for a stranger or a token without a seal", async () => {
  const all = await installed();
  const { login } = all;
  await all.account.addLauncher();
  const careless = access(all, undefined, true, false);
  const rest: string[] = [];
  await expect(
    provesLogin(
      HOST,
      login,
      people,
      await browserFor(careless.answer),
      (line) => rest.push(line),
      careless.get,
      3_000,
    ),
  ).rejects.toThrow(
    "A FINDING: a browser without the first passkey registers another one, and that opens the map",
  );
  // The stranger and the changed token came first.
  expect(rest.at(-1)).toMatch(/^ok: a token with a later end/);
  const everybody = access(all, () => true);
  await expect(
    provesLogin(HOST, login, people, await browserFor(everybody.answer), quiet, everybody.get, 3_000),
  ).rejects.toThrow("A FINDING: the stranger is not refused");
  // Somewhere the seal of a token counts for nothing.
  const blind = async (url: string, init: RequestInit) =>
    new Headers(init.headers).has("cookie") ? Response.json({ rooms: [{}] }) : blinded.get(url, init);
  const blinded = access(all);
  await expect(
    provesLogin(HOST, login, people, await browserFor(blinded.answer), quiet, blind, 3_000),
  ).rejects.toThrow("A changed token should be refused, and got 200");
}, 240_000);

it("says where it stopped when the map is blank, the address goes, or a passkey is missing or left over", async () => {
  const all = await installed();
  const { login } = all;
  await all.account.addLauncher();
  const white = access(all, undefined, true, true, true);
  await expect(
    provesLogin(HOST, login, people, await browserFor(white.answer), quiet, white.get, 3_000),
  ).rejects.toThrow("A FAULT of kitshn: the owner is at the map, and it stays blank");
  const without = access(all, undefined, false);
  await expect(
    provesLogin(HOST, login, people, await browserFor(without.answer), quiet, without.get, 3_000),
  ).rejects.toThrow("should ask the owner for a passkey, and says: map");
  const gone = access(all);
  const never = await browserFor(async (request) =>
    new URL(request.url).pathname === "/cdn-cgi/access/authorized" ? nothing() : gone.answer(request),
  );
  await expect(provesLogin(HOST, login, people, never, quiet, gone.get, 1_500)).rejects.toThrow(
    "THE ADDRESS WAS NEVER STABLE, which is no fault of kitshn: the browser of ana@example.com",
  );
  // An earlier run left a passkey of the owner at Cloudflare. This time nobody presses in circles.
  const before = access(all);
  before.passkeys.add(people.owner);
  const used = await browserFor(before.answer);
  await expect(provesLogin(HOST, login, people, used, quiet, before.get, 3_000)).rejects.toThrow(
    "Cloudflare still knows a passkey of ana@example.com from an earlier run",
  );
}, 240_000);

it("stops at a check for robots, and leaves the text and a picture of the page", async () => {
  const { login } = await added();
  const browser = await browserFor(async () =>
    html(
      '<title>Just a moment...</title>Verify you are human<a href="data:image/png,x">b</a><a href="/a?secret=1" data-code="secret">a</a><input value="secret"><div style="cursor: pointer">Box</div><script>"secret"</script>',
    ),
  );
  const error = await provesLogin(HOST, login, people, browser, quiet, fetch, 1_000).catch(
    (each: Error) => each,
  );
  const { message } = error as Error;
  expect(message).toMatch(
    /did not get to the provider and back[^]*200 kitshn[^]*check for robots[^]*Verify you are human/,
  );
  expect(message).not.toMatch(/secret|data:/);
  expect(message).toMatch(
    /can press:\n  a role=- "b"\n  a role=- "a"\n  input role=- ""\n  div role=- "Box"\n/,
  );
  const folder = /picture are in (.+)$/.exec(message)![1]!;
  const saved = readFileSync(join(folder, "page.html"), "utf8");
  expect(saved).toContain('<a href="/a">a</a>');
  expect(saved).not.toMatch(/secret|data:/);
  expect(readFileSync(join(folder, "page.txt"), "utf8")).toContain("Verify you are human");
  expect(readFileSync(join(folder, "page.png")).length).toBeGreaterThan(100);
  rmSync(folder, { recursive: true });
}, 60_000);

it.each<[string, () => Response, string | RegExp]>([
  ["a refusal of kitshn itself", () => Response.json({ ok: false }, { status: 403 }), "A FINDING"],
  ["the map", () => Response.json({ rooms: [{}] }), "A FINDING"],
  [
    "a 404 for good",
    () => new Response("error code: 1042", { status: 404, headers: { server: "cloudflare" } }),
    /^THE ADDRESS WAS NEVER STABLE, .*answered 404 \d+ times, at last with "error code: 1042"\.$/,
  ],
  [
    "a 404 of kitshn itself",
    () => new Response("There is no page here.", { status: 404, headers: { server: "cloudflare" } }),
    /should be refused, and got 404, asked with a token that has exp, email[^]*before that: [1-9]\d* times[^]*server: cloudflare\n  body: There is no page here\.$/,
  ],
])(
  "tells what a login before the passkey gets: %s",
  async (_, gets, why) => {
    const all = await added();
    const { answer } = access(all);
    const early = `h.${Buffer.from(JSON.stringify({ exp: 1, email: people.owner })).toString("base64url")}.s`;
    // Here the address of kitshn has a token already when Cloudflare asks for the passkey.
    const browser = await browserFor(async (request) => {
      const given = await answer(request);
      if (new URL(request.url).host === HOST)
        given.headers.append("set-cookie", `CF_Authorization=${early}; Path=/; Secure`);
      return given;
    });
    const get = async () => gets();
    const error = await provesLogin(HOST, all.login, people, browser, quiet, get, 1_500).catch(
      (each: Error) => each,
    );
    expect((error as Error).message).toMatch(why);
    expect((error as Error).message).not.toContain(people.owner);
    expect((error as Error).message).not.toContain(early);
  },
  60_000,
);

it("says of a token only the names of its claims and its times", () => {
  const token = `h.${Buffer.from(JSON.stringify({ email: "ana@example.com", exp: 0 })).toString("base64url")}.s`;
  expect(claimsOf(token)).toBe("with a token that has email, exp (exp 1970-01-01T00:00:00.000Z)");
  expect(claimsOf("broken")).toBe("with a token that nobody can read");
});

it("presses nothing at a check for robots on the way to the passkey", async () => {
  const all = await added();
  await all.account.addLauncher();
  const { answer, get } = access(all);
  const asked: string[] = [];
  const browser = await browserFor(async (request) => {
    const { pathname } = new URL(request.url);
    asked.push(pathname);
    if (pathname !== "/AddMfaDevice") return answer(request);
    return html("<body>Verify you are human<button onclick=\"location.href = '/pressed'\">Verify</button>");
  });
  const said: string[] = [];
  await expect(
    provesLogin(HOST, all.login, people, browser, (line) => said.push(line), get, 3_000),
  ).rejects.toThrow(/there is no passkey[^]*check for robots/);
  expect(said.join()).toContain("pressed: Set up MFA");
  expect(asked).not.toContain("/pressed");
}, 60_000);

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
  expect(await token(config["client_secret"]!)).toBe(400);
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
