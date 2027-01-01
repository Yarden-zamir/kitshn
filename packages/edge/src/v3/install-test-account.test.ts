import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_NAME,
  changes,
  finish,
  look,
  MARKER,
  TestAccount,
  update,
} from "../../scripts/test-account.ts";
import { longer, provesLogin } from "../../scripts/test-sign-in.ts";
import { buildRelease, LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";

/** The script for the real test account (`scripts/test-account.ts`), here against an account on this computer. */

const HOST = "kitshn.studio.workers.dev";
const release = releaseFolder();
beforeAll(() => buildRelease(release), 120_000);
afterAll(() => rmSync(release.dir, { recursive: true, force: true }));

let cloudflare: LocalCloudflare;
const quiet = () => {};
/** What Access answers in front of the map. */
const login = new Response(null, {
  status: 302,
  headers: { location: "https://t.cloudflareaccess.com/cdn-cgi/access/login" },
});
const open = (id = "acc", token = "cfat_token") => TestAccount.open(token, id, cloudflare.url, [0, 0]);
beforeEach(async () => {
  cloudflare = (await new LocalCloudflare(release.tarball, "acc", HOST).start()).becomeNew(ACCOUNT_NAME);
});
afterEach(() => cloudflare.stop());

describe("the hard stop", () => {
  it("refuses the token of a person", async () => {
    await expect(open("acc", "token")).rejects.toThrow("not one that an account owns");
  });
  const answers = (path: string, result: unknown) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      new URL(input).pathname === `/api${path}`
        ? Response.json({ success: true, result })
        : real(input, init)) as typeof fetch;
    return () => void (globalThis.fetch = real);
  };
  const ours = { id: "acc", name: ACCOUNT_NAME };
  it.each([
    ["another ID", "other", "/none", null, "does not belong to the account"],
    [
      "another account behind it",
      "acc",
      "/accounts",
      [{ id: "b", name: ACCOUNT_NAME }],
      "reaches another account",
    ],
    ["no ID", "", "/none", null, "is missing"],
    [
      "a token that this account does not know",
      "acc",
      "/accounts/acc/tokens/verify",
      null,
      "does not belong",
    ],
    ["two accounts", "acc", "/accounts", [ours, { id: "b", name: "b" }], "reaches 2 accounts"],
    ["another name", "acc", "/accounts", [{ id: "acc", name: "Home" }], "its name is not"],
    ["a domain", "acc", "/zones", [{ id: "zone" }], "it has a domain"],
  ])("refuses %s before it changes anything", async (_, id, path, result, why) => {
    const restore = answers(path, result);
    await expect(open(id).finally(restore)).rejects.toThrow(why);
    expect(cloudflare.writes).toEqual([]);
  });
});

it("installs kitshn from nothing, and leaves the account empty", async () => {
  const account = await open();
  expect(await account.list()).toEqual([]);
  await account.mark();
  await expect(account.mark()).rejects.toThrow("not empty");
  const { PATH: _, ...settings } = await account.settings(release.dir);
  const { status, text } = await cloudflare.install(settings);
  expect(status, text).toBe(0);
  expect((await cloudflare.map("ana@example.com")).status).toBe(200);
  await (await cloudflare.bucket()).put("files/a", "a");
  // The version comes from the real Worker. Only the login in front of the map is Cloudflare's.
  const stranger = (async (url: string) =>
    new URL(url).pathname === "/" ? login : cloudflare.open(url)) as unknown as typeof fetch;
  await expect(look(HOST, stranger, 0)).resolves.toBe(cloudflare.variable("KITSHN_VERSION"));

  const gone: string[] = [];
  await account.clean((line) => gone.push(line));
  expect(gone[0]).toBe("goes: Worker kitshn");
  expect(gone).toContain("goes: login method kitshn Email one-time code");
  expect(gone.slice(-2)).toEqual([`goes: KV namespace ${MARKER}`, "The account is empty."]);
  expect(await account.list()).toEqual([]);
  expect((await account.everything()).map(({ type }) => type)).toEqual(["cloudflare"]);
}, 180_000);

it.each([
  ["apps", { id: "x", name: "Wiki" }, 'application "Wiki"'],
  ["scripts", { id: "kitshnish" }, 'Worker "kitshnish"'],
  ["namespaces", { id: "n", title: "notes" }, 'KV namespace "notes"'],
  ["identity_providers", { id: "o", name: "", type: "okta" }, 'login method "" (okta)'],
])("removes nothing at all while there is something unknown in %s", async (list, row, named) => {
  cloudflare.lists[list]!.push(row);
  cloudflare.lists["policies"]!.push({ id: "p", name: "kitshn machines" });
  const account = await open();
  await expect(account.clean(quiet)).rejects.toThrow(named);
  expect(cloudflare.writes).toEqual([]);
});

it.each([
  ["namespaces", true],
  ["buckets", true],
  ["buckets", false],
])("finds something unknown behind the first page of %s too, with a total: %s", async (what, total) => {
  const all = Array.from({ length: 51 }, (_, n) => {
    const name = n === 50 ? "notes" : `kitshn-${n}`;
    return { id: name, name, title: name };
  });
  if (what === "buckets") await (await open()).mark();
  else all[0] = { id: "m", name: MARKER, title: MARKER };
  const before = cloudflare.writes.length;
  const account = await open();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    if (init?.method !== "GET" || !pathname.endsWith("/" + what)) return real(input, init);
    // As Cloudflare documents them: neither says how many pages there are, and only R2 has a cursor.
    const from =
      what === "buckets" ? Number(searchParams.get("cursor")) : (Number(searchParams.get("page")) - 1) * 50;
    const rows = all.slice(from, from + 50);
    return Response.json({
      success: true,
      result: what === "buckets" ? { buckets: rows } : rows,
      result_info: {
        per_page: 50,
        ...(total && { total_count: 51 }),
        ...(what === "buckets" && from === 0 && { cursor: "50" }),
      },
    });
  }) as typeof fetch;
  await expect(account.clean(quiet).finally(() => void (globalThis.fetch = real))).rejects.toThrow('"notes"');
  expect(cloudflare.writes.slice(before)).toEqual([]);
});

it("never empties a kitshn that this script did not install, whatever its name and ID say", async () => {
  // Somebody's own kitshn, in an account that passes the hard stop.
  const installed = await cloudflare.install({});
  expect(installed.status, installed.text).toBe(0);
  const before = cloudflare.writes.length;
  const account = await open();
  await expect(account.clean(quiet)).rejects.toThrow(
    'did not install the kitshn here, so nothing went: Worker "kitshn"',
  );
  await expect(account.mark()).rejects.toThrow("not empty");
  expect(cloudflare.writes.slice(before).filter((write) => !write.startsWith("PUT"))).toEqual([]);
  expect((await cloudflare.map("ana@example.com")).status).toBe(200);
}, 180_000);

it.each([".", ".."])("deletes nothing in a bucket with an object called %s", async (key) => {
  const account = await open();
  await account.mark();
  await fetch(`${cloudflare.url}/accounts/acc/r2/buckets`, { method: "POST", body: "{}" });
  await (await cloudflare.bucket()).put("a", "a");
  await (await cloudflare.bucket()).put(key, "odd");
  await expect(account.clean(quiet, 0)).rejects.toThrow(`an object called "${key}"`);
  expect(cloudflare.writes.filter((write) => write.startsWith("DELETE"))).toEqual([]);
});

it("goes on where an earlier clean-up stopped, because the marker goes last", async () => {
  const account = await open();
  await account.mark();
  cloudflare.lists["policies"]!.push({ id: "p", name: "kitshn machines" });
  cloudflare.lists["apps"]!.push({ id: "a", name: "kitshn admin" });
  cloudflare.lists["identity_providers"]!.push({
    id: "k",
    name: "kitshn Email one-time code",
    type: "onetimepin",
  });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.method === "DELETE" && input.endsWith("/policies/p")) throw new Error("connection lost");
    return real(input, init);
  }) as typeof fetch;
  await expect(account.clean(quiet, 0).finally(() => void (globalThis.fetch = real))).rejects.toThrow(
    "connection lost",
  );
  // What Cloudflare refuses does not keep the rest from going.
  expect((await account.list()).map(({ name }) => name)).toEqual(["kitshn machines", MARKER]);
  await account.clean(quiet);
  expect(await account.list()).toEqual([]);
});

it("leaves what Cloudflare itself made, and a tunnel that is gone already", async () => {
  cloudflare.lists["apps"]!.push({ id: "l", name: "App Launcher", type: "app_launcher" });
  cloudflare.lists["identity_providers"]!.push({ id: "pin", name: "", type: "onetimepin" });
  cloudflare.lists["cfd_tunnel"]!.push({ id: "t", name: "kitshn box", deleted_at: "2027-01-01" });
  await (await open()).clean(quiet);
  expect(cloudflare.writes).toEqual([]);
});

it("names each list that it cannot read, and all that is missing, in one go", async () => {
  const account = await open();
  expect(await account.missing()).toEqual([]);
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    /buckets|custom_pages|subdomain|organizations/.test(input)
      ? Response.json({ success: false, errors: [{ message: "not on" }] }, { status: 403 })
      : real(input, init)) as typeof fetch;
  try {
    await expect(account.list()).rejects.toThrow(/custom_pages.*not on\n.*buckets.*not on/);
    expect(await account.missing()).toHaveLength(2);
  } finally {
    globalThis.fetch = real;
  }
});

describe("a bad time of Cloudflare", () => {
  /** Answers instead of Cloudflare as long as `bad` gives something. */
  const during = async <T>(
    bad: (method: string, path: string) => Response | null,
    work: () => Promise<T>,
  ) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      bad(init?.method ?? "GET", new URL(input).pathname) ?? real(input, init)) as typeof fetch;
    return work().finally(() => void (globalThis.fetch = real));
  };
  const gateway = () => new Response("<html>504</html>", { status: 504 });
  const filled = async () => {
    const account = await open();
    await account.mark();
    cloudflare.lists["policies"]!.push({ id: "p", name: "kitshn machines" });
    return account;
  };

  it.each<[string, () => Response]>([
    ["a 504", gateway],
    ["a 429", () => new Response("{}", { status: 429 })],
    [
      "a lost connection",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("reads again after %s, and empties the account", async (_, answer) => {
    const account = await filled();
    let left = 1;
    const said: string[] = [];
    const bad = (method: string, path: string) =>
      method === "GET" && path.endsWith("/access/service_tokens") && left-- > 0 ? answer() : null;
    expect(await during(bad, () => finish(account, "The update is good.", (line) => said.push(line)))).toBe(
      true,
    );
    expect(left).toBeLessThan(0);
    expect(said[0]).toBe("The update is good.");
    expect(await account.list()).toEqual([]);
  });

  it("deletes nothing while a list fails for good, and keeps the result apart from that", async () => {
    const account = await filled();
    const before = cloudflare.writes.length;
    const said: string[] = [];
    let asked = 0;
    const bad = (_: string, path: string) =>
      path.endsWith("/access/service_tokens") ? (asked++, gateway()) : null;
    expect(await during(bad, () => finish(account, "The update is good.", (line) => said.push(line)))).toBe(
      false,
    );
    // The first look and the clean-up, with three tries each.
    expect(asked).toBe(6);
    expect(said[0]).toBe("The update is good.");
    expect(said.at(-1)).toMatch(/^The clean-up FAILED[^]*service_tokens.*504/);
    expect(cloudflare.writes.slice(before)).toEqual([]);
  });

  it("never repeats a write blindly: what went in spite of a 504 is not deleted again", async () => {
    const account = await filled();
    const deleted: string[] = [];
    const bad = (method: string, path: string) => {
      if (method !== "DELETE") return null;
      deleted.push(path.split("/").at(-1)!);
      if (!path.endsWith("/policies/p")) return null;
      cloudflare.lists["policies"]!.length = 0;
      return gateway();
    };
    await during(bad, () => account.clean(quiet, 0));
    expect(deleted.filter((id) => id === "p")).toHaveLength(1);
    expect(await account.list()).toEqual([]);
  });
});

it("looks at the new kitshn as a stranger, and says what it saw when that is wrong", async () => {
  const answers = (map: Response, version = "edge-1\n") =>
    (async (url: string) =>
      url.endsWith("/deploy/version") ? new Response(version) : map.clone()) as unknown as typeof fetch;
  await expect(look(HOST, answers(login), 0)).resolves.toBe("edge-1");
  await expect(look(HOST, answers(login, "<p>nothing here yet</p>"), 0)).rejects.toThrow("nothing here yet");
  await expect(look(HOST, answers(new Response("the map")), 0)).rejects.toThrow("without a login: the map");
  await expect(look(HOST, answers(new Response(null, { status: 500 })), 0)).rejects.toThrow("500");
  const unknown = (async () => {
    throw new TypeError("fetch failed", { cause: new Error("no such host") });
  }) as unknown as typeof fetch;
  await expect(look(HOST, unknown, 0)).rejects.toThrow("no such host");
});

describe("an update of a used kitshn", () => {
  const USED = join(import.meta.dirname, "../../test/copies/used/3.0.txt");
  const used = readFileSync(USED, "utf8");
  type Tables = Record<string, { columns: string[]; rows: unknown[][] }>;
  const changed = (change: (tables: Tables) => void) => {
    const copy = JSON.parse(used) as { tables: Tables };
    change(copy.tables);
    return JSON.stringify(copy);
  };

  it("brings the copy in, updates, and finds everything as it was", async () => {
    const account = await open();
    await account.mark();
    const said: string[] = [];
    const verdict = await update(
      account,
      USED,
      release.dir,
      {
        // Both are the Worker of this source. Only the real account has the builds of two versions.
        from: "edge-bbbbbbbbbbbb",
        to: "edge-bbbbbbbbbbbb",
        install: async (_, env = {}) => {
          const { PATH: _path, KITSHN_BUNDLE: _bundle, ...settings } = await account.settings(release.dir);
          const { status, text } = await cloudflare.install({ ...settings, ...env });
          expect(status, text).toBe(0);
        },
        look: async (version) => {
          expect(await (await cloudflare.open(`https://${HOST}/deploy/version`)).text()).toBe(version + "\n");
          return version;
        },
        watchMs: 0,
      },
      (line) => said.push(line),
    );
    expect(said).toEqual([
      "ok: kitshn bbbbbbbbbbbb runs after the update, and asks a stranger for a login.",
      expect.stringContaining("not checked: the log of the Worker"),
      expect.stringMatching(/^ok: nothing else changed in \d+ Rooms, 15 cards, \d+ Members and 20 shares\.$/),
    ]);
    expect(verdict).toContain("nobody checked the log");
    await account.clean(quiet, 0);
    expect(await account.list()).toEqual([]);
  }, 180_000);

  it.each([
    ["a card that is missing", changed(({ cards }) => void cards!.rows.pop()), [], "gone in cards"],
    ["a share that changed", changed(({ wires }) => void (wires!.rows[0]![4] = "view")), [], "new in wires"],
    ["a table that is missing", changed((tables) => void delete tables["values"]), [], "gone in values"],
    ["an error in the log", used, ["v3 alarm failed"], "logged an error: v3 alarm failed"],
  ])("fails for %s", async (_, after, errors, why) => {
    const account = {
      copy: async (reason: string) => (reason === "daily" ? used : after),
      errors: async () => ({ errors }),
    } as unknown as TestAccount;
    const run = { from: "edge-a", to: "edge-b", install: async () => {}, look: async () => "b", watchMs: 0 };
    await expect(update(account, USED, release.dir, run, quiet)).rejects.toThrow(why);
  });

  it("compares no empty copy, and takes the time of a copy for no change", () => {
    expect(changes(used, used.replace(/,"at":"[^"]+"/, ',"at":"2027-01-04T00:00:00.000Z"'))).toEqual([]);
    expect(() =>
      changes(
        used,
        changed(({ cards }) => void (cards!.rows = [])),
      ),
    ).toThrow("holds no cards");
  });

  const line = (level: string, message: string, outcome = "ok") => ({
    $metadata: { level, message },
    $workers: { outcome },
  });
  it.each([
    ["an empty log", [], { notChecked: "the log holds nothing of this time" }],
    ["only notes", [line("info", "a")], { errors: [] }],
    ["errors", [line("info", "a"), line("error", "b"), line("error", "b")], { errors: ["b"] }],
    ["a Worker that broke", [line("info", "c", "exceededCpu")], { errors: ["c"] }],
  ])("reads %s", async (_, log, result) => {
    cloudflare.log = log;
    expect(await (await open()).errors(0)).toEqual(result);
  });

  it("names the right that the token needs for the log, and never calls that good", async () => {
    const account = await open();
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ success: false, errors: [{ message: "Forbidden" }] }, { status: 403 })) as typeof fetch;
    const result = await account.errors(0).finally(() => void (globalThis.fetch = real));
    expect(result).toEqual({ notChecked: expect.stringContaining("Workers Observability > Edit") });
  });
});

describe("a login without a person", () => {
  const TEAM = "team.cloudflareaccess.com";
  const people = { owner: "ana@example.com", stranger: "bob@example.com" };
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

  /**
   * Access by its documentation: a page with the login methods, the three requests to the provider, and the cookie of the
   * application. Only the real account shows that Cloudflare does the same. `lets`: whom it lets in.
   */
  function access({ login, config, ask }: Added, lets = (email: string) => email === people.owner) {
    const tokens = new Set<string>();
    const asked: { host: string; key: string | null }[] = [];
    const go = (to: string, cookie?: string) =>
      new Response(null, { status: 302, headers: { location: to, ...(cookie && { "set-cookie": cookie }) } });
    const get = async (input: string, init: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const headers = new Headers(init.headers);
      asked.push({ host: url.host, key: headers.get("x-test-key") });
      if (url.host === login.host) return ask(new Request(url, { headers }));
      if (url.host === HOST) {
        if (url.pathname === "/cdn-cgi/access/authorized")
          return go("/", `CF_Authorization=${url.searchParams.get("token")}; Path=/; Secure; HttpOnly`);
        const token = /CF_Authorization=([^;]+)/.exec(headers.get("cookie") ?? "")?.[1] ?? "";
        if (!tokens.has(token)) return go(`https://${TEAM}/cdn-cgi/access/login/${HOST}?meta=a`);
        headers.set("cf-access-jwt-assertion", token);
        return cloudflare.visit(url.pathname, { headers: Object.fromEntries(headers) });
      }
      if (url.pathname.startsWith("/cdn-cgi/access/login/"))
        return new Response(
          `<title>Sign in</title><a href="/cdn-cgi/access/go?idp=cf&amp;n=1">A</a><a href="/cdn-cgi/access/go?idp=${login.id}&amp;n=1">B</a>`,
        );
      const callback = `https://${TEAM}/cdn-cgi/access/callback`;
      if (url.pathname === "/cdn-cgi/access/go") {
        const query = {
          client_id: config["client_id"]!,
          redirect_uri: callback,
          state: "s",
          nonce: "n",
          response_type: "code",
        };
        return go(`${config["auth_url"]}?${String(new URLSearchParams(query))}`);
      }
      const body = new URLSearchParams({
        code: url.searchParams.get("code")!,
        client_secret: config["client_secret"]!,
        grant_type: "authorization_code",
      });
      const given = (await (
        await ask(new Request(config["token_url"]!, { method: "POST", body }))
      ).json()) as {
        id_token: string;
      };
      const keys = (await (await ask(new Request(config["certs_url"]!))).json()) as JSONWebKeySet;
      expect(JSON.stringify(keys)).not.toContain('"d"');
      const { payload } = await jwtVerify(given.id_token, createLocalJWKSet(keys), {
        issuer: `https://${login.host}`,
        audience: config["client_id"]!,
      });
      expect(payload["nonce"]).toBe("n");
      const email = payload["email"] as string;
      if (!lets(email)) return new Response("<title>Forbidden</title>", { status: 403 });
      const token = await cloudflare.login({ email }, cloudflare.variable("ACCESS_ADMIN_AUD")!);
      tokens.add(token);
      return go(`https://${HOST}/cdn-cgi/access/authorized?token=${token}`);
    };
    return { get, asked };
  }

  it("gives the owner the map, and nobody else, and goes with the clean-up", async () => {
    const all = await added();
    const { account, login } = all;
    const { PATH: _, KITSHN_BUNDLE: _bundle, ...settings } = await account.settings(release.dir);
    const { status, text } = await cloudflare.install(settings);
    expect(status, text).toBe(0);
    expect(text).not.toContain(login.runKey);
    const admin = cloudflare.lists["apps"]!.find(({ name }) => name === "kitshn admin")!;
    expect(admin["allowed_idps"]).toContain(login.id);

    const said: string[] = [];
    const { get, asked } = access(all);
    await provesLogin(HOST, login, people, (line) => said.push(line), get);
    expect(said).toHaveLength(3);
    // Only the provider ever gets the key of the run.
    expect(asked.filter(({ key }) => key !== null).every(({ host }) => host === login.host)).toBe(true);
    expect(said.join()).not.toContain(login.runKey);

    const everybody = access(all, () => true);
    await expect(provesLogin(HOST, login, people, quiet, everybody.get)).rejects.toThrow(
      "The stranger got in",
    );
    // Somewhere the seal of a token counts for nothing.
    const blind = async (url: string, init: RequestInit) =>
      url.endsWith("/api/state") && new Headers(init.headers).get("cookie")?.includes("CF_Authorization")
        ? Response.json({ rooms: [{}] })
        : get(url, init);
    await expect(provesLogin(HOST, login, people, quiet, blind)).rejects.toThrow(
      "A changed token should be refused, and got 200",
    );

    await account.clean(quiet, 0);
    expect(await account.list()).toEqual([]);
  }, 180_000);

  it("says how far it came when Cloudflare shows something else", async () => {
    const { login } = await added();
    const page = async (url: string) =>
      new URL(url).host === HOST
        ? new Response(null, {
            status: 302,
            headers: { location: `https://${TEAM}/cdn-cgi/access/login?secret=1` },
          })
        : new Response('<title>Just a moment</title><a href="/other?secret=2">');
    const result = provesLogin(HOST, login, people, quiet, page);
    await expect(result).rejects.toThrow(/did not get in[^]*200 team[^]*Just a moment.*\/other/);
    await expect(result).rejects.not.toThrow("secret");
  });

  it("is only for people of example.com who know the key, and only at Access", async () => {
    const { login, config, ask } = await added();
    const query = { client_id: "kitshn-test", redirect_uri: `https://${TEAM}/cdn-cgi/access/callback` };
    const come = async (key: string, email: string, more: object = {}) => {
      const url = `${config["auth_url"]}?${String(new URLSearchParams({ ...query, ...more }))}`;
      return (await ask(new Request(url, { headers: { "x-test-key": key, "x-test-email": email } }))).status;
    };
    expect(await come(login.runKey, people.owner)).toBe(302);
    expect(await come("another", people.owner)).toBe(403);
    expect(await come(login.runKey, "ana@example.org")).toBe(403);
    expect(await come(login.runKey, people.owner, { redirect_uri: "https://example.com/" })).toBe(400);
    const body = new URLSearchParams({ code: "a.b.c", client_secret: config["client_secret"]! });
    expect((await ask(new Request(config["token_url"]!, { method: "POST", body }))).status).toBe(400);
    const wrong = new URLSearchParams({ code: "a.b.c", client_secret: "guess" });
    expect((await ask(new Request(config["token_url"]!, { method: "POST", body: wrong }))).status).toBe(401);
  });

  it("comes into no account without the marker", async () => {
    await expect((await open()).addLogin()).rejects.toThrow("no marker");
    expect(cloudflare.writes).toEqual([]);
  });

  it("changes the end of a token and keeps its seal", () => {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const [head, claims, seal] = longer(`h.${part({ exp: 1, email: "a" })}.s`).split(".");
    expect([head, claims, seal]).toEqual(["h", part({ exp: 86_401, email: "a" }), "s"]);
  });
});
