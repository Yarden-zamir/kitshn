import { describe, expect, it } from "vitest";
import { runCli, EXIT } from "./cli.ts";
import { flagsFor, specsOf } from "./commands.ts";
import { planCompletion } from "./completion.ts";
import { validateCommand } from "./grammar.ts";
import { commandHelp } from "./help.ts";

describe("local argument checks", () => {
  it.each([
    "deploy --example_private",
    "deploy --example-private",
    "deploy --app --example_private",
    "deploy --live=example_private",
    "deploy example_private",
    "restart example_private example_private",
    "rollback example_private example_private",
  ])("never copies rejected operands for %s", (line) => {
    const error = validateCommand(line.split(" "), "app");
    expect(error).toBeTruthy();
    expect(error).not.toMatch(/example[_-]private/);
  });
  it.each(["run box ls -la", "ssh box sh -c x", "vault run personal cmd --foreign"])(
    "explains the missing separator for %s",
    (line) => {
      expect(validateCommand(line.split(" "), "daemon")).toContain("Pass -- before");
    },
  );
  it("requires an HTTP or HTTPS server before join", () => {
    for (const protocol of ["http", "https"])
      expect(
        validateCommand(["join", "code", "--server", protocol + "://example.invalid"], "daemon"),
      ).toBeNull();
    for (const server of [
      "ftp://example.invalid",
      "file:///tmp/example",
      "https://user@example.invalid",
      "example.invalid",
    ])
      expect(validateCommand(["join", "code", "--server", server], "daemon")).toContain("--server");
  });
  it("distinguishes a boolean --env prefix from a name=value pair before the command", () => {
    for (const scope of ["app", "daemon"] as const) {
      const plan = planCompletion(["--env", "--target", "box", ""], scope);
      expect(plan.command).toBeNull();
      expect(plan.dynamic).toBeNull();
      expect(plan.candidates.map((c) => c.value)).toContain("ssh-agent");
      expect(planCompletion(["--env", "A=1", ""], scope).command).toBeNull();
      expect(planCompletion(["--env", "A=1", "run", "--"], scope).command).toBe("run");
    }
  });
  it("plans prefix value flags like dispatch", () => {
    for (const scope of ["app", "daemon"] as const) {
      expect(planCompletion(["--dir", ""], scope)).toMatchObject({
        command: null,
        files: "dirs",
        dynamic: null,
      });
      const pending = planCompletion(["--dir", "deploy", ""], scope);
      expect(pending.command).toBeNull();
      expect(pending.candidates.map((c) => c.value)).toContain("check");
      expect(planCompletion(["--dir", "deploy", "check", "--"], scope)).toEqual(
        planCompletion(["check", "--dir", "deploy", "--"], scope),
      );
      expect(planCompletion(["--app", "deploy", "try", "--"], scope).command).toBe("try");
    }
  });
  it.each([
    "run box echo --detach",
    "run box echo -- -n",
    "run box ls --help",
    "ssh box echo --user me",
    "vault run personal df -h",
    "ssh-agent --target box --env --",
    "access",
    "access web --preview",
    "access web --intent why",
    "access grant web alex --level use",
    "access grant web alex --permanent",
    "access grant web alex --level use --permanent --until 2099-01-01T12:00Z",
    "access edit wire --preview",
    "access edit wire --level owner",
    "access edit wire --level view --level use",
    "access edit wire --op data.read --op data.read",
    "access edit wire --op secrets.read",
    "access edit wire --op data.read --unrestricted",
    "access edit wire --approver alex --no-approver",
    "access edit wire --require-passkey --no-require-passkey",
    "access revoke wire --level use",
    "access revoke wire extra",
    "share 0",
    "share localhost:99999 --card c --hostname h",
    "logs box --plugin bad/name",
    "do box bad/name",
    "forward box notaport",
    "forward box 123:456:789",
    "cp a b",
    "send a.txt box --offline --ttl bad",
    "clip --ttl bad",
    "op state.read {bad",
    "tool call state.read null",
    "deploy --app web --app docs",
    "deploy --app=",
    "deploy -- web",
    "redeploy web --release old",
    "restart web --service api --service worker",
    "rollback box extra",
    "logs box --live --tail 10",
    "logs box --dir here --plugin compose",
    "stats box --kind other",
    "stats box --window 3h",
    "run box --sync --detach -- make",
    "run box --sh",
    "run box --sh echo extra",
    "run box --sh echo -- extra",
    "run box --sh echo --sh date",
    "run box --timeout 0 -- echo",
    "run box --timeout 1e100 -- echo",
    "run box --json --timeout 541 -- echo",
    "run box --out file -- make",
    "run box --dir here -- make",
    "run box --server https://example.org --server=https://example.org -- true",
    "run box -n --no-stdin -- cat",
    "run box -n --json -- true",
    "run box --no-stdin --detach -- true",
    "run box --json --detach --timeout 1 -- echo",
    "do box test --stdin --detach",
    "do box test abc",
    "do box test n=0 n=1",
    "do box test --cwd here",
    "cp a box:b c",
    "send file box --ttl 2h",
    "share file --card report --public",
    "jobs attach box job --follow",
    "jobs logs box job --stdin",
    "jobs stop box job --json",
    "jobs logs box",
    "jobs box job extra",
    "jobs box --follow",
    "asks --timeout 2",
    "asks wait id again",
    "vault get store KEY --raw",
    "vault set store KEY hidden",
    "vault list -- echo",
    "tool list --input -",
    "tool list --arg value=1",
    'tool call state.read {"_intent":"old"} --arg _intent=new',
    "tool list --intent reason",
    "tool call op {} --input -",
    "mcp --intent reason",
    "mcp --passkey",
    "login --intent reason",
    "op test {} {}",
    "ssh-agent list --target box --data here",
    "ssh-agent init --target box",
    "ssh-agent --target box --ask-timeout 0",
    "ssh-agent --target box --env -- git",
    "clip --from box",
    "paste --once",
    "clip --clear --once",
    "paste --to box",
    "clip --to box --card card",
    "completion bash --live",
    "types --json",
    "check --app web",
    "try --app app --app other",
  ])("rejects %s before obtaining credentials or opening inputs", async (line) => {
    const argv = line.split(" ");
    for (const scope of ["app", "daemon"] as const)
      expect(validateCommand(argv, scope), scope).not.toBeNull();
    const unexpected = (): never => {
      throw new Error("Unexpected I/O");
    };
    const errors: string[] = [];
    const code = await runCli(argv, {
      env: {},
      cwd: "/",
      get credentials(): never {
        return unexpected();
      },
      out: unexpected,
      err: (line) => errors.push(line),
      write: unexpected,
      stdin: unexpected,
      input: unexpected,
      fetch: unexpected,
    });
    expect(code).toBe(EXIT.usage);
    expect(errors.join("")).not.toContain("hidden");
  });
  it.each([
    "run box echo --as-machine",
    "ssh box echo --as-machine",
    "vault run personal echo --as-machine",
    "--repo skill install",
    "--tunnel service restart",
    "service install --tunnel",
    "service restart --lines 8",
    "service logs --lines 1 --lines 2",
    "skill check --repo",
    "ssh install --user root",
    "mesh --config other",
    "mesh --socket /s --data /d",
    "status --socket /s --data /d",
    "inspect a b",
    "state --as-machine --as-machine",
    "ops --as-machine --data /other",
    "inspect --socket /s --as-machine",
    "plugins --socket /s --data /other",
    "--as-machine deploy --as-machine",
    "run --config a --config b",
    "join code --server x --server y",
    "--server https://example.org join code",
    "--server join join code",
  ])("rejects daemon-specific mistakes in %s", (line) =>
    expect(validateCommand(line.split(" "), "daemon")).not.toBeNull(),
  );
  it.each([
    "access web --json --server https://example.invalid",
    "access grant web alex --level use --until 2099-01-01T12:00Z --op data.read --op=data.write --preview --json",
    "access grant web alex --level control --permanent --approver sam --require-passkey --passkey",
    "--level view access edit wire --permanent --unrestricted --no-approver --no-require-passkey",
    "access revoke wire --intent cleanup --preview --json",
    "run box uptime",
    "run box --timeout 60 -- echo",
    "run box --sh pwd",
    "run box --sync --timeout 5 --sh pwd",
    "do box test --stdin --timeout 5",
    "run --json box uptime",
    "--dir deploy check",
    "--app web deploy",
    "--env ssh-agent --target box",
    "--env --target box ssh-agent",
    "run box -- df -h",
    "run box -- --as-machine --as-machine --help",
    "ssh box -- echo --server x",
    "run box --env A=1 --env B=2 --secrets one --secrets two -- true",
    "run box --sync --dir src --out foo --out bar -- make",
    "do box test x=0 y=false --detach --json",
    "jobs box id --json",
    "jobs attach box id --stdin",
    "jobs logs box id --follow",
    "vault run personal -- cli --raw --passkey",
    "git-cred store",
    "git-cred erase",
    "ssh-agent list --data dir --json",
    "ssh-agent --target host --env",
    "ssh-agent --target host -- sh -c cmd",
    "tool call example --arg x=1 --arg y=2",
    "asks wait id --timeout 0 --json",
  ])("preserves %s", (line) => {
    for (const scope of ["app", "daemon"] as const)
      expect(validateCommand(line.split(" "), scope), scope).toBeNull();
  });
  it("requires a duration when --timeout is present", () => {
    expect(validateCommand(["asks", "wait", "a", "--timeout", " "], "app")).not.toBeNull();
  });
  it("narrows overloaded daemon flags after selecting the form", () => {
    const flags = (name: string, word: string) =>
      planCompletion([name, word, "--"], "daemon").candidates.map((c) => c.value);
    expect(flags("ssh", "install")).toEqual(["--data", "--help"]);
    expect(flags("ssh", "box")).not.toContain("--data");
    expect(flags("run", "box")).not.toContain("--config");
    expect(flags("run", "box")).toContain("--as-machine");
  });
  it("offers only the installed flags for each selected subcommand", () => {
    for (const scope of ["app", "daemon"] as const)
      for (const spec of specsOf(scope)) {
        if (spec.hidden) continue;
        for (const flag of flagsFor(spec, scope))
          expect(commandHelp(spec.name, scope)).toContain("--" + flag.name);
        for (const sub of spec.subcommands ?? []) {
          const flags = planCompletion([spec.name, sub.name, "--"], scope).candidates.map((c) => c.value);
          for (const flag of flagsFor(spec, scope))
            if (flag.only)
              expect(flags.includes("--" + flag.name), spec.name + " " + sub.name + " --" + flag.name).toBe(
                flag.only.includes(sub.name),
              );
        }
      }
    expect(commandHelp("tool", "app")).not.toContain("--passkey");
    expect(commandHelp("mcp", "daemon")).not.toContain("--intent");
    expect(planCompletion(["--"], "app").candidates.map((c) => c.value)).not.toContain("--version");
  });
});
