import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_NAME, look, MARKER, TestAccount } from "../../scripts/test-account.ts";
import { buildRelease, LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";

/** The script for the real test account (`scripts/test-account.ts`), here against an account on this computer. */

const HOST = "kitshn.studio.workers.dev";
const release = releaseFolder();
beforeAll(() => buildRelease(release), 120_000);
afterAll(() => rmSync(release.dir, { recursive: true, force: true }));

let cloudflare: LocalCloudflare;
const quiet = () => {};
const open = (id = "acc", token = "cfat_token") => TestAccount.open(token, id, cloudflare.url);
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

  const gone: string[] = [];
  await account.clean((line) => gone.push(line));
  expect(gone[0]).toBe("goes: Worker kitshn");
  expect(gone).toContain("goes: login method kitshn Email one-time code");
  expect(gone.slice(-2)).toEqual([`goes: KV namespace ${MARKER}`, "The account is empty."]);
  expect(await account.list()).toEqual([]);
}, 180_000);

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
  await expect(account.clean(quiet)).rejects.toThrow(`an object called "${key}"`);
  expect(cloudflare.writes.filter((write) => write.startsWith("DELETE"))).toEqual([]);
});

it("goes on where an earlier clean-up stopped, because the marker goes last", async () => {
  const account = await open();
  await account.mark();
  cloudflare.lists["policies"]!.push({ id: "p", name: "kitshn machines" });
  cloudflare.lists["apps"]!.push({ id: "a", name: "kitshn admin" });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.method === "DELETE" && input.endsWith("/policies/p")) throw new Error("connection lost");
    return real(input, init);
  }) as typeof fetch;
  await expect(account.clean(quiet).finally(() => void (globalThis.fetch = real))).rejects.toThrow(
    "connection lost",
  );
  expect((await account.list()).map(({ name }) => name)).toEqual(["kitshn machines", MARKER]);
  await account.clean(quiet);
  expect(await account.list()).toEqual([]);
});

it("leaves what Cloudflare itself made, and a tunnel that is gone already", async () => {
  cloudflare.lists["apps"]!.push({ id: "l", name: "App Launcher", type: "app_launcher" });
  cloudflare.lists["cfd_tunnel"]!.push({ id: "t", name: "kitshn box", deleted_at: "2027-01-01" });
  await (await open()).clean(quiet);
  expect(cloudflare.writes).toEqual([]);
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
