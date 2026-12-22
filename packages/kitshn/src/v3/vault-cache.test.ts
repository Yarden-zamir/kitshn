import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { OpClient } from "./client.ts";
import type { CliIo } from "./common.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";
import { KeychainUnavailable, type ToolRun } from "./login.ts";
import {
  dpapiKeychain,
  macKeychain,
  memoryKeychain,
  openVaultCache,
  readThrough,
  refreshVaultCache,
  secretToolKeychain,
  vaultCacheDir,
} from "./vault-cache.ts";

const STATE = run({
  rooms: [{ id: "r-home", name: "Home" }],
  cards: [
    {
      id: "s-personal",
      look: "vault",
      name: "Personal",
      roomId: "r-home",
      placeId: null,
      capabilities: { values_meta: { config: { offlineCacheTtl: "1h" } } },
    },
  ],
  places: [],
});
const HOUR = 3_600_000;
const VALUES = { TOKEN: "t0ps3cret-value", USER: "me" };

let server: FakeKitshn;
let answer: (call: Recorded) => Reply;
let offline: boolean;
let dir: string;
let keychain: ReturnType<typeof memoryKeychain>;
let err: string[];
let bytes: string;

/** What `secrets.inject` answers for the keys asked, with the cache TTL of the card. */
const inject =
  (ttl: number | null, values: Record<string, string> = VALUES) =>
  (call: Recorded): Reply => {
    const keys = (call.input as { keys: string[] | null }).keys;
    const picked = keys === null ? values : Object.fromEntries(keys.map((key) => [key, values[key]!]));
    return run({ values: picked, offlineCacheTtlMs: ttl });
  };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-vault-cache-"));
  keychain = memoryKeychain();
  offline = false;
  answer = inject(HOUR);
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? STATE : answer(call)));
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A network failure as Node's fetch reports it. */
const unreachable = () =>
  Promise.reject(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  );

async function cli(argv: readonly string[], extra: Partial<CliIo> = {}) {
  err = [];
  bytes = "";
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", XDG_CONFIG_HOME: dir },
    cwd: dir,
    out: () => {},
    err: (line) => err.push(line),
    write: (chunk) => void (bytes += new TextDecoder().decode(chunk)),
    fetch: (url, init) => (offline ? unreachable() : fetch(url, init)),
    vaultKeychain: keychain,
    ...extra,
  });
}

const cacheFiles = () => {
  const folder = join(dir, "kitshn", "vault-cache");
  return existsSync(folder) ? readdirSync(folder) : [];
};

describe("the offline vault cache", () => {
  it("keeps what kitshn answers, encrypted, and reads it only while kitshn is unreachable", async () => {
    expect(await cli(["vault", "get", "personal", "TOKEN"])).toBe(EXIT.ok);
    expect(bytes).toBe(VALUES.TOKEN);
    expect(keychain.secrets.size).toBe(1);
    const [file] = cacheFiles();
    expect(readFileSync(join(dir, "kitshn", "vault-cache", file!), "utf8")).not.toContain(VALUES.TOKEN);

    offline = true;
    expect(await cli(["vault", "get", "personal", "TOKEN"])).toBe(EXIT.ok);
    expect(bytes).toBe(VALUES.TOKEN);
    expect(err.join("\n")).toMatch(/offline cache, which keeps it until \d{4}-\d\d-\d\dT/);
    // A key that no online read cached, and a run that needs every key, stay unreachable.
    expect(await cli(["vault", "get", "personal", "USER"])).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("holds no live copy of personal");
    expect(await cli(["vault", "run", "personal", "--", "true"])).toBe(EXIT.failed);
  });

  it("serves a whole card to vault run after a full read", async () => {
    const dump = `require("fs").writeFileSync("env.json", JSON.stringify({ TOKEN: process.env.TOKEN, USER: process.env.USER }))`;
    expect(await cli(["vault", "run", "personal", "--", process.execPath, "-e", dump])).toBe(EXIT.ok);
    offline = true;
    rmSync(join(dir, "env.json"));
    expect(await cli(["vault", "run", "Personal", "--", process.execPath, "-e", dump])).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(join(dir, "env.json"), "utf8"))).toEqual(VALUES);
  });

  it("drops the entry on a refusal, an Ask or a card that keeps no cache, and never reads it after an answer", async () => {
    for (const reply of [() => refuse("no Wire", "forbidden"), () => ask("a1"), inject(null)]) {
      answer = inject(HOUR);
      expect(await cli(["vault", "get", "personal", "TOKEN"])).toBe(EXIT.ok);
      expect(cacheFiles()).toHaveLength(1);
      answer = reply;
      await cli(["vault", "get", "personal", "TOKEN"]);
      expect(cacheFiles()).toEqual([]);
      expect(keychain.secrets.size).toBe(0);
    }
    // An HTTP answer with no op result (Access, a 500) is an answer too: no fallback, and the entry goes.
    answer = inject(HOUR);
    await cli(["vault", "get", "personal", "TOKEN"]);
    expect(cacheFiles()).toHaveLength(1);
    answer = () => ({ json: "not an op result", status: 502 });
    expect(await cli(["vault", "get", "personal", "TOKEN"])).toBe(EXIT.failed);
    expect(err.join("\n")).not.toContain("offline cache");
    expect(cacheFiles()).toEqual([]);
  });

  it("vault set and vault delete drop the entry of the card", async () => {
    for (const argv of [
      ["vault", "set", "personal", "TOKEN"],
      ["vault", "delete", "personal", "TOKEN"],
    ]) {
      answer = inject(HOUR);
      await cli(["vault", "get", "personal", "TOKEN"]);
      expect(cacheFiles()).toHaveLength(1);
      answer = () => run({});
      expect(await cli(argv, { stdin: async () => "new", stdinTTY: false })).toBe(EXIT.ok);
      expect(cacheFiles()).toEqual([]);
    }
  });

  it("ends each key on its own: a read of some keys never extends another, and a run needs a live full read", async () => {
    const options = { origin: "https://k.example", keychain, dir, warn: () => {} };
    const mine = openVaultCache({ ...options, identity: "login:a@example.com" });
    const card = { id: "s-1", title: "Personal" };
    await mine.keep(card, { values: { A: "1", B: "2" }, secretKeys: new Set(["A"]) }, true, 1000, 0);
    await mine.keep(card, { values: { A: "1b" }, secretKeys: new Set(["A"]) }, false, 1000, 500);
    // The cache keeps which key is a secret, so an offline `vault run` masks only it.
    expect(await mine.lookup("personal", ["A"], 999)).toEqual({
      values: { A: "1b" },
      secretKeys: new Set(["A"]),
      expiresAt: 1500,
    });
    expect(await mine.lookup("s-1", null, 999)).toEqual({
      values: { A: "1b", B: "2" },
      secretKeys: new Set(["A"]),
      expiresAt: 1000,
    });
    expect(
      await openVaultCache({ ...options, identity: "login:b@example.com" }).lookup("s-1", ["A"], 1),
    ).toBeNull();
    expect(await mine.lookup("s-1", ["B"], 1000)).toBeNull();
    expect(await mine.lookup("s-1", null, 1000)).toBeNull();
    expect((await mine.lookup("s-1", ["A"], 1000))?.values).toEqual({ A: "1b" });
    expect(await mine.lookup("s-1", ["A"], 1500)).toBeNull();
    // The ended entry left the disk at that read.
    expect(readdirSync(dir)).toEqual([]);
  });

  it("misses and keeps the file while the keychain cannot answer; a key that does not open it deletes it", async () => {
    let locked = false;
    const flaky = {
      ...keychain,
      get: async (account: string) => {
        if (locked) throw new KeychainUnavailable("security failed (exit 36)");
        return keychain.get(account);
      },
    };
    const cache = openVaultCache({
      origin: "https://k.example",
      identity: "token:id",
      keychain: flaky,
      dir,
      warn: () => {},
    });
    await cache.keep(
      { id: "s-1", title: "One" },
      { values: { A: "1" }, secretKeys: new Set() },
      true,
      HOUR,
      0,
    );
    locked = true;
    expect(await cache.lookup("s-1", ["A"], 1)).toBeNull();
    expect(readdirSync(dir)).toHaveLength(1);
    locked = false;
    expect((await cache.lookup("s-1", ["A"], 1))?.values).toEqual({ A: "1" });
    const [account] = [...keychain.secrets.keys()];
    keychain.secrets.set(account!, "cd".repeat(32));
    expect(await cache.lookup("s-1", ["A"], 1)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refreshVaultCache reads each entry online again: kept, or dropped on a refusal", async () => {
    const env = { XDG_CONFIG_HOME: dir };
    const cache = openVaultCache({
      origin: "https://k.example",
      identity: "token:id",
      keychain,
      dir: vaultCacheDir(env),
      warn: () => {},
    });
    const read = (values: Record<string, string>) => ({ values, secretKeys: new Set<string>() });
    await cache.keep({ id: "s-1", title: "One" }, read({ A: "1" }), true, HOUR, Date.now());
    await cache.keep({ id: "s-2", title: "Two" }, read({ B: "2" }), false, HOUR, Date.now());
    const calls: unknown[] = [];
    const client = {
      server: "https://k.example/x",
      call: async (_name: string, input: { cardId: string }) => {
        calls.push(input);
        return input.cardId === "s-1"
          ? { ok: true, data: { values: { A: "new" }, offlineCacheTtlMs: HOUR } }
          : { ok: false, error: { code: "forbidden", message: "no Wire" } };
      },
    } as unknown as OpClient;
    expect(await refreshVaultCache({ client, identity: "token:id", env, keychain })).toEqual({
      kept: 1,
      dropped: 1,
    });
    expect(calls).toEqual([
      { cardId: "s-1", keys: null },
      { cardId: "s-2", keys: ["B"] },
    ]);
    expect(Object.keys(await cache.entries(Date.now()))).toEqual(["s-1"]);
    expect((await cache.lookup("s-1", null, Date.now()))?.values).toEqual({ A: "new" });
  });

  it("does nothing, with one line, when the keychain tool is missing", async () => {
    const missing: ToolRun = async () => ({ code: -1, stdout: "" });
    expect(await cli(["vault", "get", "personal", "TOKEN"], { vaultKeychain: macKeychain(missing) })).toBe(
      EXIT.ok,
    );
    expect(bytes).toBe(VALUES.TOKEN);
    expect(err).toEqual(["kitshn: no offline vault cache here: security is missing."]);
    expect(cacheFiles()).toEqual([]);
  });
});

describe("the keychain adapters", () => {
  it("tell a missing item from a keychain that cannot answer", async () => {
    const answering =
      (code: number, stderr = ""): ToolRun =>
      async () => ({ code, stdout: "", stderr });
    expect(await macKeychain(answering(44)).get("0a1b")).toBeNull();
    await expect(macKeychain(answering(36)).get("0a1b")).rejects.toBeInstanceOf(KeychainUnavailable);
    expect(await secretToolKeychain(answering(1)).get("0a1b")).toBeNull();
    await expect(
      secretToolKeychain(answering(1, "Cannot autolaunch D-Bus without X11")).get("0a1b"),
    ).rejects.toBeInstanceOf(KeychainUnavailable);
  });

  const SECRET = "ab".repeat(32);
  const recorder = (stdout = "") => {
    const calls: { command: string; args: readonly string[]; input: string }[] = [];
    const runTool: ToolRun = async (command, args, input = "") => {
      calls.push({ command, args, input });
      return { code: 0, stdout };
    };
    return { calls, runTool };
  };

  it("never put the secret into argv", async () => {
    const mac = recorder(SECRET);
    expect(await macKeychain(mac.runTool).set("0a1b", SECRET)).toBe(true);
    const linux = recorder();
    expect(await secretToolKeychain(linux.runTool).set("0a1b", SECRET)).toBe(true);
    const folder = mkdtempSync(join(tmpdir(), "kitshn-dpapi-"));
    const windows = recorder("01000000d08c9ddf-blob");
    expect(await dpapiKeychain(folder, windows.runTool).set("0a1b", SECRET)).toBe(true);
    await dpapiKeychain(folder, windows.runTool).get("0a1b");
    for (const { calls } of [mac, linux, windows])
      for (const call of calls) expect(call.args.join(" ")).not.toContain(SECRET);
    expect(mac.calls[0]).toMatchObject({ command: "security", args: ["-i"] });
    expect(mac.calls[0]!.input).toContain(`-w ${SECRET}`);
    expect(linux.calls[0]!.input).toBe(SECRET);
    expect(windows.calls[0]!.input).toBe(SECRET);
    // The DPAPI blob goes to a file of the user, and back to PowerShell on stdin.
    expect(readFileSync(join(folder, "0a1b.dpapi"), "utf8")).toBe("01000000d08c9ddf-blob");
    expect(windows.calls[1]!.input).toBe("01000000d08c9ddf-blob");
    rmSync(folder, { recursive: true, force: true });
  });
});

it("uses absolute per-key bounds and never returns an incomplete full read", async () => {
  const cache = openVaultCache({
    dir,
    origin: "https://kit.example.com",
    identity: "a",
    keychain,
    warn: () => {},
  });
  const client = {
    call: async () => ({
      ok: true,
      data: {
        values: { A: "a", B: "b" },
        secretKeys: ["A"],
        offlineCacheTtlMs: 10,
        offlineCacheUntil: { A: 10, B: 40 },
      },
    }),
  } as unknown as OpClient;
  await readThrough(client, cache, { id: "store", title: "Store" }, ["A", "B"], 1);
  expect(await cache.lookup("store", ["A"], 10)).toBeNull();
  expect(await cache.lookup("store", ["B"], 10)).toEqual({
    values: { B: "b" },
    secretKeys: new Set(),
    expiresAt: 40,
  });
  expect(await cache.lookup("store", ["B"], 40)).toBeNull();
});
