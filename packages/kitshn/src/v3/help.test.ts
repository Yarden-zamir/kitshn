import { kernelOps } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { COMMANDS, EXIT, OPTIONS, SERVER_COMMANDS, runCli } from "./cli.ts";
import { COMMAND_SPECS, commandNames, flagsOf, specsOf, type FlagSpec } from "./commands.ts";
import type { CliIo } from "./common.ts";
import { LOOKS, commandHelp, overview, shellLine, shellQuote, suggest, unknownCommand } from "./help.ts";
import { validateCommand } from "./grammar.ts";
import { SSH_AGENT_OPTIONS } from "./ssh-agent.ts";
import { fakeKitshn, refuse } from "./testkit.ts";

type Options = Readonly<
  Record<
    string,
    { readonly type: "string" | "boolean"; readonly multiple?: boolean; readonly short?: string }
  >
>;

/** Each flag of `specs` is an option of the parser, with the same type, and each option has a flag. */
function sameFlags(flags: readonly FlagSpec[], options: Options, ignored: readonly string[] = []) {
  for (const flag of flags) {
    const option = options[flag.name];
    expect(option, `--${flag.name}`).toBeDefined();
    expect(option!.type, `--${flag.name}`).toBe(flag.value === undefined ? "boolean" : "string");
    expect(option!.multiple === true, `--${flag.name} multiple`).toBe(flag.multiple === true);
    expect(option!.short, `--${flag.name} short`).toBe(flag.short);
  }
  const named = new Set(flags.map((flag) => flag.name));
  for (const name of Object.keys(options)) if (!ignored.includes(name)) expect(named, name).toContain(name);
}

describe("the command registry", () => {
  it("names the flags that the parsers of runCli and ssh-agent take, both ways", () => {
    const app = COMMAND_SPECS.filter((spec) => spec.scope === "app" && spec.name !== "ssh-agent");
    sameFlags(
      app
        .flatMap(flagsOf)
        .filter((flag, index, all) => all.findIndex((each) => each.name === flag.name) === index),
      OPTIONS,
    );
    const agent = COMMAND_SPECS.find((spec) => spec.name === "ssh-agent")!;
    sameFlags(
      flagsOf(agent).filter((flag) => flag.name !== "help"),
      SSH_AGENT_OPTIONS,
    );
  });

  it("is the command list of runCli, and gives every visible command a synopsis and an example", () => {
    expect([...COMMANDS].sort()).toEqual(
      [...new Set(COMMAND_SPECS.filter((spec) => spec.scope === "app").map((spec) => spec.name))].sort(),
    );
    for (const name of ["check", "types", "try", "completion", "help", "__complete"])
      expect(SERVER_COMMANDS.has(name)).toBe(false);
    for (const spec of COMMAND_SPECS.filter((each) => !each.hidden)) {
      expect(spec.examples.length, spec.name).toBeGreaterThan(0);
      for (const usage of spec.usage) expect(usage.startsWith(spec.name), usage).toBe(true);
    }
  });
});

const io = (out: string[], err: string[], extra: Partial<CliIo> = {}): CliIo => ({
  // No server, no token and no login: help must not need them.
  env: {},
  cwd: "/",
  out: (line) => out.push(line),
  err: (line) => err.push(line),
  write: () => {},
  fetch: () => Promise.reject(new Error("help must not call kitshn")),
  login: {
    read: () => Promise.reject(new Error("help must not read the login")),
    write: () => Promise.reject(new Error("no")),
  },
  ...extra,
});

describe("kitshn --help", () => {
  it("groups the commands, one line each, and ends with where the flags are", () => {
    const text = overview("app");
    for (const group of ["Apps & recipes", "Machines & remote", "Secrets & devices", "Tools & API", "Shell"])
      expect(text).toContain(`\n${group}\n`);
    expect(text).toContain("\n  vault       read and set the keys of your stores\n");
    expect(text).not.toContain("__complete");
    // The npm CLI shows no daemon command; the daemon binary shows both.
    expect(text).not.toContain("  status ");
    expect(overview("daemon")).toContain("\nDaemon & setup\n  status ");
    expect(text.split("\n").at(-1)).toBe("Run kitshn <command> --help for flags and examples.");
    expect(text).not.toContain("\u001b[");
    expect(overview("app", true)).toContain("\u001b[1mApps & recipes\u001b[0m");
  });

  it("prints the overview and each command's own help with no server, token or login", async () => {
    for (const argv of [[], ["--help"], ["-h"], ["help"]]) {
      const out: string[] = [];
      expect(await runCli(argv, io(out, []))).toBe(EXIT.ok);
      expect(out.join("\n")).toBe(overview("app"));
    }
    for (const spec of specsOf("app").filter((each) => !each.hidden)) {
      for (const argv of [
        [spec.name, "--help"],
        ["help", spec.name],
        [spec.name, "-h"],
      ]) {
        const out: string[] = [];
        const err: string[] = [];
        expect(await runCli(argv, io(out, err)), argv.join(" ")).toBe(EXIT.ok);
        expect(err).toEqual([]);
        expect(out.join("\n")).toBe(commandHelp(spec.name, "app"));
      }
    }
  });

  it("shows the synopsis, subcommands, flags and examples of one command", () => {
    const vault = commandHelp("vault", "app")!;
    expect(vault).toContain("  kitshn vault get <store> <KEY>");
    expect(vault).toContain("\nSubcommands\n  list ");
    expect(vault).toContain("--raw");
    expect(vault).toContain("--server <url>");
    expect(vault).toContain("  kitshn vault run personal,work -- npm test");
    // The daemon binary adds --as-machine, and shows both commands of a shared name.
    expect(commandHelp("vault", "daemon")).toContain("--as-machine");
    expect(commandHelp("ssh", "daemon")).toContain("kitshn ssh install");
    expect(commandHelp("ssh", "daemon")).toContain(
      "use --data with the full path to the daemon user’s data folder",
    );
    const ssh = commandHelp("ssh", "app")!;
    expect(ssh).not.toContain("ssh install");
    expect(ssh).toContain("Both user@machine and --user reject other accounts and root.");
    expect(commandHelp("status", "app")).toBeNull();
  });
});

describe("errors that name the next command", () => {
  it.each([
    ["history", "op diagnostics.read"],
    ["data", "op site.export"],
  ])("suggests a real command on the first line for %s", async (word, command) => {
    const err: string[] = [];
    expect(await runCli([word], io([], err))).toBe(EXIT.usage);
    expect(err[0]?.split("\n")[0]).toContain("Did you mean kitshn " + command);
  });

  it("suggests the closest command for an unknown one, with no wall of usage", async () => {
    expect(suggest("valut", ["vault", "paste"])).toBe("vault");
    expect(suggest("sen", ["send", "ssh"])).toBe("send");
    expect(suggest("xyz", ["vault", "paste"])).toBeNull();
    const err: string[] = [];
    expect(await runCli(["valut", "list"], io([], err))).toBe(EXIT.usage);
    expect(err).toEqual([`kitshn: ${unknownCommand("valut", "app")}`]);
    expect(err[0]).toBe(
      "kitshn: unknown command.\nDid you mean:\n  kitshn vault\nRun kitshn --help to see all commands.",
    );
  });

  it.each(["clip", "paste", "git-cred", "apply", "rekey", "rotate-key"])(
    "says what to do in place of kitshn %s",
    async (word) => {
      expect(commandNames("app")).not.toContain(word);
      const err: string[] = [];
      expect(await runCli([word], io([], err))).toBe(EXIT.usage);
      expect(err[0]).toMatch(new RegExp(`^kitshn: kitshn ${word} is gone\\. Use .+\\.$`));
    },
  );

  it.each([
    ["site.rows", "Did you mean:\n  kitshn op site.rows_list"],
    ["card.mov", "Did you mean:\n  kitshn op card.move"],
    ["jobs.lists", "Did you mean:\n  kitshn op jobs.list"],
    ["secret.list", "Did you mean:\n  kitshn op secrets.list"],
    ["usage.read", "The plain command for it:\n  kitshn usage"],
    ["asks.list", "The plain command for it:\n  kitshn asks"],
    ["history.list", "Did you mean kitshn op diagnostics.read for recent changes (owners only)?"],
    ["release.revert", "The ops of release: revise, activate."],
    // Somebody who wants to look reads no list of changes.
    ["release.list", null],
    ["card.get", "To look at it:\n  kitshn ls\n  kitshn show <card>"],
    ["members.list", "To look at it:\n  kitshn ls --kind member"],
    ["change.read", "Did you mean kitshn op diagnostics.read for recent changes (owners only)?"],
    ["nonsense.x", null],
    // Two letters in each half make another word, and nobody is told to take something away.
    ["devise.remote", null],
    ["card.delet", "The ops of card: move, delete."],
  ])("says what to use for the op %s, which kitshn does not have", async (name, says) => {
    const ops = [
      "device.revoke",
      "ask.read",
      "card.move",
      "card.delete",
      "jobs.list",
      "release.revise",
      "release.activate",
    ];
    const tools = [...ops, "secrets.list", "site.rows_list", "site.rows_mutate"].map((op) => ({ name: op }));
    const server = await fakeKitshn(({ path }) =>
      path === "/mcp"
        ? { json: { jsonrpc: "2.0", id: 1, result: { tools } } }
        : refuse(`No op ${name}.`, "not-found"),
    );
    const err: string[] = [];
    const env = { KITSHN_SERVER: server.url, KITSHN_TOKEN: "a:b" };
    expect(await runCli(["op", name], io([], err, { env, fetch }))).toBe(EXIT.failed);
    await server.close();
    const lines = [
      `kitshn: No op ${name}.`,
      ...(says === null ? [] : [says]),
      "Run kitshn tool list to see all ops.",
    ];
    expect(err).toEqual([lines.join("\n")]);
  });

  it.each([...LOOKS].flatMap(([word, lines]) => lines.map((line) => [word, line] as const)))(
    "names a command that exists for a look at %s: %s",
    (_word, line) => {
      const words = line.split(" ");
      expect(commandNames("app")).toContain(words[0]);
      expect(validateCommand(words, "app")).toBeNull();
    },
  );

  it("follows a bad argument with the synopsis of that subcommand", async () => {
    const err: string[] = [];
    expect(
      await runCli(
        ["vault", "get"],
        io([], err, { env: { KITSHN_SERVER: "https://kit.example", KITSHN_TOKEN: "a:b" } }),
      ),
    ).toBe(EXIT.usage);
    expect(err).toEqual([
      "kitshn: vault get needs a store.\nUsage:\n  kitshn vault get <store> <KEY>\nRun kitshn vault --help for flags and examples.",
    ]);
  });

  it("names the export of the server, with no synopsis, when no server is set", async () => {
    const err: string[] = [];
    expect(await runCli(["vault", "list"], io([], err))).toBe(EXIT.usage);
    expect(err).toEqual([
      "kitshn: no kitshn server named. Pass --server <url>, or set it once for this shell:\n  export KITSHN_SERVER=https://kitshn.example.com",
    ]);
  });

  it("keeps a -h after the machine of a remote command for that command", async () => {
    const err: string[] = [];
    expect(await runCli(["run", "box", "df", "-h"], io([], err))).toBe(EXIT.usage);
    expect(err[0]).toContain("Pass -- before remote command flags");
  });

  it("quotes a word for a POSIX shell only when it needs it", () => {
    expect(shellQuote("vault")).toBe("vault");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellLine(["op", "card.move", '{"cardId":"a"}', "$HOME"])).toBe(
      `op card.move '{"cardId":"a"}' '$HOME'`,
    );
  });
});

describe("the examples of op and tool call", () => {
  it("name only input fields of the kernel op that they call", () => {
    const checked: string[] = [];
    for (const spec of COMMAND_SPECS)
      for (const example of spec.examples) {
        const words = example.split(" ");
        const isOp = example.startsWith("kitshn op ");
        const name = isOp ? words[2] : example.startsWith("kitshn tool call ") ? words[3] : undefined;
        if (name === undefined || !Object.hasOwn(kernelOps, name)) continue;
        const input = kernelOps[name as keyof typeof kernelOps].input;
        // An input of several shapes (a Union) has no one field list to check against.
        if (!("fields" in input)) continue;
        const fields = Object.keys(input.fields);
        const start = example.indexOf("'{");
        const keys = isOp
          ? start === -1
            ? []
            : Object.keys(JSON.parse(example.slice(start + 1, example.lastIndexOf("}") + 1)) as object)
          : words.flatMap((word, index) => (words[index - 1] === "--arg" ? [word.split("=")[0]!] : []));
        for (const key of keys) expect(fields, example).toContain(key);
        checked.push(example);
      }
    expect(checked.some((example) => example.includes("card.move"))).toBe(true);
  });
});
