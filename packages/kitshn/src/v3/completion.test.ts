import { LEVELS } from "@kitshn/core/client";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { readState } from "./remote.ts";
import { opClient } from "./client.ts";
import { AskedError, type CliIo } from "./common.ts";
import {
  ASKED_TTL_MS,
  CACHE_TTL_MS,
  cacheDir,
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

const shells = ["zsh", "bash", "fish"] as const;
const installed = new Set(shells.filter((shell) => spawnSync(shell, ["-c", "exit 0"]).status === 0));

describe("kitshn completion <shell>", () => {
  it("prints a script that calls kitshn __complete, and that each shell parses", async () => {
    for (const shell of shells) {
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
      if (!installed.has(shell)) continue;
      const file = join(dir, `kitshn.${shell}`);
      writeFileSync(file, completionScript(shell));
      const parsed = spawnSync(shell, ["-n", file], { encoding: "utf8" });
      expect(parsed.status, parsed.stderr).toBe(0);
    }
  });

  /** The script of `shell` run with a stand-in program that prints `output`, then `then`. */
  const runScript = (shell: "bash" | "zsh", output: string, setup: string[], then: string[]) => {
    const file = join(dir, `kitshn.${shell}`);
    writeFileSync(file, completionScript(shell));
    writeFileSync(join(dir, "output"), output);
    const script = [
      ...(shell === "zsh" ? ["compdef() { :; }"] : []),
      `source ${JSON.stringify(file)}`,
      // A stand-in for the program, as the first word names it.
      `kitshn() { cat ${JSON.stringify(join(dir, "output"))}; }`,
      ...setup,
      ...then,
    ].join("\n");
    return spawnSync(shell, ["-c", script], { encoding: "utf8", cwd: dir });
  };

  it.skipIf(!installed.has("bash"))(
    "quotes each name in bash, so a name never runs as code or splits on Enter",
    () => {
      const names = ["list", "my room", "$(touch PWNED)", "a;touch PWNED2", ":files"];
      const ran = runScript(
        "bash",
        `:nospace\n${names.join("\n")}\n`,
        ["COMP_WORDS=(kitshn vault ''); COMP_CWORD=2", "_kitshn"],
        [
          `printf '%s\\n' "\${COMPREPLY[@]}"`,
          // What Enter runs: each completed word, as the shell reads it back.
          `for word in "\${COMPREPLY[@]}"; do eval "printf '<%s>\\n' $word"; done`,
        ],
      );
      expect(ran.stderr).toBe("");
      const lines = ran.stdout.trim().split("\n");
      expect(lines.slice(0, 5)).toEqual([
        "list",
        "my\\ room",
        "\\$\\(touch\\ PWNED\\)",
        "a\\;touch\\ PWNED2",
        ":files",
      ]);
      expect(lines.slice(5)).toEqual(names.map((name) => `<${name}>`));
      expect(readdirSync(dir)).not.toContain("PWNED");
      expect(readdirSync(dir)).not.toContain("PWNED2");
    },
  );

  it.skipIf(!installed.has("bash"))(
    "quotes hostile remote machine names in bash even in the :files branch (cp)",
    () => {
      writeFileSync(join(dir, "local.txt"), "ok");
      const names = ["$(touch PWNED1):", "`touch PWNED2`:", "x$HOME:", "my box:"];
      const ran = runScript(
        "bash",
        `:files nospace\n${names.join("\n")}\n`,
        ["COMP_WORDS=(kitshn cp ''); COMP_CWORD=2", "_kitshn"],
        [`for word in "\${COMPREPLY[@]}"; do eval "printf '<%s>\\n' $word"; done`],
      );
      expect(ran.stderr).toBe("");
      const evaluated = ran.stdout.trim().split("\n");
      for (const name of names) expect(evaluated).toContain(`<${name}>`);
      expect(evaluated).toContain("<local.txt>");
      expect(readdirSync(dir)).not.toContain("PWNED1");
      expect(readdirSync(dir)).not.toContain("PWNED2");
    },
  );

  it.skipIf(!installed.has("zsh"))(
    "escapes backslashes and colons for _describe in zsh, and reads the header apart",
    () => {
      const ran = runScript(
        "zsh",
        `:nospace\na\\b\tback slash\nbox:\tonline\n:files\n`,
        [
          "words=(kitshn cp ''); CURRENT=3",
          `_describe() { print -rl -- "$@" "\${(@P)4}"; }`,
          "_files() { print files; }",
        ],
        ["_kitshn"],
      );
      expect(ran.stderr).toBe("");
      expect(ran.stdout.split("\n")).toEqual([
        "-t",
        "kitshn",
        "kitshn",
        "items",
        "-S",
        "",
        "a\\\\b:back slash",
        "box\\::online",
        "\\:files",
        "",
      ]);
    },
  );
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
  members: [{ id: "m-alex", name: "Alex" }],
  places: [
    { placeId: "p-box", name: "box", connected: true, protocol: "v3" },
    { placeId: "p-pi", name: "pi", connected: false, protocol: "v3" },
    { placeId: "p-pi2", name: "pi", connected: true, protocol: "v3" },
  ],
  rooms: [{ id: "r-home", name: "Home" }],
  cards: [
    {
      id: "s-personal",
      look: "vault",
      name: "Personal Tokens",
      roomId: "r-home",
      capabilities: { values_meta: { version: 1, config: { hidden: "config-secret" }, grantedBy: null } },
    },
    {
      id: "v-flags",
      look: "vault",
      name: "Flags",
      roomId: "r-home",
      capabilities: {
        values_meta: { version: 1, config: { keys: { MODE: { value: "value-secret" } } }, grantedBy: null },
      },
    },
    {
      id: "s-my",
      look: "vault",
      name: "my store",
      roomId: "r-home",
      capabilities: { values_meta: { version: 1, config: {}, grantedBy: null } },
    },
    {
      id: "web",
      look: "compose",
      name: "Web",
      roomId: "r-home",
      capabilities: {
        workload: { version: 1, config: { driver: "compose" }, grantedBy: null },
        actions: {
          version: 1,
          config: { migrate: { title: "Run migrations", run: ["npm", "run", "migrate"], level: "use" } },
          grantedBy: null,
        },
      },
    },
  ],
  myAsks: [{ id: "ask-1", op: "exec.run", text: 'run curl -H "Authorization: Bearer abc" on box' }],
  asksToAnswer: [],
};

const source = (calls: string[] = []): NameSource => ({
  state: async () => (
    calls.push("state"),
    stateNames(
      await readState(
        opClient(
          "https://kit.example",
          async () => ({}),
          async () => Response.json({ ok: true, data: STATE }),
        ),
      ),
    )
  ),
  keys: async (cardId) => (
    calls.push(`keys ${cardId}`),
    cardId === "s-personal" ? ["GITHUB_TOKEN", "NPM_TOKEN"] : cardId === "s-my" ? ["MINE"] : []
  ),
  tools: async () => (calls.push("tools"), [{ value: "state.read", about: "Read the map" }]),
  asks: async () => (calls.push("asks"), [{ id: "ask-1", op: "exec.run" }]),
});

/** The candidate lines of one Tab, and its header apart. */
const tab = async (shell: Shell, words: readonly string[], names: NameSource | null = source()) => {
  const [header, ...lines] = await completeLines(words, shell, "app", names === null ? null : () => names);
  return { header, lines };
};
const lines = async (shell: Shell, words: readonly string[], names: NameSource | null = source()) =>
  (await tab(shell, words, names)).lines;

describe("names from kitshn", () => {
  it("resolves unannotated cards by title, prefers exact IDs and skips ambiguous names", async () => {
    const calls: string[] = [];
    const names = source(calls);
    const state = await names.state();
    const card = state.cards.find((item) => item.id === "web")!;
    const lookup = {
      ...names,
      state: async () => ({
        ...state,
        cards: [
          ...state.cards,
          { ...card, id: "flags", title: "Build App" },
          { ...card, id: "second", title: "Web" },
        ],
      }),
    };
    for (const word of ["build-app", "flags", "Web"]) await lines("bash", ["vault", "get", word, ""], lookup);
    expect(calls).toEqual(["state", "keys flags", "keys flags"]);
  });

  it("offers access forms and levels offline, then visible IDs and operation names", async () => {
    expect(await lines("bash", ["access", ""], null)).toEqual(["grant", "edit", "revoke"]);
    expect(await lines("bash", ["access", "grant", "--level", ""], null)).toEqual(LEVELS);
    expect(await lines("bash", ["access", "w"])).toEqual(["web"]);
    expect(await lines("bash", ["access", "grant", "w"])).toEqual(["web"]);
    expect(await lines("bash", ["access", "edit", ""])).toEqual([]);
    expect(await lines("bash", ["access", "edit", "wire", "--op", ""])).toEqual(["state.read"]);
    const names = {
      ...source(),
      members: async () => STATE.members,
      tools: async () =>
        ["action.run", "secrets.read", "values.read", "card.move"].map((value) => ({ value })),
    };
    expect(await lines("bash", ["access", "edit", "wire", "--op", ""], names)).toEqual(["card.move"]);
    expect(await lines("bash", ["access", "edit", "wire", "--approver", ""], names)).toEqual(["m-alex"]);
  });

  it("completes machines, cards with Actions, Actions, stores, keys, ops, Rooms and Asks", async () => {
    // A name that two machines share completes as the place id, so the command finds the one meant.
    expect(await lines("zsh", ["run", ""])).toEqual(["box\tonline", "p-pi\toffline", "p-pi2\tonline"]);
    expect(await lines("zsh", ["do", ""])).toEqual(["web\tWeb (1 Actions)"]);
    expect(await lines("fish", ["do", "web", ""])).toEqual(["migrate\tRun migrations"]);
    expect(await lines("zsh", ["vault", "get", ""])).toEqual([
      "personal-tokens\tPersonal Tokens",
      "flags\tFlags",
      "my-store\tmy store",
    ]);
    expect(await lines("bash", ["vault", "get", "personal-tokens", "G"])).toEqual(["GITHUB_TOKEN"]);
    // A quoted word names the same store as the shell will pass it.
    for (const word of ["'my store'", '"my store"', "my\\ store"])
      expect(await lines("bash", ["vault", "get", word, ""])).toEqual(["MINE"]);
    expect(await lines("bash", ["op", ""])).toEqual(["state.read"]);
    expect(await lines("zsh", ["share", "3000", "--room", ""])).toEqual(["Home\tr-home"]);
    // An Ask shows its op, never its text, which can hold a whole command line.
    expect(await lines("zsh", ["asks", "wait", ""])).toEqual(["ask-1\texec.run"]);
    expect(await tab("bash", ["run", "box", "--secrets", "flags,p"])).toEqual({
      header: ":nospace",
      lines: ["flags,personal-tokens"],
    });
    expect(await tab("bash", ["cp", "b"])).toEqual({ header: ":files nospace", lines: ["box:"] });
    expect(await tab("bash", ["vault", ""])).toEqual({
      header: ":",
      lines: ["list", "run", "get", "set", "delete"],
    });
  });

  it("leaves every control character out of names and descriptions", async () => {
    const hostile: NameSource = {
      ...source(),
      state: async () => ({
        machines: [{ id: "p1", name: "box\u001b]0;pwned\u0007\nsecond\tline\u009b", connected: true }],
        cards: [],
        rooms: [{ id: "r\u001b[31m", name: ":files" }],
      }),
    };
    expect(await lines("zsh", ["run", ""], hostile)).toEqual(["box]0;pwnedsecondline\tonline"]);
    // A Room named like a directive stays a candidate: directives live only in the header.
    expect(await tab("zsh", ["share", "3000", "--room", ""], hostile)).toEqual({
      header: ":",
      lines: [":files\tr[31m"],
    });
  });

  it("completes what it knows by itself when kitshn fails, is slow, or no server is named", async () => {
    const broken: NameSource = {
      state: () => Promise.reject(new Error("offline")),
      keys: () => Promise.reject(new Error("offline")),
      tools: () => Promise.reject(new Error("offline")),
      asks: () => Promise.reject(new Error("offline")),
    };
    expect(await lines("bash", ["ssh", ""], broken)).toEqual([]);
    expect(await lines("bash", ["jobs", ""], broken)).toEqual(["logs", "attach", "stop"]);
    expect(await tab("bash", ["send", ""], null)).toEqual({ header: ":files", lines: [] });
    const slow: NameSource = { ...broken, state: () => new Promise(() => {}) };
    const started = Date.now();
    expect(await completeLines(["run", ""], "bash", "app", () => slow, 50)).toEqual([":"]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("keeps the configs of each card and every Ask out of the state names", async () => {
    const names = JSON.stringify(await source().state());
    expect(names).not.toContain("config-secret");
    expect(names).not.toContain("Bearer");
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
    await cached.asks();
    await cached.asks();
    expect(calls).toEqual(["state", "keys s-personal", "keys s-personal", "asks", "asks"]);
    now += CACHE_TTL_MS;
    await cached.state();
    expect(calls.at(-1)).toBe("state");
    expect(statSync(join(dir, "cache")).mode & 0o777).toBe(0o700);
    const files = readdirSync(join(dir, "cache"));
    expect(files).toHaveLength(1);
    for (const file of files) expect(statSync(join(dir, "cache", file)).mode & 0o777).toBe(0o600);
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

  it.skipIf(process.platform === "win32")(
    "narrows a wide folder, never follows a symlink, ignores a future entry and sweeps old files",
    async () => {
      const folder = join(dir, "cache");
      mkdirSync(folder, { mode: 0o755 });
      chmodSync(folder, 0o755);
      let now = Date.now();
      const calls: string[] = [];
      const cached = cachedSource(source(calls), folder, "key", () => now);
      await cached.state();
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      const [entry] = readdirSync(folder);
      const file = join(folder, entry!);
      // A future `at` would live forever.
      writeFileSync(
        file,
        JSON.stringify({ at: now + 10 * ASKED_TTL_MS, data: { machines: [], cards: [], rooms: [] } }),
      );
      await cached.state();
      expect(calls).toEqual(["state", "state"]);
      // A symlink in place of the entry is neither read nor written through.
      const target = join(dir, "target");
      writeFileSync(target, "keep");
      rmSync(file);
      symlinkSync(target, file);
      now += CACHE_TTL_MS;
      await cached.state();
      expect(readFileSync(target, "utf8")).toBe("keep");
      expect(statSync(file).isFile()).toBe(true);
      // A file that no Tab reads any more goes on the next write.
      const stale = join(folder, "old-entry.json");
      writeFileSync(stale, "{}");
      const old = (now - 2 * ASKED_TTL_MS) / 1000;
      utimesSync(stale, old, old);
      now += CACHE_TTL_MS;
      await cached.state();
      expect(readdirSync(folder)).not.toContain("old-entry.json");
    },
  );

  it("takes XDG_CACHE_HOME only as an absolute path", () => {
    expect(cacheDir({ XDG_CACHE_HOME: "/x" }, "linux", "/h")).toBe(join("/x", "kitshn"));
    expect(cacheDir({ XDG_CACHE_HOME: "relative" }, "linux", "/h")).toBe(join("/h", ".cache", "kitshn"));
    expect(cacheDir({}, "darwin", "/h")).toBe(join("/h", "Library", "Caches", "kitshn"));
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

  it("refreshes authorized key names and ignores stale annotations", async () => {
    let keys = ["TOKEN", "REGION"];
    let supported = true;
    server = await fakeKitshn((call) => {
      if (call.path === "/op/state.read") return run(STATE);
      if (call.path === "/op/secrets.names") return run({ keys });
      return {
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            _meta: { "kitshn.com/discovery-scope": "scope1" },
            tools: [
              { name: "secrets.names", _meta: supported ? { "kitshn.com/passive": 1 } : {} },
              { name: "state.read", description: "Read\nmore", _meta: { "kitshn.com/passive": 1 } },
            ],
          },
        },
      };
    });
    const out: string[] = [];
    const err: string[] = [];
    const env = { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" };
    expect(
      await runCli(["__complete", "--shell", "zsh", "--", "vault", "get", "flags", ""], io(out, err, env)),
    ).toBe(EXIT.ok);
    expect(out).toEqual([":", "TOKEN", "REGION"]);
    expect(await runCli(["__complete", "--shell", "fish", "--", "tool", "call", ""], io(out, err, env))).toBe(
      EXIT.ok,
    );
    expect(out.at(-1)).toBe("state.read\tRead");
    await runCli(["__complete", "--shell", "zsh", "--", "access", "grant", "web", ""], io(out, err, env));
    expect(out.at(-1)).toBe("m-alex\tAlex");
    expect(err).toEqual([]);
    for (const call of server.calls.filter((each) => each.path.startsWith("/op/"))) {
      expect(call.headers["cf-access-client-id"]).toBe("id");
      expect(call.headers["x-kitshn-no-ask"]).toBe("1");
      expect(call.headers["x-kitshn-intent"]).toBe(encodeURIComponent("shell completion (Tab)"));
    }
    const cache = join(dir, "cache", "kitshn", "complete");
    const saved = readdirSync(cache)
      .map((file) => readFileSync(join(cache, file), "utf8"))
      .join("\n");
    expect(saved).not.toContain("TOKEN");
    expect(saved).not.toContain("REGION");
    expect(saved).not.toContain("value-secret");
    expect(saved).not.toContain('secret"');
    expect(saved).not.toContain("m-alex");
    expect(saved).not.toContain("Alex");
    expect(server.calls.map((call) => call.path)).toEqual([
      "/mcp",
      "/op/state.read",
      "/op/secrets.names",
      "/mcp",
      "/mcp",
      "/op/state.read",
    ]);
    expect(server.calls.at(-1)?.input).toEqual({ _passive: true });
    expect(server.calls[1]?.input).toEqual({ _passive: true });
    expect(server.calls[2]?.input).toEqual({ cardId: "v-flags", _passive: true });
    for (const advertised of [true, false]) {
      supported = advertised;
      keys = advertised ? [] : ["OLD_SERVER"];
      const before = server.calls.length;
      const next: string[] = [];
      await runCli(["__complete", "--shell", "zsh", "--", "vault", "get", "flags", ""], io(next, err, env));
      expect(next).toEqual([":"]);
      expect(server.calls.slice(before).map((c) => c.path)).toEqual(
        advertised ? ["/mcp", "/op/secrets.names"] : ["/mcp"],
      );
    }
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
      expect(out).toEqual([":", "logs", "attach", "stop"]);
      expect(err).toEqual([]);
    }
  });
});
