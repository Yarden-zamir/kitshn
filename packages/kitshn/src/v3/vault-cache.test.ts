import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { OpClient } from "./client.ts";
import type { CliIo } from "./common.ts";
import { fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";
import {
  dpapiKeychain,
  macKeychain,
  memoryKeychain,
  openVaultCache,
  refreshVaultCache,
  secretToolKeychain,
  vaultCacheDir,
  type ToolRun,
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

  it("drops the entry on a refusal or when the card keeps no cache, and never reads it after an answer", async () => {
    for (const reply of [() => refuse("no Wire", "forbidden"), inject(null)]) {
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

  it("keeps an entry until it ends, and one identity never reads the cache of another", async () => {
    const options = { origin: "https://k.example", keychain, dir, warn: () => {} };
    const mine = openVaultCache({ ...options, identity: "login:a@example.com" });
    await mine.keep({ id: "s-1", title: "Personal" }, { A: "1" }, false, 1000, 0);
    expect((await mine.find("personal", 999))?.entry.values).toEqual({ A: "1" });
    expect(await openVaultCache({ ...options, identity: "login:b@example.com" }).find("s-1", 1)).toBeNull();
    expect(await mine.find("s-1", 1000)).toBeNull();
    // The ended entry left the disk at that read.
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
    await cache.keep({ id: "s-1", title: "One" }, { A: "1" }, true, HOUR, Date.now());
    await cache.keep({ id: "s-2", title: "Two" }, { B: "2" }, false, HOUR, Date.now());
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
    expect((await cache.find("s-1", Date.now()))?.entry.values).toEqual({ A: "new" });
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
