import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { CliIo, LocalSignal } from "./common.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

const STATE = {
  rooms: [
    { id: "r-home", name: "Home" },
    { id: "r-work", name: "Work" },
  ],
  cards: [
    {
      id: "s-personal",
      look: "vault",
      name: "Personal",
      roomId: "r-home",
      placeId: null,
      capabilities: { values_meta: { config: {} } },
    },
    {
      id: "s-shared",
      look: "vault",
      name: "Shared Tokens",
      roomId: "r-work",
      placeId: null,
      capabilities: { values_meta: { config: {} } },
    },
    {
      id: "v-flags",
      look: "vault",
      name: "Flags",
      roomId: "r-work",
      placeId: null,
      capabilities: { values_meta: { config: {} } },
    },
    {
      id: "web",
      look: "compose",
      name: "Personal",
      roomId: "r-home",
      placeId: null,
      capabilities: { workload: { config: { driver: "compose" } } },
    },
  ],
  places: [],
};

let server: FakeKitshn | undefined;
let state: Reply;
let dir: string;
let out: string[];
let err: string[];
let bytes: Buffer[];
beforeEach(() => {
  state = run(STATE);
  dir = mkdtempSync(join(tmpdir(), "kitshn-vault-"));
  out = [];
  err = [];
  bytes = [];
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function cli(argv: readonly string[], answer: (call: Recorded) => Reply, extra: Partial<CliIo> = {}) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? state : answer(call)));
  const { env, ...rest } = extra;
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", ...env },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: (chunk) => void bytes.push(Buffer.from(chunk)),
    ...rest,
  });
}

const ops = () => (server?.calls ?? []).filter((call) => call.path !== "/op/state.read");
const stdin = (text: string): Partial<CliIo> => ({ stdin: async () => text, stdinTTY: false });

describe("kitshn vault list", () => {
  it("puts names first in a terminal and keeps the tab-separated columns for pipes", async () => {
    expect(await cli(["vault", "list"], () => run(null), { stdoutTTY: true })).toBe(EXIT.ok);
    expect(out).toEqual([
      "Personal (s-personal)\tHome",
      "Shared Tokens (s-shared)\tWork",
      "Flags (v-flags)\tWork",
    ]);
    await server?.close();
    out = [];
    expect(await cli(["vault", "list"], () => run(null))).toBe(EXIT.ok);
    expect(out).toEqual([
      "s-personal\tPersonal\tHome",
      "s-shared\tShared Tokens\tWork",
      "v-flags\tFlags\tWork",
    ]);
  });

  it("says how to make a store when there is none, on stderr and only for a terminal", async () => {
    state = run({ ...STATE, cards: [] });
    expect(await cli(["vault", "list"], () => run(null), { stdoutTTY: true })).toBe(EXIT.ok);
    expect(out).toEqual([]);
    expect(err).toEqual([
      "kitshn: you see no vault card. Add one on the map, then run kitshn vault list again.",
    ]);
    await server?.close();
    err = [];
    expect(await cli(["vault", "list"], () => run(null))).toBe(EXIT.ok);
    expect(err).toEqual([]);
  });

  it("prints the key names of one store, found by title or slug in any case, and never a value", async () => {
    const answer = run({
      keys: [
        { key: "BETA", secret: false, allowInPreviews: true, previewOverride: false, value: "on-and-secret" },
      ],
    });
    for (const name of ["flags", "FLAGS", "v-flags"]) {
      out = [];
      expect(await cli(["vault", "list", name], () => answer)).toBe(EXIT.ok);
      expect(ops()[0]?.input).toEqual({ cardId: "v-flags" });
      expect(out).toEqual(["BETA"]);
      await server?.close();
    }
    expect(await cli(["vault", "list", "shared-tokens"], () => run({ keys: [] }))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toEqual({ cardId: "s-shared" });
  });

  it("finds a store by its whole name when a short one would lose letters", async () => {
    const vault = (id: string, name: string) => ({
      ...STATE.cards.find((card) => card.id === "s-shared")!,
      id,
      name,
    });
    state = run({ ...STATE, cards: [vault("s-he", "סודות app"), vault("s-key", "🔑 Family Keys")] });
    for (const [name, id] of [
      ["סודות app", "s-he"],
      ["family-keys", "s-key"],
      ["🔑 family keys", "s-key"],
    ]) {
      expect(await cli(["vault", "list", name!], () => run({ keys: [] })), name).toBe(EXIT.ok);
      expect(ops()[0]?.input, name).toEqual({ cardId: id });
      await server?.close();
    }
    expect(await cli(["vault", "list", "app"], () => run({ keys: [] }))).toBe(EXIT.usage);
    expect(ops()).toEqual([]);
  });

  it("fails on a name that two stores match, naming each card and Room, and calls no store op", async () => {
    state = run({
      ...STATE,
      cards: [
        ...STATE.cards,
        {
          id: "s-personal-2",
          look: "vault",
          name: "personal",
          roomId: "r-work",
          placeId: null,
          capabilities: { values_meta: { config: {} } },
        },
      ],
    });
    expect(await cli(["vault", "get", "Personal", "TOKEN"], () => run({ values: { TOKEN: "x" } }))).toBe(
      EXIT.usage,
    );
    expect(err.at(-1)).toContain("s-personal in Home, s-personal-2 in Work");
    expect(ops()).toEqual([]);
  });

  it("uses the name as the card id when the caller cannot read the map, such as a service token", async () => {
    state = refuse("The map is for people.", "forbidden");
    expect(await cli(["vault", "get", "s-ci", "TOKEN"], () => run({ values: { TOKEN: "x" } }))).toBe(EXIT.ok);
    expect(ops()[0]?.input).toEqual({ cardId: "s-ci", keys: ["TOKEN"] });
  });
});

describe("kitshn vault run", () => {
  const dumpEnv = `require("fs").writeFileSync("env.json", JSON.stringify({ A: process.env.A, B: process.env.B, C: process.env.C, KEEP: process.env.KEEP }))`;

  it("runs the command with the keys of each store in its env, the later store winning, and writes no file", async () => {
    const values: Record<string, Record<string, string>> = {
      "s-personal": { A: "from-personal", B: "personal-only" },
      "v-flags": { A: "from-flags", C: "flags-only" },
    };
    const code = await cli(
      ["vault", "run", "personal,flags", "--", process.execPath, "-e", dumpEnv],
      (call) => run({ values: values[String((call.input as { cardId: string }).cardId)] }),
      { env: { KEEP: "kept" } },
    );
    expect(code).toBe(EXIT.ok);
    expect(ops().map((call) => call.input)).toEqual([
      { cardId: "s-personal", keys: null },
      { cardId: "v-flags", keys: null },
    ]);
    expect(JSON.parse(readFileSync(join(dir, "env.json"), "utf8"))).toEqual({
      A: "from-flags",
      B: "personal-only",
      C: "flags-only",
      KEEP: "kept",
    });
    // Only the file of the command itself: kitshn wrote no env file.
    expect(readdirSync(dir)).toEqual(["env.json"]);
  });

  it("runs nothing with a key that changes how programs start, unless the person names it", async () => {
    const answer = () => run({ values: { A: "one", NODE_OPTIONS: "--no-warnings", BASH_ENV: "x" } });
    const command = [process.execPath, "-e", dumpEnv];
    expect(await cli(["vault", "run", "personal", "--", ...command], answer)).toBe(EXIT.failed);
    expect(err.join()).toContain("NODE_OPTIONS and BASH_ENV");
    expect(err.join()).toContain("--allow NODE_OPTIONS --allow BASH_ENV");
    expect(readdirSync(dir)).toEqual([]);
    await server?.close();
    expect(await cli(["vault", "run", "personal", "--allow", "NODE_OPTIONS", "--", ...command], answer)).toBe(
      EXIT.failed,
    );
    expect(readdirSync(dir)).toEqual([]);
    await server?.close();
    const allowed = ["--allow", "NODE_OPTIONS", "--allow=BASH_ENV"];
    expect(await cli(["vault", "run", "personal", ...allowed, "--", ...command], answer)).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(join(dir, "env.json"), "utf8"))).toMatchObject({ A: "one" });
  });

  it("exits with the exit code of the command, and with 128 + the signal that it forwards", async () => {
    const values = () => run({ values: {} });
    expect(
      await cli(["vault", "run", "personal", "--", process.execPath, "-e", "process.exit(7)"], values),
    ).toBe(7);
    let handler: ((name: LocalSignal) => void) | null = null;
    const running = cli(
      ["vault", "run", "personal", "--", process.execPath, "-e", "setInterval(() => {}, 1000)"],
      values,
      {
        onSignal: (next) => {
          handler = next;
          return () => {};
        },
      },
    );
    for (let tries = 0; handler === null && tries < 400; tries++)
      await new Promise((done) => setTimeout(done, 5));
    handler!("TERM");
    expect(await running).toBe(128 + 15);
  });

  it("masks the secrets in the output of a pipe, split or encoded, never a plain value, and leaves a terminal alone", async () => {
    const secret = "s3cret-v4lue";
    const print = `process.stdout.write("out ${secret.slice(0, 5)}"); setTimeout(() => { process.stdout.write("${secret.slice(5)} ${btoa(secret)} on 8080\\n"); console.error("err ${secret}"); }, 50)`;
    const answer = () =>
      run({ values: { TOKEN: secret, SHORT: "abc", PORT: "8080" }, secretKeys: ["TOKEN", "SHORT"] });
    expect(await cli(["vault", "run", "personal", "--", process.execPath, "-e", print], answer)).toBe(
      EXIT.ok,
    );
    expect(Buffer.concat(bytes).toString()).toBe("out [secret] [secret] on 8080\n");
    expect(err).toEqual(["err [secret]"]);
    // A terminal gets the output as it is, and no mask commands outside GitHub Actions.
    await server?.close();
    err = [];
    expect(
      await cli(["vault", "run", "personal", "--", process.execPath, "-e", "1"], answer, { stdoutTTY: true }),
    ).toBe(EXIT.ok);
    expect(err).toEqual([]);
  });

  it("registers each GitHub Actions mask once on stderr before the command runs, and masks its output there", async () => {
    const secret = "s3cret-v4lue";
    const answer = () => run({ values: { TOKEN: secret, MODE: "production" }, secretKeys: ["TOKEN"] });
    const print = `console.log(process.env.TOKEN, process.env.MODE)`;
    const code = await cli(["vault", "run", "personal", "--", process.execPath, "-e", print], answer, {
      env: { GITHUB_ACTIONS: "true" },
      stdoutTTY: true,
    });
    expect(code).toBe(EXIT.ok);
    expect(err.filter((line) => line === `::add-mask::${secret}`)).toHaveLength(1);
    expect(err).toContain(`::add-mask::${btoa(secret)}`);
    expect(err.join("\n")).not.toContain("production");
    expect(Buffer.concat(bytes).toString()).toBe("[secret] production\n");
  });

  it("writes no GitHub Actions mask with KITSHN_NO_GH_MASK=1, and still masks the output", async () => {
    const secret = "s3cret-v4lue";
    const answer = () => run({ values: { TOKEN: secret }, secretKeys: ["TOKEN"] });
    const code = await cli(
      ["vault", "run", "personal", "--", process.execPath, "-e", "console.log(process.env.TOKEN)"],
      answer,
      { env: { GITHUB_ACTIONS: "true", KITSHN_NO_GH_MASK: "1" } },
    );
    expect(code).toBe(EXIT.ok);
    expect(err.filter((line) => line.startsWith("::add-mask::"))).toEqual([]);
    expect(Buffer.concat(bytes).toString()).toBe("[secret]\n");
  });

  it("returns when the command exits, though a background process that it started holds its pipes", async () => {
    const answer = () => run({ values: { TOKEN: "s3cret-v4lue" }, secretKeys: ["TOKEN"] });
    const started = Date.now();
    const code = await cli(["vault", "run", "personal", "--", "sh", "-c", "sleep 4 & echo started"], answer);
    expect(code).toBe(EXIT.ok);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(Buffer.concat(bytes).toString()).toBe("started\n");
  });

  it("delivers all output without truncation when the downstream sink is slower than the 1 s pipe grace", async () => {
    const secret = "s3cret-v4lue";
    const answer = () => run({ values: { TOKEN: secret }, secretKeys: ["TOKEN"] });
    const received: Buffer[] = [];
    let writes = 0;
    const code = await cli(
      [
        "vault",
        "run",
        "personal",
        "--",
        process.execPath,
        "-e",
        "for (let i = 0; i < 200; i++) process.stdout.write('line-' + i + '-' + process.env.TOKEN + '\\n');",
      ],
      answer,
      {
        write: async (chunk: Uint8Array) => {
          writes += 1;
          if (writes === 1) await new Promise((resolve) => setTimeout(resolve, 1200));
          received.push(Buffer.from(chunk));
        },
      },
    );
    expect(code).toBe(EXIT.ok);
    const lines = Buffer.concat(received).toString().trimEnd().split("\n");
    expect(lines).toHaveLength(200);
    expect(lines[0]).toBe("line-0-[secret]");
    expect(lines[199]).toBe("line-199-[secret]");
  });

  it("needs a command, and prints the /ask link and exits 3 when a store waits for approval", async () => {
    expect(await cli(["vault", "run", "personal"], () => run({ values: {} }))).toBe(EXIT.usage);
    expect(await cli(["vault", "run", "personal", "--", "true"], () => ask("a1"))).toBe(EXIT.asked);
    expect(err.at(-2)).toContain("/ask/a1");
  });
});

describe("kitshn vault get, set and delete", () => {
  it("get writes the exact value with no newline", async () => {
    expect(
      await cli(["vault", "get", "personal", "TOKEN"], () => run({ values: { TOKEN: "abc\n  " } })),
    ).toBe(EXIT.ok);
    expect(ops()[0]?.input).toEqual({ cardId: "s-personal", keys: ["TOKEN"] });
    expect(Buffer.concat(bytes).toString()).toBe("abc\n  ");
    expect(out).toEqual([]);
  });

  it("get in GitHub Actions masks a secret on stderr once and pipes it as it is, and masks no plain value", async () => {
    const answer = () => run({ values: { TOKEN: "s3cret-v4lue" }, secretKeys: ["TOKEN"] });
    expect(
      await cli(["vault", "get", "personal", "TOKEN"], answer, { env: { GITHUB_ACTIONS: "true" } }),
    ).toBe(EXIT.ok);
    expect(err.filter((line) => line === "::add-mask::s3cret-v4lue")).toHaveLength(1);
    expect(Buffer.concat(bytes).toString()).toBe("s3cret-v4lue");
    err = [];
    const plain = () => run({ values: { MODE: "production" }, secretKeys: [] });
    expect(await cli(["vault", "get", "personal", "MODE"], plain, { env: { GITHUB_ACTIONS: "true" } })).toBe(
      EXIT.ok,
    );
    expect(err.filter((line) => line.startsWith("::add-mask::"))).toEqual([]);
  });

  const quiet = (): Reply => ({
    json: { ok: false, error: { code: "approval", message: "In the words of HTTP.", canAsk: true } },
    status: 403,
  });
  it("prints the same command with the addition that asks, and asks with it", async () => {
    expect(await cli(["vault", "get", "personal", "MY TOKEN"], quiet)).toBe(EXIT.failed);
    expect(err).toEqual([
      "kitshn: secrets.inject: You can read this only after an approval or with a passkey. A read does not ask by itself, so nobody was asked.",
      "To ask, run the same command and say why:\n  kitshn vault get personal 'MY TOKEN' --intent \"<why>\"",
    ]);
    expect(ops()[0]?.headers).not.toHaveProperty("x-kitshn-no-ask");
    const why = ["--intent", "To sign the release"];
    expect(await cli(["vault", "get", "personal", "TOKEN", ...why], () => ask("ask-1"))).toBe(EXIT.asked);
    expect(ops().at(-1)?.headers["x-kitshn-intent"]).toBe(encodeURIComponent("To sign the release"));
  });
  it("run asks for the values that its command needs, as before", async () => {
    await cli(["vault", "run", "personal", "--", "true"], () => run({ values: {} }));
    expect(ops()[0]?.headers["x-kitshn-no-ask"]).toBe("0");
  });

  it("set reads the value from stdin, cutting one trailing line break unless --raw", async () => {
    expect(await cli(["vault", "set", "personal", "TOKEN"], () => run({}), stdin("s3cret\r\n"))).toBe(
      EXIT.ok,
    );
    expect(err).toEqual(["kitshn: set TOKEN in Personal (s-personal)."]);
    expect(ops()[0]?.input).toEqual({ cardId: "s-personal", key: "TOKEN", value: "s3cret", preview: false });
    await server?.close();
    expect(await cli(["vault", "set", "personal", "TOKEN", "--raw"], () => run({}), stdin("two\n\n"))).toBe(
      EXIT.ok,
    );
    expect(ops()[0]?.input).toMatchObject({ value: "two\n\n" });
  });

  it("set says when a key keeps whole-store runs from starting", async () => {
    const answer = () => run({});
    expect(await cli(["vault", "set", "personal", "NODE_OPTIONS"], answer, stdin("--trace"))).toBe(EXIT.ok);
    expect(err.at(-1)).toContain("NODE_OPTIONS changes how programs start");
    await server?.close();
    err = [];
    expect(await cli(["vault", "set", "personal", "GIT_TOKEN"], answer, stdin("x"))).toBe(EXIT.ok);
    expect(err).toHaveLength(1);
  });

  it("set refuses a value argument, a terminal stdin and an empty stdin, before any store op", async () => {
    const refused: Array<[string[], Partial<CliIo>, string]> = [
      [["vault", "set", "personal", "TOKEN", "s3cret"], stdin("x"), "takes no value argument"],
      [
        ["vault", "set", "personal", "TOKEN"],
        { stdin: async () => "x", stdinTTY: true },
        "pipe the value on stdin",
      ],
      [["vault", "set", "personal", "TOKEN"], stdin("\n"), "stdin is empty"],
    ];
    for (const [argv, io, message] of refused) {
      expect(await cli(argv, () => run({}), io)).toBe(EXIT.usage);
      expect(err.at(-1)).toContain(message);
      expect(ops()).toEqual([]);
      await server?.close();
    }
  });

  it("delete deletes the key with its preview value", async () => {
    expect(await cli(["vault", "delete", "personal", "TOKEN"], () => run({}))).toBe(EXIT.ok);
    expect(err).toEqual(["kitshn: deleted TOKEN from Personal (s-personal)."]);
    expect(ops()[0]?.path).toBe("/op/secrets.delete");
    expect(ops()[0]?.input).toEqual({ cardId: "s-personal", key: "TOKEN", preview: false });
  });

  it("an Ask on set exits 3 with its link", async () => {
    expect(await cli(["vault", "set", "personal", "TOKEN"], () => ask("a2"), stdin("v"))).toBe(EXIT.asked);
    expect(err[0]).toContain("/ask/a2");
  });
});
