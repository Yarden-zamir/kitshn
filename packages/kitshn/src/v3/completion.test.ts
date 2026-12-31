import { named } from "@kitshn/core/discovery";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { refreshNames } from "./completion-names.ts";
import { GROUPS, commandNames, flagsFor, specsOf, type CommandSpec, type Completes } from "./commands.ts";
import type { CliIo } from "./common.ts";
import {
  FRESH_MS,
  REFRESH_MS,
  answerTab,
  cacheDir,
  callerOf,
  completionScript,
  isLive,
  keep,
  keptNames,
  matching,
  namedCandidates,
  planCompletion,
  quickTab,
  shellWords,
  tabOf,
  type Caller,
  type Names,
  type Plan,
  type Shell,
  type Why,
} from "./completion.ts";
import { systemStore, type LoginStore, type LoginTokens } from "./login.ts";
import { fakeKitshn, refuse, run, type FakeKitshn, type Reply } from "./testkit.ts";

let dir: string;
let server: FakeKitshn | undefined;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "kitshn-complete-"))));
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const HOSTILE = [
  "$(touch PWNED1)",
  "`touch PWNED2`",
  "a;touch PWNED3",
  "my room",
  "x$HOME",
  "it's",
  ":files",
  "a\\b",
];

describe("the scripts", () => {
  /** Each bash of this computer: macOS brings 3.2. */
  const bashes = ["/bin/bash", "bash"].filter((bash) => spawnSync(bash, ["-c", "exit 0"]).status === 0);
  const has = (shell: string) => spawnSync(shell, ["-c", "exit 0"]).status === 0;

  it("are what kitshn completion prints, and each shell parses its own", async () => {
    for (const shell of ["zsh", "bash", "fish"] as const) {
      const out: string[] = [];
      const io = { env: {}, cwd: "/", out: (line: string) => out.push(line), err: () => {}, write: () => {} };
      expect(await runCli(["completion", shell], io)).toBe(EXIT.ok);
      expect(out.join("\n")).toBe(completionScript(shell));
      if (!has(shell)) continue;
      const file = join(dir, `kitshn.${shell}`);
      writeFileSync(file, completionScript(shell));
      const parsed = spawnSync(shell, ["-n", file], { encoding: "utf8" });
      expect(parsed.status, parsed.stderr).toBe(0);
    }
  });

  /** Runs `script` in a shell that loaded the completion, with a program `kitshn` that prints `output`. */
  const inShell = (command: string, shell: Shell, output: string, script: string) => {
    const file = join(dir, `kitshn.${shell}`);
    writeFileSync(file, completionScript(shell));
    writeFileSync(join(dir, "output"), output);
    const program = join(dir, "kitshn");
    writeFileSync(
      program,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(dir, "argv")}\ncat ${join(dir, "output")}\n`,
    );
    chmodSync(program, 0o755);
    const ran = spawnSync(command, ["-c", script.replaceAll("SCRIPT", file)], {
      encoding: "utf8",
      cwd: dir,
      env: { PATH: `${dir}:${process.env["PATH"]}`, HOME: dir },
    });
    expect(ran.stderr).toBe("");
    expect(readdirSync(dir).filter((name) => name.startsWith("PWNED"))).toEqual([]);
    return ran.stdout.split("\n").filter((line) => line !== "");
  };
  const lines = (header: string, names: readonly string[], open = "") =>
    [header, ...names.map((name) => `${name}\tabout\tCards\t${open}`)].join("\n") + "\n";
  const inBash = (bash: string, line: string, words: string, output: string, then: string) =>
    inShell(
      bash,
      "bash",
      output,
      `source SCRIPT; COMP_LINE=${JSON.stringify(line)}; COMP_POINT=\${#COMP_LINE}
       COMP_WORDS=(${words}); COMP_CWORD=$((\${#COMP_WORDS[@]} - 1)); _kitshn; ${then}`,
    );

  it.each(bashes)("quote each name in %s, so none runs or splits on Enter", (bash) => {
    writeFileSync(join(dir, "local.txt"), "");
    const evaluated = 'for word in "${COMPREPLY[@]}"; do eval "printf \'<%s>\\n\' $word"; done';
    const found = inBash(bash, "kitshn cp ", "kitshn cp ''", lines(":files", HOSTILE), evaluated);
    for (const name of HOSTILE) expect(found).toContain(`<${name}>`);
    expect(found).toContain("<local.txt>");
  });

  it.each(bashes)("finish a word with a space in %s, but not one that goes on", (bash) => {
    const show = `printf '<%s>\\n' "\${COMPREPLY[@]}"`;
    expect(inBash(bash, "kitshn run b", "kitshn run b", lines(":", ["box"]), show)).toEqual(["<box >"]);
    expect(inBash(bash, "kitshn cp b", "kitshn cp b", lines(":", ["box:"], "1"), show)).toEqual(["<box:>"]);
  });

  it.each(bashes)("send the line and what %s replaces of it, whatever words it made", (bash) => {
    for (const words of ["kitshn do web go area = d", "kitshn do web go area=d"]) {
      inBash(bash, "kitshn do web go area=d", words, ":\n", ":");
      expect(readFileSync(join(dir, "argv"), "utf8").split("\n").slice(0, 7)).toEqual([
        "__complete",
        "--shell",
        "bash",
        "--cur",
        "d",
        "--",
        " do web go area=d",
      ]);
    }
  });

  it.each(bashes)("keep the typed word in %s when the names share no start with it", (bash) => {
    const show = `printf '<%s>\\n' "\${COMPREPLY[@]}"`;
    // A blank candidate leaves readline no common start, so it lists them and inserts nothing.
    expect(
      inBash(bash, "kitshn logs log", "kitshn logs log", lines(":menu", ["photo-log", "pi-log"]), show),
    ).toContain("< >");
  });

  it.each(bashes)("complete a command of %s after --", (bash) => {
    const show = `printf '%s\\n' "\${COMPREPLY[@]}"`;
    expect(inBash(bash, "kitshn run box -- unam", "kitshn run box -- unam", ":command\n", show)).toContain(
      "uname ",
    );
    writeFileSync(join(dir, "report.txt"), "");
    expect(inBash(bash, "kitshn run box -- ls rep", "kitshn run box -- ls rep", ":command\n", show)).toEqual([
      "report.txt ",
    ]);
  });

  const inZsh = (words: string, output: string) =>
    inShell(
      "zsh",
      "zsh",
      output,
      `compdef() { :; }; source SCRIPT; words=(${words}); CURRENT=$#words; COLUMNS=80; typeset -A compstate
       zstyle() { return 1 }; zformat() { typeset -g "$2=\${4#d:}" }; compset() { :; }
       compadd() { print -r -- "compadd \${@[1,-4]}"; print -rl -- "\${(@P)@[-1]}" "\${(@)shown}"; }
       _files() { print files; }; _message() { print -r -- "message $*"; }; _normal() { print -r -- "normal $CURRENT $words"; }
       _kitshn; print "insert \${compstate[insert]}"`,
    );

  it.skipIf(!has("zsh"))("show each group under its name in zsh, and match nothing again", () => {
    const found = inZsh(
      "kitshn stats ''",
      ":\nbox\tonline\tMachines\t\nweb\tWeb Shop · compose\tCards\t\nbox:\t\tCards\t1\n",
    );
    expect(found).toEqual([
      "compadd -U -l -V kitshn-Machines -X Machines -d",
      "box",
      "box   -- online",
      "compadd -U -l -V kitshn-Cards -X Cards -d",
      "web",
      "web   -- Web Shop · compose",
      "compadd -U -l -V kitshn-Cards -X Cards -d shown -S",
      "box:",
      "box:",
      "insert ",
    ]);
  });

  it.skipIf(!has("zsh"))("hand names, notes and the line after -- to zsh as they are", () => {
    const found = inZsh("kitshn logs ''", lines(":menu", HOSTILE));
    for (const name of HOSTILE) expect(found).toContain(name);
    expect(found.at(-1)).toBe("insert menu");
    expect(inZsh("kitshn share ''", ":\t100% local\n")).toContain("message -r 100%% local");
    expect(inZsh("kitshn run box -- git st", ":command\n")).toContain("normal 2 git st");
  });

  it.skipIf(!has("zsh"))("ask once for a line, however many matchers zsh tries", () => {
    const found = inShell(
      "zsh",
      "zsh",
      ":\n",
      `compdef() { :; }; source SCRIPT; words=(kitshn ''); CURRENT=2; _matcher_num=2; _kitshn; print $?`,
    );
    expect(found).toEqual(["1"]);
    expect(readdirSync(dir)).not.toContain("argv");
  });

  it.skipIf(!has("fish"))("complete in a real fish, and give it the command after --", () => {
    const found = inShell(
      "fish",
      "fish",
      ":\nbox\tonline\nlaptop\toffline\n",
      `source SCRIPT; complete -C "kitshn run "`,
    );
    expect(found).toEqual(["box\tonline", "laptop\toffline"]);
    expect(
      inShell("fish", "fish", ":command\n", `source SCRIPT; complete -C "kitshn run box -- unam"`).join("\n"),
    ).toContain("uname");
  });
});

// ── the registry ────────────────────────────────────────────────────────────

const plan = (...words: string[]) => planCompletion(words, "app");
const values = (each: Pick<Plan, "candidates">) => each.candidates.map(({ value }) => value);
const says = (each: Plan) =>
  each.candidates.length > 0 ||
  each.wants !== null ||
  each.files !== null ||
  each.command ||
  each.note !== "";
const maxOf = ({ arity }: Pick<CommandSpec, "arity">) =>
  typeof arity === "object" ? arity[1] : (arity ?? 0);

/** Each form of each command: a command, or one of its subcommands, with what each of its words completes to. */
const forms = (["app", "daemon"] as const).flatMap((scope) =>
  specsOf(scope)
    .filter((spec) => !spec.hidden)
    .flatMap((spec) => [
      ...(spec.subcommands ?? []).map((sub) => ({
        scope,
        spec,
        sub,
        words: [spec.name, sub.name],
        args: sub.args,
        max: maxOf(sub),
        passes: sub.passthrough,
      })),
      {
        scope,
        spec,
        sub: undefined,
        words: [spec.name],
        args: spec.args,
        max: maxOf(spec),
        passes: spec.passthrough,
      },
    ]),
);

describe("the registry", () => {
  it("says for each word of each command what it completes to", () => {
    for (const { words, args = [], max, passes } of forms) {
      const line = words.join(" ");
      // The last completer repeats. After `--` the words belong to another command.
      if (max > 0) expect(args.length, line).toBeGreaterThan(0);
      if (max < Infinity && !passes && line !== "access grant") expect(args.length, line).toBe(max);
    }
  });

  it("leaves no dead end: each place on a line offers something, or says what goes there", () => {
    const filler = (completes: Completes | undefined) =>
      typeof completes === "object" && "values" in completes ? completes.values[0]! : "x";
    for (const { scope, words, args = [], max } of forms) {
      const line = [...words];
      for (let index = 0; index <= Math.min(max, args.length); index++) {
        const at = planCompletion([...line, ""], scope);
        expect(says(at), [...line, ""].join(" ")).toBe(true);
        line.push(filler(args[index]));
      }
    }
    for (const { scope, spec, sub, words } of forms)
      for (const flag of flagsFor(spec, scope, sub?.name ?? "")) {
        if (flag.value === undefined) continue;
        for (const typed of [[`--${flag.name}`, ""], [`--${flag.name}=`]])
          expect(says(planCompletion([...words, ...typed], scope)), [...words, ...typed].join(" ")).toBe(
            true,
          );
      }
  });

  it("offers a flag again only when it may repeat, and none that another one excludes", () => {
    for (const { scope, spec, sub, words } of forms) {
      const flags = flagsFor(spec, scope, sub?.name ?? "");
      for (const flag of flags) {
        const used = [...words, `--${flag.name}`, ...(flag.value === undefined ? [] : ["x"])];
        const offered = values(planCompletion([...used, "--"], scope));
        expect(offered.includes(`--${flag.name}`), used.join(" ")).toBe(flag.multiple === true);
        for (const other of flags.filter((each) => flag.not?.includes(each.name)))
          expect(offered, used.join(" ")).not.toContain(`--${other.name}`);
      }
    }
  });

  it("names only flags that exist as excluded", () => {
    for (const { scope, spec, words } of forms) {
      const known = new Set([
        "--",
        ...forms
          .filter((form) => form.scope === scope)
          .flatMap((form) => flagsFor(form.spec, scope).map(({ name }) => name)),
      ]);
      for (const flag of flagsFor(spec, scope))
        for (const name of flag.not ?? [])
          expect(known.has(name), `${words.join(" ")} --${flag.name}: ${name}`).toBe(true);
    }
  });

  it("holds the operations of ready and the guides of the skill", async () => {
    const { readinessOperations } = await import("@kitshn/core/client");
    expect(new Set(values(plan("ready", "")))).toEqual(
      new Set([
        ...readinessOperations,
        ...values(plan("ready", "")).filter((value) => value.startsWith("--")),
      ]),
    );
    const guides = readdirSync(new URL("../../skill/", import.meta.url)).filter(
      (file) => file !== "SKILL.md",
    );
    expect(
      values(plan("skill", "show", ""))
        .filter((value) => !value.startsWith("--"))
        .sort(),
    ).toEqual(guides.map((file) => file.replace(/\.md$/, "")).sort());
  });
});

describe("what a Tab offers", () => {
  it("lists the commands in the groups of the registry", () => {
    const { candidates } = planCompletion([""], "daemon");
    expect(new Set(values({ candidates }))).toEqual(new Set(commandNames("daemon")));
    expect([...new Set(candidates.map(({ group }) => group))]).toEqual([...GROUPS]);
    expect(values(plan(""))).not.toContain("status");
  });

  it("offers -- and the flags of the usual form after a machine, and the shell completes the command", () => {
    const after = values(planCompletion(["run", "box", ""], "daemon"));
    expect(after.slice(0, 2)).toEqual(["--", "--sh"]);
    // Those belong to `kitshn run` with no machine, which the service starts.
    for (const own of ["--data", "--config", "--socket"]) {
      expect(after).not.toContain(own);
      expect(values(planCompletion(["run", "--"], "daemon"))).not.toContain(own);
    }
    expect(values(planCompletion(["run", "--data", "x", "--"], "daemon"))).toEqual([
      "--config",
      "--server",
      "--socket",
      "--help",
    ]);
    expect(values(plan("run", "box", "--sh", "ls", "--"))).not.toContain("--");
    for (const line of [
      ["run", "box"],
      ["ssh", "box"],
      ["vault", "run", "personal"],
      ["ssh-agent", "--target", "box"],
    ])
      expect(plan(...line, "--", "ls", ""), line.join(" ")).toMatchObject({ command: true, wants: null });
    expect(says(plan("logs", "web", "--", ""))).toBe(false);
  });

  it("completes the value behind =, a list behind a comma and a user before a machine", () => {
    expect(plan("stats", "box", "--window=6")).toMatchObject({ prefix: "--window=", current: "6" });
    expect(plan("run", "box", "--secrets", "a,b")).toMatchObject({
      prefix: "a,",
      current: "b",
      wants: { kind: "store" },
    });
    expect(plan("ssh", "me@b")).toMatchObject({ prefix: "me@", current: "b", wants: { kind: "machine" } });
    expect(plan("cp", "")).toMatchObject({ files: "files", wants: { kind: "cp-end" } });
    expect(plan("cp", "box:/s")).toMatchObject({ files: null, note: "a path on box" });
  });

  it("reads --server and --as-machine of the line, before or after the command", () => {
    expect(plan("--server", "https://a.example", "vault", "list", "")).toMatchObject({
      server: "https://a.example",
      asMachine: false,
    });
    expect(planCompletion(["--as-machine", "run", ""], "daemon")).toMatchObject({
      asMachine: true,
      wants: { kind: "machine" },
    });
    expect(plan("vault", "--server=https://b.example", "get", "")).toMatchObject({
      server: "https://b.example",
      wants: { kind: "store" },
    });
    // Before the command nobody knows yet whom a name would be for.
    expect(plan("--room", "").wants).toBeNull();
  });

  it("reads a line as the shell does", () => {
    expect(shellWords(` vault get 'my store' "a\\"b" c\\ d `).words).toEqual([
      "vault",
      "get",
      "my store",
      'a"b',
      "c d",
      "",
    ]);
    expect(shellWords(" logs 'open wo")).toEqual({ words: ["logs", "open wo"], at: 6 });
  });
});

// ── names ───────────────────────────────────────────────────────────────────

const PASSIVE = { "kitshn.com/passive": 1 };
const TOOLS = [
  { name: "state.read", description: "Read the map\nmore", _meta: PASSIVE },
  { name: "secrets.names", _meta: PASSIVE },
  { name: "action.run" },
];
const card = (id: string, name: string, look: string, more: object = {}) => ({
  id,
  name,
  look,
  roomId: "r-home",
  wires: [],
  capabilities: { workload: { config: { driver: look, hidden: "config-secret" } }, ...more },
});
const STATE = {
  viewer: { memberId: "m-alex", name: "Alex" },
  members: [
    { id: "m-alex", name: "Alex" },
    { id: "m-sam", name: "Sam Lee" },
  ],
  places: [
    { placeId: "p-box", name: "box", connected: true, protocol: "v3" },
    { placeId: "p-pi", name: "pi", connected: false, protocol: "v3" },
    { placeId: "p-pi2", name: "pi", connected: true, protocol: "v3" },
  ],
  rooms: [{ id: "r-home", name: "Home" }],
  cards: [
    card("x7fk2p9q", "Climbing Log", "compose", {
      actions: {
        config: {
          migrate: {
            title: "Run migrations",
            run: ["x"],
            level: "use",
            params: { area: { type: "enum", values: ["dairy", "bakery"] } },
          },
        },
      },
    }),
    card("q1w2e3r4", "Web", "site"),
    card("z9y8x7w6", "web", "compose"),
    card("s-personal", "Personal Tokens", "vault", {
      values_meta: { config: { keys: { MODE: { value: "value-secret" } } } },
    }),
    {
      ...card("p-box", "box", "place"),
      wires: [{ id: "wire-1", who: "m-sam", level: "use", targetKind: "card", targetId: "p-box" }],
    },
  ],
  myAsks: [{ id: "ask-1", op: "exec.run", text: "run curl -H 'Authorization: Bearer abc'" }],
  asksToAnswer: [],
};

/** A kitshn that answers `state`, or what `over` gives for a path. */
const kitshn = async (over: (path: string) => Reply | Promise<Reply> | undefined = () => undefined) =>
  (server = await fakeKitshn(
    async ({ path }) =>
      (await over(path)) ??
      (path === "/mcp"
        ? { json: { jsonrpc: "2.0", id: 1, result: { tools: TOOLS } } }
        : path === "/op/state.read"
          ? run(STATE)
          : path === "/op/secrets.names"
            ? run({ keys: ["GITHUB_TOKEN", "NPM_TOKEN"] })
            : path === "/op/jobs.list"
              ? run({
                  jobs: [
                    {
                      jobId: "j-1",
                      kind: "exec.run",
                      state: "running",
                      createdAt: 0,
                      summary: "curl -H 'Bearer abc'",
                    },
                  ],
                })
              : refuse("no")),
  ));

const noLogin: LoginStore = { read: async () => null, write: async () => "none" };
const io = (env: CliIo["env"] = {}, login = noLogin) => {
  const out: string[] = [];
  const err: string[] = [];
  const it: CliIo = {
    env: {
      XDG_CACHE_HOME: join(dir, "cache"),
      XDG_CONFIG_HOME: join(dir, "config"),
      KITSHN_SERVER: server?.url,
      KITSHN_TOKEN: "id:secret",
      ...env,
    },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    login,
  };
  return { it, out, err };
};
/** One Tab of the whole CLI: the note, and each candidate as `value` or `value · about` under its group. */
const tab = async (
  words: readonly string[],
  env: CliIo["env"] = {},
  login = noLogin,
  shell: Shell = "zsh",
) => {
  const { it, out, err } = io(env, login);
  expect(await runCli(["__complete", "--shell", shell, "--", ...words], it)).toBe(EXIT.ok);
  expect(err).toEqual([]);
  const [header = "", ...found] = out;
  const names = found.map((line) => line.split("\t"));
  return {
    note: header.split("\t")[1] ?? "",
    names: names.filter(([value]) => !value!.startsWith("--")).map(([value]) => value!),
    found,
  };
};
const cached = () => {
  const folder = join(dir, "cache", "kitshn", "complete");
  return readdirSync(folder).map((file) => ({
    file: join(folder, file),
    text: readFileSync(join(folder, file), "utf8"),
  }));
};

describe("names from kitshn", () => {
  it("finds a card by its title or its id in any case, and puts a readable word on the line", async () => {
    await kitshn();
    for (const typed of ["climb", "CLIMB", "climbing l", "log", "x7f", "X7FK"])
      expect((await tab(["logs", typed])).names, typed).toEqual(["climbing-log"]);
    // fish matches again by itself, so an id that somebody types stays one.
    expect((await tab(["logs", "x7f"], {}, noLogin, "fish")).names).toEqual(["x7fk2p9q"]);
    // fish takes a word and what it is, and would show any other column.
    expect((await tab(["restart", "climb"], {}, noLogin, "fish")).found).toEqual([
      "climbing-log\tClimbing Log · compose",
    ]);
    // Only the id of that very card may stand for it, never its title: two cards are named so.
    expect((await tab(["redeploy", "we"], {}, noLogin, "fish")).names).toEqual(["q1w2e3r4", "z9y8x7w6"]);
    expect((await tab(["access", "revoke", "sam"], {}, noLogin, "fish")).names).toEqual(["wire-1"]);
    expect((await tab(["logs", "climb"])).found).toEqual(["climbing-log\tClimbing Log · compose\tCards\t"]);
    expect((await tab(["logs", "nothing"])).note).toBe("No match for nothing.");
  });

  it("gives two cards of one name by id, and says so for a line that names both", async () => {
    await kitshn();
    expect((await tab(["redeploy", "web"])).names).toEqual(["q1w2e3r4", "z9y8x7w6"]);
    // A Site has no logs.
    expect((await tab(["logs", "web"])).names).toEqual(["z9y8x7w6"]);
    expect((await tab(["redeploy", "web"])).found[0]).toBe("q1w2e3r4\tWeb · site in Home\tCards\t");
    expect((await tab(["do", "web", ""])).note).toBe("2 cards are named web: use q1w2e3r4 or z9y8x7w6.");
    expect((await tab(["run", ""])).names).toEqual(["box", "p-pi", "p-pi2"]);
  });

  it("offers names in the order that a person looks through", async () => {
    const cards = ["Log 10", "Zoo", "log 9", "apple"].map((title, at) => card(`c${at}`, title, "compose"));
    await kitshn((path) => (path === "/op/state.read" ? run({ ...STATE, cards }) : undefined));
    expect((await tab(["restart", ""])).names).toEqual(["apple", "log-9", "log-10", "Zoo"]);
  });

  it("completes each kind of name", async () => {
    await kitshn();
    expect((await tab(["connect", ""])).note).toBe("Nothing to choose here.");
    expect((await tab(["stats", ""])).found.map((line) => line.split("\t")[2])).toEqual([
      "Machines",
      "Machines",
      "Machines",
      "Cards",
      "Cards",
    ]);
    expect((await tab(["restart", ""])).names).toEqual(["climbing-log", "z9y8x7w6"]);
    expect((await tab(["do", ""])).names).toEqual(["climbing-log"]);
    expect((await tab(["do", "climbing-log", ""])).names).toEqual(["migrate"]);
    expect((await tab(["do", "climbing-log", "migrate", ""])).names).toEqual([
      "area=",
      "area=dairy",
      "area=bakery",
    ]);
    expect((await tab(["do", "climbing-log", "migrate", "area=dairy", ""])).names).toEqual([]);
    expect((await tab(["ls", "--kind", "action", ""])).names).toEqual(["migrate"]);
    // The number is optional, so a flag or a word can follow at once.
    const open = (await tab(["deploy", "--wait-for-approval", ""])).found.map((line) => line.split("\t")[0]);
    expect(open).toEqual(expect.arrayContaining(["120", "600", "--app"]));
    expect((await tab(["restart", "--wait-for-approval", "120", ""])).names).toEqual(
      (await tab(["restart", ""])).names,
    );
    expect((await tab(["restart", "--wait-for-approval", "clim"])).names).toEqual(["climbing-log"]);
    expect((await tab(["ls", "--kind", "page", ""])).names).toEqual(["q1w2e3r4"]);
    expect((await tab(["show", "--kind", "vault", ""])).names).toEqual(["personal-tokens"]);
    expect((await tab(["share", "3000", "--room", ""])).names).toEqual(["Home"]);
    expect((await tab(["op", ""])).names).toEqual(["state.read", "secrets.names", "action.run"]);
    expect((await tab(["access", "edit", "wire-1", "--op", ""])).names).toEqual([
      "state.read",
      "secrets.names",
    ]);
    expect((await tab(["vault", "get", ""])).names).toEqual(["personal-tokens"]);
    expect((await tab(["cp", "b"])).found).toEqual(["box:\tonline\tMachines\t1"]);
    expect((await tab(["ssh", "me@b"])).names).toEqual(["me@box"]);
  });

  it("reads Members, keys, Jobs, Wires and requests live, and shows no command line of one", async () => {
    await kitshn();
    expect((await tab(["access", "grant", "climbing-log", ""])).names).toEqual(["Alex", "sam-lee"]);
    for (const store of ["personal-tokens", "'Personal Tokens'", "Personal\\ Tokens"])
      expect((await tab(["vault", "get", store, "g"])).names).toEqual(["GITHUB_TOKEN"]);
    expect((await tab(["jobs", "logs", "box", ""])).found).toEqual([
      "j-1\texec.run · running · 1970-01-01T00:00\tJobs\t",
    ]);
    expect((await tab(["access", "revoke", ""])).found).toEqual(["wire-1\tSam Lee can use box\tWires\t"]);
    expect((await tab(["asks", "wait", ""])).found).toEqual(["ask-1\texec.run\tRequests\t"]);
    const kept = cached()
      .map(({ text }) => text)
      .join("\n");
    for (const secret of [
      "Alex",
      "Sam",
      "m-sam",
      "wire-1",
      "ask-1",
      "TOKEN",
      "j-1",
      "Bearer",
      "value-secret",
      "config-secret",
      "id:secret",
    ])
      expect(kept, secret).not.toContain(secret);
    for (const { headers } of server!.calls) expect(headers["x-kitshn-no-ask"]).toBe("1");
    expect(server!.calls.find(({ path }) => path === "/op/secrets.names")?.input).toEqual({
      cardId: "s-personal",
      _passive: true,
    });
  });

  it("asks an older kitshn nothing that could open a request", async () => {
    await kitshn((path) =>
      path === "/mcp"
        ? { json: { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "state.read" }] } } }
        : undefined,
    );
    for (const line of [
      ["logs", ""],
      ["jobs", "box", ""],
      ["vault", "get", "x", ""],
      ["access", "grant", "x", ""],
    ])
      await tab(line);
    expect(new Set(server!.calls.map(({ path }) => path))).toEqual(new Set(["/mcp"]));
  });

  const hostile = [
    ...HOSTILE,
    "box\u001b]0;pwned\u0007\nsecond\tline\u009b",
    "--help",
    "-rf",
    "~root",
    "日記",
    "日記 2",
    "Same Name",
    "same-name",
    "",
    "  ",
  ];
  const names: Names = {
    machines: hostile.map((label, index) => ({ id: `p${index}`, label, online: true })),
    cards: hostile.map((label, index) => ({ id: `c${index}`, label, look: "compose", room: "Home" })),
    rooms: hostile.map((label, index) => ({ id: `r${index}`, label })),
    ops: [],
  };

  it("puts on the line only what the commands take back for exactly that thing", async () => {
    for (const [kind, things] of [
      ["machine", names.machines],
      ["card", names.cards],
      ["room", names.rooms],
    ] as const) {
      const { candidates } = namedCandidates({ kind, before: [], look: ["compose"] }, names);
      expect(candidates).toHaveLength(things.length);
      candidates.forEach(({ value }, index) => {
        expect(named(things, value), value).toEqual([things[index]]);
        expect(value).not.toMatch(/^-/);
      });
    }
  });

  it("gives a machine and a card of one name by id where a command takes both", () => {
    const both: Names = {
      machines: [{ id: "p1", label: "box", online: true }],
      cards: [
        { id: "p1", label: "box", look: "place", room: "Home" },
        { id: "c1", label: "Box", look: "compose", room: "Home" },
      ],
      rooms: [],
      ops: [],
    };
    const offered = (kind: "card" | "machine") => values(namedCandidates({ kind, before: [] }, both));
    expect(offered("card")).toEqual(["p1", "c1"]);
    expect(offered("machine")).toEqual(["box"]);
    expect(namedCandidates({ kind: "action", before: ["box"] }, both).note).toContain(
      "2 cards are named box",
    );
  });

  it("writes the whole name of a card when a short one would lose letters", () => {
    const labels = ["רשימת קניות app", "Café", "🚀 Launch Pad"];
    const cards = labels.map((label, index) => ({ id: `c${index}`, label, look: "compose", room: "Home" }));
    const found = namedCandidates({ kind: "card", before: [] }, { machines: [], cards, rooms: [], ops: [] });
    expect(values(found)).toEqual(["רשימת קניות app", "Café", "launch-pad"]);
    expect(matching(found.candidates, "app").map(({ value }) => value)).toEqual(["רשימת קניות app"]);
    expect(matching(found.candidates, "קני").map(({ value }) => value)).toEqual(["רשימת קניות app"]);
  });

  it("offers a store by its ID when its name holds a comma, because --secrets takes several", () => {
    const cards = ["סודות, בית", "Home, Keys"].map((label, index) => ({
      id: `s${index}`,
      label,
      look: "vault",
      room: "Home",
      vault: true as const,
    }));
    const found = namedCandidates({ kind: "store", before: [] }, { machines: [], cards, rooms: [], ops: [] });
    expect(values(found)).toEqual(["s0", "home-keys"]);
  });

  it("sends no control character of a name to the terminal", async () => {
    for (const words of [
      ["run", ""],
      ["restart", ""],
      ["share", "1", "--room", ""],
    ]) {
      const lines = await answerTab(tabOf(["__complete", "--shell", "zsh", "--", ...words], "app") as never, {
        names: async () => names,
      });
      expect(lines!.length).toBeGreaterThan(hostile.length);
      for (const line of lines!) {
        expect(line.replaceAll("\t", "")).not.toMatch(/\p{Cc}/u);
        if (line !== lines![0]) expect(line.split("\t")).toHaveLength(4);
      }
    }
  });
});

// ── the kept names ──────────────────────────────────────────────────────────

const token = (email: string, exp = Date.now() / 1000 + 3600) =>
  `x.${Buffer.from(JSON.stringify({ email, exp })).toString("base64url")}.y`;
const loginOf = (tokens: () => string | null) => {
  let reads = 0;
  const store: LoginStore = {
    read: async (): Promise<LoginTokens | null> => {
      reads++;
      const kitshn = tokens();
      return kitshn === null ? null : { kitshn, sessions: null, passkey: null };
    },
    write: async () => "none",
  };
  return { store, reads: () => reads };
};

describe("the kept names", () => {
  const empty: Names = { machines: [], cards: [], rooms: [], ops: [] };
  const of = (label: string): Names => ({ ...empty, rooms: [{ id: label, label }] });
  const caller = (over: Partial<Caller> = {}): Caller => ({
    server: "https://kit.example",
    file: join(dir, "cache", "a.json"),
    stamp: null,
    stampNow: () => over.stamp ?? null,
    ...over,
  });
  const write = (names: Names | Why, who: Caller = caller()) => {
    keep(who.file, {
      ...(typeof names === "string" ? { why: names } : { names }),
      stamp: who.stamp,
      who: null,
      until: null,
    });
    // Whoever read them frees the lock.
    rmSync(`${who.file}.lock`, { force: true });
  };

  it("make only the first Tab wait, and are read again in the background for the next one", async () => {
    let reads = 0;
    const refresh = async () => write(of(`read ${++reads}`));
    expect(await keptNames(caller(), noLogin, refresh, 1500)).toEqual(of("read 1"));
    expect(await keptNames(caller(), noLogin, refresh, 1500)).toEqual(of("read 1"));
    expect(reads).toBe(1);
    const later = Date.now() + FRESH_MS + 1000;
    // The old names answer at once, although the read never ends. Another Tab of that moment starts no second read.
    let started = 0;
    const slow = () => (started++, new Promise(() => {}));
    expect(await keptNames(caller(), noLogin, slow, 50, later)).toEqual(of("read 1"));
    expect(await keptNames(caller(), noLogin, slow, 50, later + 1000)).toEqual(of("read 1"));
    expect(started).toBe(1);
  });

  it("wait for a slow kitshn no longer than the limit, and say so", async () => {
    const start = performance.now();
    expect(await keptNames(caller(), noLogin, () => new Promise(() => {}), 50)).toBe("slow");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("lie in a private folder of this user, and never behind a symlink", async () => {
    const { file } = caller();
    mkdirSync(dirname(file), { mode: 0o755 });
    chmodSync(dirname(file), 0o755);
    write(of("a"));
    if (process.platform === "win32") return;
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const target = join(dir, "target");
    writeFileSync(target, JSON.stringify({ names: of("planted"), stamp: null, who: null, until: null }));
    rmSync(file);
    symlinkSync(target, file);
    expect(await keptNames(caller(), noLogin, async () => write(of("mine")), 1500)).toEqual(of("mine"));
    expect(readFileSync(target, "utf8")).toContain("planted");
    // A file that nobody asked for in a month goes.
    const old = join(dirname(file), "old.json");
    writeFileSync(old, "{}");
    utimesSync(old, 1, 1);
    write(of("b"));
    expect(readdirSync(dirname(file))).toEqual(["a.json"]);
  });

  it.skipIf(process.platform === "win32")("touch nothing in a folder that is not ours", async () => {
    const theirs = join(dir, "theirs");
    mkdirSync(theirs);
    symlinkSync(theirs, join(dir, "cache"));
    const planted = JSON.stringify({ names: of("planted"), stamp: null, who: null, until: null });
    writeFileSync(join(theirs, "a.json"), planted);
    let reads = 0;
    expect(await keptNames(caller(), noLogin, async () => reads++, 1500)).toBe("no-folder");
    expect(reads).toBe(0);
    expect(readdirSync(theirs)).toEqual(["a.json"]);
    expect(readFileSync(join(theirs, "a.json"), "utf8")).toBe(planted);
  });

  it("are read by one process at a time, and the other Tabs wait for it or say so", async () => {
    let reads = 0;
    let end = () => {};
    const refresh = () => (
      reads++,
      new Promise<void>((done) => {
        end = () => (write(of("read")), done());
      })
    );
    // The first Tab gave up, and its read goes on.
    expect(await keptNames(caller(), noLogin, refresh, 30)).toBe("slow");
    expect(await keptNames(caller(), noLogin, refresh, 30)).toBe("slow");
    const waiting = keptNames(caller(), noLogin, refresh, 5000);
    setTimeout(() => end(), 30);
    expect(await waiting).toEqual(of("read"));
    expect(reads).toBe(1);
    // A read that ended without a word, such as in a crash, holds nobody up for longer than a read may take.
    rmSync(caller().file);
    writeFileSync(`${caller().file}.lock`, "");
    expect(await keptNames(caller(), noLogin, refresh, 30)).toBe("slow");
    expect(reads).toBe(1);
    utimesSync(`${caller().file}.lock`, 1, 1);
    expect(await keptNames(caller(), noLogin, async () => (reads++, write(of("next"))), 1500)).toEqual(
      of("next"),
    );
    expect(reads).toBe(2);
  });

  it("are checked against the caller also right after they were read", async () => {
    const { store } = loginOf(() => token("alex@example.com"));
    const who = caller({ stamp: "alex" });
    // Somebody else signed in between the Tab and the read.
    const other = async () => keep(who.file, { names: of("of sam"), stamp: "sam", who: "sam", until: null });
    expect(await keptNames(who, store, other, 1500)).toBe("slow");
  });

  it("end their read for sure, whatever holds it", async () => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    try {
      const refresh = tabOf(["__complete", "--refresh"], "app");
      expect(await quickTab(refresh, {}, () => null, ["/none"], noLogin)).toBeNull();
      vi.advanceTimersByTime(REFRESH_MS - 1);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      exit.mockRestore();
      vi.useRealTimers();
    }
  });

  it("belong to one server and one credential", () => {
    const env = { XDG_CACHE_HOME: dir, KITSHN_SERVER: "https://a.example", KITSHN_TOKEN: "id:secret" };
    const line = { server: null, asMachine: false };
    const machine = { server: "https://a.example", clientId: "m1" };
    const attest = (subject: string, exp: number) =>
      `${Buffer.from(JSON.stringify({ subject, exp })).toString("base64url")}.sig`;
    const files = [
      callerOf(line, env, null),
      callerOf(line, { ...env, KITSHN_TOKEN: "id:other" }, null),
      callerOf(line, { ...env, KITSHN_SERVER: "https://b.example" }, null),
      callerOf(line, { ...env, KITSHN_TOKEN: undefined }, null),
      callerOf({ ...line, asMachine: true }, { ...env, KITSHN_TOKEN: undefined }, machine),
      callerOf(
        { ...line, asMachine: true },
        { ...env, KITSHN_TOKEN: undefined },
        { ...machine, clientId: "m2" },
      ),
      callerOf(line, { ...env, KITSHN_ATTEST: attest("one", 1) }, null),
      callerOf(line, { ...env, KITSHN_ATTEST: attest("two", 1) }, null),
    ].map((each) => each!.file);
    expect(new Set(files).size).toBe(files.length);
    // A renewed attestation is the same caller, and a credential never names a caller of another server.
    expect(callerOf(line, { ...env, KITSHN_ATTEST: attest("one", 2) }, null)!.file).toBe(files[6]);
    const other = { ...line, server: "https://b.example" };
    expect(callerOf(other, env, null)!.file).toBe(
      callerOf(other, { ...env, KITSHN_TOKEN: undefined }, null)!.file,
    );
    for (const file of files) expect(file).not.toContain("secret");
    expect(callerOf(line, {}, null)).toBeNull();
    // Two repositories on one runner look the same, and nobody presses Tab there.
    const workflow = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://x", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };
    expect(callerOf(line, { ...env, KITSHN_TOKEN: undefined, ...workflow }, null)).toBeNull();
    expect(callerOf({ ...line, server: "https://me:pw@a.example" }, env, null)).toBeNull();
  });

  it("never show the names of another login, or after a logout, and do not read the login when nothing changed", async () => {
    let sam = false;
    await kitshn((path) =>
      path === "/op/state.read" && sam
        ? run({ ...STATE, cards: [card("s1", "Sailing Trip", "compose")] })
        : undefined,
    );
    let who: string | null = token("alex@example.com");
    const { store, reads } = loginOf(() => who);
    const env = { KITSHN_TOKEN: undefined };
    const config = join(dir, "config", "kitshn");
    /** A login changes its file, as `kitshn login` does. */
    const signedIn = (next: string | null) => {
      who = next;
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "login.json"), String(next));
    };
    signedIn(who);
    expect((await tab(["logs", "climb"], env, store)).names).toEqual(["climbing-log"]);
    const [calls, read] = [server!.calls.length, reads()];
    expect((await tab(["logs", "climb"], env, store)).names).toEqual(["climbing-log"]);
    expect([server!.calls.length, reads()]).toEqual([calls, read]);
    // The same person signs in again: the names stay.
    signedIn(token("alex@example.com", Date.now() / 1000 + 7200));
    expect((await tab(["logs", "climb"], env, store)).names).toEqual(["climbing-log"]);
    expect(server!.calls.length).toBe(calls);
    sam = true;
    signedIn(token("sam@example.com"));
    expect((await tab(["stats", ""], env, store)).names).toEqual(["box", "p-pi", "p-pi2", "sailing-trip"]);
    signedIn(null);
    expect(await tab(["logs", ""], env, store)).toMatchObject({
      names: [],
      note: "Not signed in, so there are no names. Run kitshn login.",
    });
    expect(cached().every(({ text }) => !text.includes("Sailing"))).toBe(true);
  });

  it("see a login that went to a keychain", async () => {
    const env = {
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_CACHE_HOME: dir,
      KITSHN_SERVER: "https://a.example",
    };
    const stamp = () => callerOf({ server: null, asMachine: false }, env, null)!.stamp;
    const keychain = { name: "a keychain", get: async () => null, set: async () => true };
    const before = stamp();
    await systemStore(env, keychain).write("https://a.example", {
      kitshn: "a",
      sessions: null,
      passkey: null,
    });
    expect(stamp()).not.toBe(before);
    utimesSync(join(dir, "config", "kitshn"), 1, 1);
    const old = stamp();
    await systemStore(env, keychain).write("https://a.example", {
      kitshn: "b",
      sessions: null,
      passkey: null,
    });
    expect(stamp()).not.toBe(old);
  });

  it("cost no more time than the Tab has, also when a keychain is slow", async () => {
    const slow: LoginStore = { read: () => new Promise(() => {}), write: async () => "none" };
    keep(caller().file, { names: of("before"), stamp: "old", who: "alex", until: null });
    const start = performance.now();
    expect(await keptNames(caller({ stamp: "new" }), slow, () => new Promise(() => {}), 50)).toBe("slow");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("are not kept for a login that changed while they were read, and free the lock", async () => {
    let who = "alex@example.com";
    const { store } = loginOf(() => token(who));
    await kitshn();
    const { url } = server!;
    const read = async (stampNow: () => string, change: () => void) => {
      const whose = caller({ server: url, stamp: "before", stampNow });
      writeFileSync(`${whose.file}.lock`, "");
      const credentials = () => async () => (change(), { "cf-access-client-id": "id" });
      await refreshNames({ caller: whose, login: store, fetch, credentials });
      expect(existsSync(`${whose.file}.lock`)).toBe(false);
      return existsSync(whose.file)
        ? (JSON.parse(readFileSync(whose.file, "utf8")) as { stamp: string })
        : null;
    };
    mkdirSync(dirname(caller().file), { recursive: true, mode: 0o700 });
    expect(
      await read(
        () => "after",
        () => (who = "sam@example.com"),
      ),
    ).toBeNull();
    // The same person with a new token is the same person.
    expect(
      await read(
        () => "after",
        () => {},
      ),
    ).toMatchObject({ stamp: "after", names: expect.anything() });
  });

  it("end with the login that read them", async () => {
    const { store } = loginOf(() => null);
    const who = caller({ stamp: "same" });
    keep(who.file, { names: of("before"), stamp: "same", who: "alex", until: Date.now() - 1 });
    expect(await keptNames(who, store, async () => write("signed-out", who), 1500)).toBe("signed-out");
  });

  it("still help offline, and say why there are none", async () => {
    await kitshn();
    expect((await tab(["logs", "climb"])).names).toEqual(["climbing-log"]);
    const { file } = cached()[0]!;
    const env = { KITSHN_SERVER: server!.url };
    await server!.close();
    server = undefined;
    // The read of an old file fails, and the names stay.
    const { it } = io(env);
    expect(await runCli(["__complete", "--refresh"], it)).toBe(EXIT.ok);
    expect(readFileSync(file, "utf8")).toContain("Climbing Log");
    rmSync(file);
    expect((await tab(["logs", ""], env)).note).toMatch(/^kitshn does not answer\./);
    expect((await tab(["access", "grant", "x", ""], env)).note).toMatch(/^kitshn does not answer\./);
    expect((await tab(["logs", ""], { KITSHN_SERVER: undefined })).note).toMatch(/^No kitshn is named\./);
    // What the registry knows stays.
    expect((await tab(["jobs", ""], env)).names).toEqual(["logs", "attach", "stop"]);
  });

  it("a key that needs a passkey shows no names, opens no page and says the same as any refusal", async () => {
    const line = async (code: string) => {
      rmSync(join(dir, "cache"), { recursive: true, force: true });
      await kitshn((path) =>
        path === "/op/secrets.names" ? refuse("Confirm with your passkey.", code) : undefined,
      );
      await tab(["vault", "get", ""]);
      const { it, out, err } = io();
      const openUrl = vi.fn();
      const words = ["__complete", "--shell", "zsh", "--", "vault", "get", "personal-tokens", ""];
      expect(await runCli(words, { ...it, openUrl })).toBe(EXIT.ok);
      expect([err, openUrl.mock.calls]).toEqual([[], []]);
      const asked = server!.calls
        .filter(({ path }) => path.endsWith("secrets.names"))
        .map(({ path }) => path);
      expect(asked).toEqual(["/op/secrets.names"]);
      return out;
    };
    expect(await line("passkey")).toEqual(await line("refused"));
  });

  it("go when kitshn refuses them", async () => {
    let allowed = true;
    await kitshn((path) => (path === "/op/state.read" && !allowed ? refuse("no") : undefined));
    expect((await tab(["logs", "climb"])).names).toEqual(["climbing-log"]);
    allowed = false;
    await runCli(["__complete", "--refresh"], io().it);
    expect(await tab(["logs", ""])).toMatchObject({
      names: [],
      note: expect.stringMatching(/^You cannot read the names/),
    });
    expect(cached().every(({ text }) => !text.includes("Climbing"))).toBe(true);
  });

  it("come from another process, which gets no word of the line", async () => {
    const program = join(dir, "self.mjs");
    writeFileSync(
      program,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "argv"))}, JSON.stringify(process.argv.slice(2)));`,
    );
    const env = { XDG_CACHE_HOME: join(dir, "cache"), KITSHN_TOKEN: "id:secret", PATH: process.env["PATH"] };
    const words = ["--as-machine", "run", "--server", "https://a.example", "--env", "TOKEN=private", ""];
    const line = tabOf(["__complete", "--shell", "zsh", "--", ...words], "daemon");
    // It wrote no names, so this Tab has none.
    expect((await quickTab(line, env, () => null, [process.execPath, program], noLogin))![0]).toMatch(
      /Press Tab again/,
    );
    expect(JSON.parse(readFileSync(join(dir, "argv"), "utf8"))).toEqual([
      "__complete",
      "--refresh",
      "--server",
      "https://a.example",
      "--as-machine",
    ]);
    // Only the app CLI reads live names, and a Tab on a command asks nobody.
    expect(
      await quickTab(
        tabOf(["__complete", "--shell", "zsh", "--", "asks", "wait", ""], "app"),
        env,
        () => null,
        ["/none"],
        noLogin,
      ),
    ).toBeNull();
    const machine = () => {
      throw new Error("read");
    };
    expect(
      await quickTab(
        tabOf(["__complete", "--shell", "zsh", "--", "va"], "app"),
        env,
        machine,
        ["/none"],
        noLogin,
      ),
    ).toHaveLength(2);
  });

  it("take XDG_CACHE_HOME only as an absolute path", () => {
    expect(cacheDir({ XDG_CACHE_HOME: "/x" }, "linux", "/h")).toBe(join("/x", "kitshn"));
    expect(cacheDir({ XDG_CACHE_HOME: "relative" }, "linux", "/h")).toBe(join("/h", ".cache", "kitshn"));
    expect(cacheDir({}, "darwin", "/h")).toBe(join("/h", "Library", "Caches", "kitshn"));
    expect(isLive({ kind: "member", before: [] })).toBe(true);
  });
});
