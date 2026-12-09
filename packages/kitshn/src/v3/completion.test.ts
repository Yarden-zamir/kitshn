import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { opClient } from "./client.ts";
import { AskedError, type CliIo } from "./common.ts";
import {
  ASKED_TTL_MS,
  CACHE_TTL_MS,
  cachedSource,
  completeLines,
  completionScript,
  planCompletion,
  stateNames,
  type NameSource,
  type Shell,
} from "./completion.ts";
import { fakeKitshn, run, type FakeKitshn } from "./testkit.ts";

let dir: string;
let server: FakeKitshn | undefined;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "kitshn-complete-"))));
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const has = (program: string) => spawnSync(program, ["-c", "exit 0"]).status === 0;

describe("kitshn completion <shell>", () => {
  it("prints a script that calls kitshn __complete, and that each shell parses", async () => {
    for (const shell of ["zsh", "bash", "fish"] as const) {
      const out: string[] = [];
      expect(
        await runCli(["completion", shell], {
          env: {},
          cwd: "/",
          out: (line) => out.push(line),
          err: () => {},
          write: () => {},
        }),
      ).toBe(EXIT.ok);
      expect(out.join("\n")).toBe(completionScript(shell));
      expect(completionScript(shell)).toContain(`__complete --shell ${shell} --`);
      if (!has(shell)) continue;
      const file = join(dir, `kitshn.${shell}`);
      writeFileSync(file, completionScript(shell));
      const parsed = spawnSync(shell, ["-n", file], { encoding: "utf8" });
      expect(parsed.status, parsed.stderr).toBe(0);
    }
  });

  it.skipIf(!has("bash"))("fills COMPREPLY in bash from the lines of __complete", () => {
    const file = join(dir, "kitshn.bash");
    writeFileSync(file, completionScript("bash"));
    const script = [
      `source ${JSON.stringify(file)}`,
      // A stand-in for the program, as COMP_WORDS[0] names it.
      `kitshn() { [ "$1 $2 $3 $4 $5 $6" = "__complete --shell bash -- vault l" ] && printf 'list\\n:nospace\\n'; }`,
      "COMP_WORDS=(kitshn vault l); COMP_CWORD=2",
      "_kitshn",
      `printf '%s\\n' "\${COMPREPLY[@]}"`,
    ].join("\n");
    const ran = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(ran.stdout).toBe("list\n");
  });
});

const plan = (...words: string[]) => planCompletion(words, "app");

describe("what a Tab completes", () => {
  it("completes commands, subcommands, flags and fixed values from the registry", () => {
    expect(plan("va").candidates.map((each) => each.value)).toContain("vault");
    expect(plan("va").candidates.map((each) => each.value)).not.toContain("__complete");
    expect(plan("vault", "").candidates.map((each) => each.value)).toEqual([
      "list",
      "run",
      "get",
      "set",
      "delete",
    ]);
    expect(plan("vault", "--").candidates.map((each) => each.value)).toEqual([
      "--raw",
      "--server",
      "--passkey",
      "--intent",
      "--help",
    ]);
    expect(plan("stats", "box", "--window", "").candidates.map((each) => each.value)).toEqual([
      "1h",
      "6h",
      "24h",
    ]);
    expect(plan("completion", "").candidates.map((each) => each.value)).toEqual(["zsh", "bash", "fish"]);
    expect(plan("help", "vau").candidates.map((each) => each.value)).toContain("vault");
    // The daemon binary completes its own commands too.
    expect(planCompletion(["sta"], "daemon").candidates.map((each) => each.value)).toContain("status");
    expect(plan("sta").candidates.map((each) => each.value)).not.toContain("status");
  });

  it("asks kitshn for the names that a word takes, with the word before it", () => {
    expect(plan("vault", "get", "").dynamic).toEqual({ kind: "store" });
    expect(plan("vault", "get", "personal", "").dynamic).toEqual({ kind: "store-key", store: "personal" });
    expect(plan("do", "").dynamic).toEqual({ kind: "action-card" });
    expect(plan("do", "web", "").dynamic).toEqual({ kind: "action", card: "web" });
    expect(plan("run", "").dynamic).toEqual({ kind: "machine" });
    expect(plan("send", "a.txt", "").dynamic).toEqual({ kind: "machine" });
    expect(plan("logs", "").dynamic).toEqual({ kind: "card" });
    expect(plan("op", "").dynamic).toEqual({ kind: "op" });
    expect(plan("tool", "call", "").dynamic).toEqual({ kind: "tool" });
    expect(plan("share", "3000", "--room", "").dynamic).toEqual({ kind: "room" });
    expect(plan("clip", "--to", "").dynamic).toEqual({ kind: "machine" });
    expect(plan("ssh-agent", "--target", "").dynamic).toEqual({ kind: "machine" });
    expect(plan("asks", "wait", "").dynamic).toEqual({ kind: "ask" });
    expect(plan("run", "box", "--secrets", "a,b").dynamic).toEqual({ kind: "stores" });
    expect(plan("run", "box", "--secrets", "a,b").prefix).toBe("a,");
  });

  it("lets the shell complete paths, and completes nothing after -- or for an unknown command", () => {
    expect(plan("send", "").files).toBe("files");
    expect(plan("deploy", "--dir", "").files).toBe("dirs");
    expect(plan("cp", "").files).toBe("files");
    expect(plan("cp", "").dynamic).toEqual({ kind: "machine-path" });
    expect(plan("run", "box", "--", "").candidates).toEqual([]);
    expect(plan("run", "box", "--", "").dynamic).toBeNull();
    expect(plan("nope", "").candidates).toEqual([]);
  });

  it("reads --server and --as-machine of the line, before or after the command", () => {
    expect(plan("--server", "https://a.example", "vault", "list", "")).toMatchObject({
      server: "https://a.example",
      asMachine: false,
    });
    expect(planCompletion(["--as-machine", "run", ""], "daemon")).toMatchObject({
      command: "run",
      asMachine: true,
      dynamic: { kind: "machine" },
    });
    expect(plan("vault", "--server=https://b.example", "get", "")).toMatchObject({
      server: "https://b.example",
      dynamic: { kind: "store" },
    });
  });
});

const STATE = {
  places: [
    { placeId: "p-box", name: "box", connected: true, protocol: "v3" },
    { placeId: "p-pi", name: "pi", connected: false, protocol: "v3" },
    { placeId: "p-pi2", name: "pi", connected: true, protocol: "v3" },
  ],
  rooms: [{ id: "r-home", name: "Home" }],
  cards: [
    {
      id: "s-personal",
      kind: "secret-store",
      title: "Personal Tokens",
      roomId: "r-home",
      body: { hidden: "body-secret" },
    },
    { id: "v-flags", kind: "value-store", title: "Flags", roomId: "r-home", body: {} },
    {
      id: "web",
      kind: "compose-app",
      title: "Web",
      roomId: "r-home",
      body: {
        actions: { migrate: { title: "Run migrations", run: ["npm", "run", "migrate"], level: "use" } },
      },
    },
  ],
  myAsks: [{ id: "ask-1", op: "card.move", text: "move web" }],
  asksToAnswer: [],
};

const source = (calls: string[] = []): NameSource => ({
  state: async () => (
    calls.push("state"),
    stateNames(
      opClient(
        "https://kit.example",
        async () => ({}),
        async () => Response.json({ ok: true, data: STATE }),
      ),
    )
  ),
  keys: async (cardId) => (
    calls.push(`keys ${cardId}`),
    cardId === "s-personal" ? ["GITHUB_TOKEN", "NPM_TOKEN"] : []
  ),
  tools: async () => (calls.push("tools"), [{ value: "state.read", about: "Read the map" }]),
});

const lines = (shell: Shell, words: readonly string[], names: NameSource | null = source()) =>
  completeLines(words, shell, "app", names === null ? null : () => names);

describe("names from kitshn", () => {
  it("completes machines, cards with Actions, Actions, stores, keys, ops, Rooms and Asks", async () => {
    // A name that two machines share completes as the place id, so the command finds the one meant.
    expect(await lines("zsh", ["run", ""])).toEqual(["box\tonline", "p-pi\toffline", "p-pi2\tonline"]);
    expect(await lines("zsh", ["do", ""])).toEqual(["web\tWeb (1 Actions)"]);
    expect(await lines("fish", ["do", "web", ""])).toEqual(["migrate\tRun migrations"]);
    expect(await lines("zsh", ["vault", "get", ""])).toEqual([
      "personal-tokens\tPersonal Tokens",
      "flags\tFlags",
    ]);
    expect(await lines("bash", ["vault", "get", "personal-tokens", "G"])).toEqual(["GITHUB_TOKEN"]);
    expect(await lines("bash", ["op", ""])).toEqual(["state.read"]);
    expect(await lines("zsh", ["share", "3000", "--room", ""])).toEqual(["Home\tr-home"]);
    expect(await lines("zsh", ["asks", "wait", ""])).toEqual(["ask-1\tmove web"]);
    expect(await lines("bash", ["run", "box", "--secrets", "flags,p"])).toEqual([
      "flags,personal-tokens",
      ":nospace",
    ]);
    expect(await lines("bash", ["cp", "b"])).toEqual(["box:", ":files", ":nospace"]);
  });

  it("completes what it knows by itself when kitshn fails, is slow, or no server is named", async () => {
    const broken: NameSource = {
      state: () => Promise.reject(new Error("offline")),
      keys: () => Promise.reject(new Error("offline")),
      tools: () => Promise.reject(new Error("offline")),
    };
    expect(await lines("bash", ["ssh", ""], broken)).toEqual([]);
    expect(await lines("bash", ["jobs", ""], broken)).toEqual(["logs", "attach", "stop"]);
    expect(await lines("bash", ["send", ""], null)).toEqual([":files"]);
    const slow: NameSource = { ...broken, state: () => new Promise(() => {}) };
    const started = Date.now();
    expect(await completeLines(["run", ""], "bash", "app", () => slow, 50)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("keeps the body of each card out of the names", async () => {
    expect(JSON.stringify(await source().state())).not.toContain("body-secret");
  });
});

describe("the completion cache", () => {
  it("answers a Tab within the TTL from a 0600 file, and asks kitshn again after it", async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    const cached = cachedSource(source(calls), join(dir, "cache"), "key", () => now);
    await cached.state();
    await cached.state();
    await cached.keys("s-personal");
    await cached.keys("s-personal");
    expect(calls).toEqual(["state", "keys s-personal"]);
    now += CACHE_TTL_MS;
    await cached.state();
    expect(calls).toEqual(["state", "keys s-personal", "state"]);
    expect(statSync(join(dir, "cache")).mode & 0o777).toBe(0o700);
    for (const file of readdirSync(join(dir, "cache")))
      expect(statSync(join(dir, "cache", file)).mode & 0o777).toBe(0o600);
  });

  it("stops a lookup that kitshn answered with an Ask for an hour, so Tabs make no more Asks", async () => {
    let now = 0;
    let loads = 0;
    const asking: NameSource = {
      ...source(),
      state: async () => {
        loads++;
        throw new AskedError("waits");
      },
    };
    const cached = cachedSource(asking, dir, "key", () => now);
    await expect(cached.state()).rejects.toThrow(AskedError);
    now += CACHE_TTL_MS * 10;
    await expect(cached.state()).rejects.toThrow(AskedError);
    expect(loads).toBe(1);
    now = ASKED_TTL_MS;
    await expect(cached.state()).rejects.toThrow(AskedError);
    expect(loads).toBe(2);
  });
});

describe("kitshn __complete", () => {
  const io = (out: string[], err: string[], env: CliIo["env"]): CliIo => ({
    env: { XDG_CACHE_HOME: join(dir, "cache"), ...env },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    login: { read: async () => null, write: async () => "none" },
  });

  it("completes names with the credentials of the CLI, and caches names only, never values", async () => {
    server = await fakeKitshn((call) => {
      if (call.path === "/op/state.read") return run(STATE);
      if (call.path === "/op/stores.list")
        return run({
          kind: "value-store",
          keys: [{ key: "MODE" }],
          values: { MODE: "value-secret" },
          previewValues: {},
        });
      return {
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "state.read", description: "Read\nmore" }] },
        },
      };
    });
    const out: string[] = [];
    const err: string[] = [];
    const env = { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" };
    expect(
      await runCli(["__complete", "--shell", "zsh", "--", "vault", "get", "flags", ""], io(out, err, env)),
    ).toBe(EXIT.ok);
    expect(out).toEqual(["MODE"]);
    expect(await runCli(["__complete", "--shell", "fish", "--", "tool", "call", ""], io(out, err, env))).toBe(
      EXIT.ok,
    );
    expect(out.at(-1)).toBe("state.read\tRead");
    expect(err).toEqual([]);
    expect(server.calls[0]?.headers["cf-access-client-id"]).toBe("id");
    const cache = join(dir, "cache", "kitshn", "complete");
    const saved = readdirSync(cache)
      .map((file) => readFileSync(join(cache, file), "utf8"))
      .join("\n");
    expect(saved).toContain("MODE");
    expect(saved).not.toContain("value-secret");
    expect(saved).not.toContain('secret"');
    // The next Tab reads the cache.
    const before = server.calls.length;
    await runCli(["__complete", "--shell", "zsh", "--", "vault", "get", "flags", ""], io([], err, env));
    expect(server.calls.length).toBe(before);
  });

  it("prints no error and exits 0 offline or signed out", async () => {
    server = await fakeKitshn(() => run(STATE));
    const url = server.url;
    await server.close();
    server = undefined;
    for (const env of [
      { KITSHN_SERVER: url, KITSHN_TOKEN: "id:secret" },
      { KITSHN_SERVER: "https://kit.example" },
      {},
    ]) {
      const out: string[] = [];
      const err: string[] = [];
      expect(await runCli(["__complete", "--shell", "bash", "--", "jobs", ""], io(out, err, env))).toBe(
        EXIT.ok,
      );
      expect(out).toEqual(["logs", "attach", "stop"]);
      expect(err).toEqual([]);
    }
  });
});
