import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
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
    new URL(url).pathname === "/deploy/version" ? cloudflare.open(url) : login) as unknown as typeof fetch;
  await expect(look(HOST, stranger, 0, undefined, 0)).resolves.toBe(cloudflare.variable("KITSHN_VERSION"));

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

it("removes the App Launcher that it turned on, before its policy, and no other one", async () => {
  const account = await open();
  await account.mark();
  await account.addLauncher();
  const gone: string[] = [];
  await account.clean((line) => gone.push(line), 0);
  expect(gone.map((line) => line.split(" ")[1])).toEqual(["application", "policy", "KV", "account"]);
  expect(await account.everything()).toHaveLength(1);

  await account.mark();
  cloudflare.lists["policies"]!.push(
    { id: "theirs", name: "Everybody" },
    { id: "p", name: "kitshn machines" },
  );
  const launcher = { id: "l", type: "app_launcher", policies: [{ id: "p" }, { id: "theirs" }] };
  cloudflare.lists["apps"]!.push(launcher);
  expect(await account.addLauncher()).toBe(false);
  cloudflare.lists["policies"]!.shift();
  await account.clean(quiet, 0);
  expect(cloudflare.lists["apps"]).toEqual([launcher]);
});

describe("the people of Access", () => {
  const user = (email: string, more: object = {}) => ({
    id: email,
    email,
    access_seat: true,
    passkeys: ["k1", "k2"],
    ...more,
  });

  it("removes the made-up ones with their passkeys, also without a marker, and then the list is empty", async () => {
    cloudflare.lists["users"]!.push(user("ana@example.com"), user("bob@example.com", { passkeys: [] }));
    const account = await open();
    expect((await account.list()).map(({ name, type }) => [name, type])).toEqual([
      ["ana@example.com", "a seat, passkeys: 2"],
      ["bob@example.com", "a seat, passkeys: 0"],
    ]);
    const gone: string[] = [];
    await account.clean((line) => gone.push(line), 0);
    expect(gone[0]).toBe("goes: user ana@example.com (a seat, passkeys: 2)");
    expect(cloudflare.writes).toEqual([
      ...["k1", "k2"].map(
        (id) => `DELETE /accounts/acc/access/users/ana@example.com/mfa_authenticators/${id}`,
      ),
      "DELETE /accounts/acc/access/users/ana@example.com",
      "DELETE /accounts/acc/access/users/bob@example.com",
    ]);
    expect(await account.list()).toEqual([]);
  });

  it.each(["ana@example.org", "ana@example.com.evil.net"])(
    "removes nothing while %s is there",
    async (email) => {
      cloudflare.lists["users"]!.push(user("ana@example.com"), user(email, { access_seat: false }));
      await expect((await open()).clean(quiet, 0)).rejects.toThrow(`user "${email}" (no seat, passkeys: 0)`);
      expect(cloudflare.writes).toEqual([]);
    },
  );

  it("still needs the marker for anything else", async () => {
    cloudflare.lists["users"]!.push(user("ana@example.com"));
    cloudflare.lists["policies"]!.push({ id: "p", name: "kitshn machines" });
    await expect((await open()).clean(quiet, 0)).rejects.toThrow("did not install the kitshn here");
    expect(cloudflare.writes).toEqual([]);
  });

  it("counts a made-up name without a seat as nothing, because Cloudflare can keep the name", async () => {
    cloudflare.lists["users"]!.push(user("ana@example.com", { access_seat: false }));
    expect(await (await open()).list()).toEqual([]);
  });

  it("names the right that the token lacks", async () => {
    const account = await open();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      input.includes("/access/users")
        ? Response.json({ success: false, errors: [{ message: "Forbidden" }] }, { status: 403 })
        : real(input, init)) as typeof fetch;
    await expect(account.clean(quiet, 0).finally(() => void (globalThis.fetch = real))).rejects.toThrow(
      'access/users?page=1&per_page=50: 403 Forbidden The token needs "Access: Users Write".',
    );
  });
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

it("waits until a new address stays there, and says it when it never does", async () => {
  const address = (lost: (time: number) => boolean) => {
    const start = Date.now();
    return (async (url: string) => {
      if (lost(Date.now() - start)) return new Response("error code: 1042", { status: 404 });
      return url.endsWith("/deploy/version") ? new Response("edge-1\n") : login.clone();
    }) as unknown as typeof fetch;
  };
  const start = Date.now();
  // It is there, goes once after two seconds, and then stays.
  const once = address((time) => time > 1_000 && time < 3_000);
  await expect(look(HOST, once, 20_000, undefined, 3_000)).resolves.toBe("edge-1");
  expect(Date.now() - start).toBeGreaterThan(5_900);
  const never = address((time) => time % 4_000 > 1_500);
  await expect(look(HOST, never, 6_000, undefined, 5_000)).rejects.toThrow("THE ADDRESS WAS NEVER STABLE");
}, 60_000);

it("looks at the new kitshn as a stranger, and says what it saw when that is wrong", async () => {
  const answers = (map: Response, version = "edge-1\n") =>
    (async (url: string) =>
      url.endsWith("/deploy/version") ? new Response(version) : map.clone()) as unknown as typeof fetch;
  await expect(look(HOST, answers(login), 0, undefined, 0)).resolves.toBe("edge-1");
  await expect(look(HOST, answers(login, "<p>nothing here yet</p>"), 0, undefined, 0)).rejects.toThrow(
    "nothing here yet",
  );
  await expect(look(HOST, answers(new Response("the map")), 0, undefined, 0)).rejects.toThrow(
    "without a login: the map",
  );
  await expect(look(HOST, answers(new Response(null, { status: 500 })), 0, undefined, 0)).rejects.toThrow(
    "500",
  );
  // The map asks for a login already, and the address behind it is not there yet.
  const half = (async (url: string) =>
    url.endsWith("/api/state")
      ? new Response("error code: 1042", { status: 404 })
      : answers(login)(url)) as unknown as typeof fetch;
  await expect(look(HOST, half, 0, undefined, 0)).rejects.toThrow("404  error code: 1042");
  const unknown = (async () => {
    throw new TypeError("fetch failed", { cause: new Error("no such host") });
  }) as unknown as typeof fetch;
  await expect(look(HOST, unknown, 0, undefined, 0)).rejects.toThrow("no such host");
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
