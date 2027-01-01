import { rmSync } from "node:fs";
import { decodeJwt, createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_NAME, look, TestAccount } from "../../scripts/test-account.ts";
import { buildRelease, LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";

/** The script for the real test account (`scripts/test-account.ts`), here against an account on this computer. */

const HOST = "kitshn.studio.workers.dev";
const release = releaseFolder();
beforeAll(() => buildRelease(release), 120_000);
afterAll(() => rmSync(release.dir, { recursive: true, force: true }));

let cloudflare: LocalCloudflare;
const quiet = () => {};
const open = (id = "acc") => TestAccount.open("token", id, cloudflare.url);
beforeEach(async () => {
  cloudflare = (await new LocalCloudflare(release.tarball, "acc", HOST).start()).becomeNew(ACCOUNT_NAME);
});
afterEach(() => cloudflare.stop());

describe("the hard stop", () => {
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
    ["another ID", "other", "/none", null, "belongs to another account"],
    ["no ID", "", "/none", null, "is missing"],
    ["the token of a person", "acc", "/user/tokens/verify", { status: "active" }, "belongs to a person"],
    ["two accounts", "acc", "/accounts", [ours, { id: "b", name: "b" }], "reaches 2 accounts"],
    ["another name", "acc", "/accounts", [{ id: "acc", name: "Home" }], "its name is not"],
    ["a domain", "acc", "/zones", [{ id: "zone" }], "it has a domain"],
  ])("refuses %s before it changes anything", async (_, id, path, result, why) => {
    const restore = answers(path, result);
    await expect(open(id).finally(restore)).rejects.toThrow(why);
    expect(cloudflare.writes).toEqual([]);
  });
});

it("installs kitshn from nothing, with its own login, and leaves the account empty", async () => {
  const account = await open();
  expect(await account.list()).toEqual([]);
  const { runKey, host } = await account.addLogin();
  const { PATH: _, ...settings } = await account.settings(release.dir);
  const { status, text } = await cloudflare.install(settings);
  expect(status, text).toBe(0);
  expect(text).not.toContain(runKey);
  expect(host).toBe("kitshn-test-login.studio.workers.dev");

  // Each application with a login offers the one of the run too.
  const login = cloudflare.lists["identity_providers"]!.find((each) => each["type"] === "oidc")!;
  const people = cloudflare.lists["apps"]!.filter(
    (app) => (app["allowed_idps"] as string[] | undefined)?.length,
  );
  expect(people.length).toBeGreaterThan(1);
  for (const app of people) expect(app["allowed_idps"], String(app["name"])).toContain(login.id);
  expect((await cloudflare.map("ana@example.com")).status).toBe(200);
  await (await cloudflare.bucket()).put("files/a", "a");

  const gone: string[] = [];
  await account.clean((line) => gone.push(line));
  expect(gone[0]).toBe("goes: Worker kitshn");
  expect(gone).toContain("goes: login method kitshn test login");
  expect(gone).toContain("goes: login method kitshn Email one-time code");
  expect(gone.at(-1)).toBe("The account is empty.");
  expect(await account.list()).toEqual([]);
}, 120_000);

it.each([
  ["apps", { id: "x", name: "Wiki" }, 'application "Wiki"'],
  ["scripts", { id: "kitshnish" }, 'Worker "kitshnish"'],
  ["namespaces", { id: "n", title: "notes" }, 'KV namespace "notes"'],
])("removes nothing at all while there is something unknown in %s", async (list, row, named) => {
  cloudflare.lists[list]!.push(row);
  cloudflare.lists["policies"]!.push({ id: "p", name: "kitshn machines" });
  const account = await open();
  await expect(account.clean(quiet)).rejects.toThrow(named);
  expect(cloudflare.writes).toEqual([]);
});

it("leaves what Cloudflare itself made, and a tunnel that is gone already", async () => {
  cloudflare.lists["apps"]!.push({ id: "l", name: "App Launcher", type: "app_launcher" });
  cloudflare.lists["cfd_tunnel"]!.push({ id: "t", name: "kitshn box", deleted_at: "2027-01-01" });
  await (await open()).clean(quiet);
  expect(cloudflare.writes).toEqual([]);
});

describe("the login without a person", () => {
  /** What Cloudflare Access does with a provider, by its documentation: three requests, and the seal of the answer. */
  async function signIn(key: string | null, change: (code: string) => string = (code) => code) {
    const sent: { url: string; form: FormData }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (init?.body instanceof FormData) sent.push({ url: input, form: init.body });
      return real(input, init);
    }) as typeof fetch;
    const account = await open();
    const { runKey, host } = await account.addLogin().finally(() => void (globalThis.fetch = real));
    const { bindings } = JSON.parse(await (sent[0]!.form.get("metadata") as Blob).text()) as {
      bindings: { name: string; text: string }[];
    };
    const env = Object.fromEntries(bindings.map(({ name, text }) => [name, text]));
    // @ts-expect-error A Worker of plain JavaScript.
    const provider = (await import("../../scripts/test-login.js")).default as {
      fetch(request: Request, env: object): Promise<Response>;
    };
    const config = cloudflare.lists["identity_providers"]!.at(-1)!["config"] as Record<string, string>;
    const ask = new URL(config["auth_url"]!);
    const callback = "https://team.cloudflareaccess.com/cdn-cgi/access/callback";
    const query = {
      client_id: "kitshn-test",
      redirect_uri: callback,
      state: "s",
      nonce: "n",
      response_type: "code",
    };
    ask.search = String(new URLSearchParams(query));
    const headers = { "x-test-key": key ?? runKey, "x-test-email": "ana@example.com" };
    const page = await provider.fetch(new Request(ask, { headers }), env);
    if (page.status !== 302) return page.status;
    const back = new URL(page.headers.get("location")!);
    expect([back.origin + back.pathname, back.searchParams.get("state")]).toEqual([callback, "s"]);
    const form = {
      code: change(back.searchParams.get("code")!),
      client_secret: config["client_secret"]!,
      grant_type: "authorization_code",
    };
    const body = new URLSearchParams({ ...form, client_id: "kitshn-test", redirect_uri: callback });
    const given = await provider.fetch(new Request(config["token_url"]!, { method: "POST", body }), env);
    if (given.status !== 200) return given.status;
    const { id_token } = (await given.json()) as { id_token: string };
    const keys = (await (
      await provider.fetch(new Request(config["certs_url"]!), env)
    ).json()) as JSONWebKeySet;
    expect(JSON.stringify(keys)).not.toContain('"d"');
    await jwtVerify(id_token, createLocalJWKSet(keys), {
      issuer: `https://${host}`,
      audience: "kitshn-test",
    });
    return decodeJwt(id_token);
  }
  it("tells Access who the run says it is", async () => {
    expect(await signIn(null)).toMatchObject({ email: "ana@example.com", nonce: "n" });
  });
  it("lets nobody in without the key of the run, or with a changed code", async () => {
    expect(await signIn("another key")).toBe(403);
    expect(await signIn(null, (code) => code.slice(0, -4) + "AAAA")).toBe(400);
  });
});

it("looks at the new kitshn as a stranger, and fails when the map is open", async () => {
  const answers = (map: Response) =>
    (async (url: string) =>
      url.endsWith("/deploy/version")
        ? Response.json({ version: "edge-1" })
        : map.clone()) as unknown as typeof fetch;
  const login = new Response(null, {
    status: 302,
    headers: { location: "https://t.cloudflareaccess.com/cdn-cgi/access/login" },
  });
  await expect(look(HOST, answers(login), 0)).resolves.toBe("edge-1");
  await expect(look(HOST, answers(new Response("the map")), 0)).rejects.toThrow("without a login");
  await expect(look(HOST, answers(new Response(null, { status: 500 })), 0)).rejects.toThrow("500");
});
