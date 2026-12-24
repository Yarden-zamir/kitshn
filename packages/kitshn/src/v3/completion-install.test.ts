import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { completionScript, planCompletion, tabOf } from "./completion.ts";

const has = (shell: string) => spawnSync(shell, ["-c", "exit 0"]).status === 0;
/** A set-up starts a real shell or two, and PowerShell takes its time. */
const SLOW = 30_000;

let home: string;
let env: Record<string, string>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kitshn-install-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  // A kitshn that prints its scripts, and offers two names on each Tab.
  for (const shell of ["zsh", "bash", "fish", "powershell"] as const)
    writeFileSync(join(bin, `${shell}.script`), completionScript(shell));
  writeFileSync(join(bin, "tab"), ":\nbox\tonline\tMachines\t\nit's $(touch PWNED)\t\tMachines\t\n");
  writeFileSync(
    join(bin, "kitshn"),
    `#!/bin/sh
case "$1" in
  completion) cat "${bin}/$2.script" ;;
  *) printf '%s\\n' "$@" > "${bin}/argv"
     # fish gets two columns (completion.test.ts), the others four.
     if [ "$3" = fish ]; then cut -f 1,2 "${bin}/tab"; else cat "${bin}/tab"; fi ;;
esac
`,
  );
  chmodSync(join(bin, "kitshn"), 0o755);
  env = { HOME: home, PATH: `${bin}:${process.env["PATH"]}`, TERM: "xterm" };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const file = (name: string) => join(home, name);
const write = (name: string, text: string) => {
  mkdirSync(dirname(file(name)), { recursive: true });
  writeFileSync(file(name), text);
};
const install = async (shell: string | null, over: Record<string, string> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    env: { ...env, ...over },
    cwd: home,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    write: () => {},
  };
  const code = await runCli(["completion", "install", ...(shell === null ? [] : [shell])], io);
  return { code, said: [...out, ...err].join("\n") };
};
const inShell = (shell: string, args: readonly string[]) => {
  const ran = spawnSync(shell, args, { env, cwd: home, encoding: "utf8" });
  expect(existsSync(file("PWNED"))).toBe(false);
  return ran.stdout.split(/\r?\n/).filter((line) => line !== "");
};

describe("kitshn completion install", () => {
  it.skipIf(!has("zsh"))(
    "adds one block to the start file of zsh, once, and starts nothing in it",
    async () => {
      write(".zshrc", "alias a=b");
      const first = await install(null, { SHELL: "/bin/zsh" });
      expect(first.code).toBe(EXIT.ok);
      expect(first.said).toContain(`Changed: ${file(".zshrc")}`);
      expect(first.said).toContain('In this shell, run:\n  eval "$(kitshn completion zsh)"');
      const text = readFileSync(file(".zshrc"), "utf8");
      expect(text.startsWith("alias a=b\n# >>> kitshn completion >>>\n")).toBe(true);
      expect((await install("zsh")).said).toContain("Nothing changed.");
      expect(readFileSync(file(".zshrc"), "utf8")).toBe(text);
      // With no completion system, the first Tab starts it. With one, the first Tab on kitshn gets the script.
      expect(inShell("zsh", ["-ic", "bindkey '^I'; print ${+functions[compdef]}"])).toEqual([
        '"^I" _kitshn_tab',
        "0",
      ]);
      write(".zshrc", `autoload -Uz compinit; compinit -i\n${text}`);
      expect(
        inShell("zsh", [
          "-ic",
          "print $_comps[kitshn]; words=(kitshn ''); CURRENT=2; compadd() { :; }; zstyle() { return 1 }; _kitshn_load; print $_comps[kitshn]",
        ]),
      ).toEqual(["_kitshn_load", "_kitshn"]);
    },
    SLOW,
  );

  it.skipIf(!has("zsh"))(
    "gives Tab back to the widget that had it, and runs that one",
    async () => {
      write(".zshrc", "my-tab() { :; }\nzle -N my-tab\nbindkey '^I' my-tab\n");
      await install("zsh");
      const press =
        "zle() { [[ $1 == -* ]] || print zle $*; }; _kitshn_tab; bindkey '^I'; print $_comps[kitshn]";
      expect(inShell("zsh", ["-ic", press])).toEqual(["zle my-tab", '"^I" my-tab', "_kitshn_load"]);
      write(".zshrc", "");
      await install("zsh");
      expect(inShell("zsh", ["-ic", press]).slice(0, 2)).toEqual([
        "zle expand-or-complete",
        '"^I" expand-or-complete',
      ]);
    },
    SLOW,
  );

  it.skipIf(!has("zsh"))(
    "finds the folder that .zshenv names, and keeps a symlink one",
    async () => {
      write(".zshenv", "ZDOTDIR=$HOME/z\n");
      write("dotfiles/zshrc", "");
      mkdirSync(file("z"));
      symlinkSync(file("dotfiles/zshrc"), file("z/.zshrc"));
      expect((await install("zsh")).code).toBe(EXIT.ok);
      expect(lstatSync(file("z/.zshrc")).isSymbolicLink()).toBe(true);
      expect(readFileSync(file("dotfiles/zshrc"), "utf8")).toContain("compdef _kitshn_load kitshn");
      expect(existsSync(file(".zshrc"))).toBe(false);
    },
    SLOW,
  );

  it(
    "adds a block to the file that a new bash reads, which gets the script at the first Tab",
    async () => {
      const rc = process.platform === "darwin" ? ".bash_profile" : ".bashrc";
      expect((await install("bash")).said).toContain(file(rc));
      const tab = `COMP_LINE="kitshn run "; COMP_POINT=11; COMP_WORDS=(kitshn run ""); COMP_CWORD=2`;
      const found = inShell("bash", [
        "-c",
        `. ~/${rc}; complete -p kitshn; ${tab}; _kitshn_load; printf '%s\\n' "\${COMPREPLY[@]}"; complete -p kitshn`,
      ]);
      expect(found).toEqual([
        "complete -o nospace -F _kitshn_load kitshn",
        "box ",
        "it\\'s\\ \\$\\(touch\\ PWNED\\) ",
        "complete -o nospace -F _kitshn kitshn",
      ]);
      // A login file that sh reads too stays quiet there.
      expect(inShell("sh", ["-c", `. ~/${rc}`])).toEqual([]);
      write(".bash_profile", "[ -f ~/.bashrc ] && . ~/.bashrc\n");
      write(".bashrc", "");
      expect((await install("bash")).said).toContain(file(".bashrc"));
    },
    SLOW,
  );

  const BASH_COMPLETION = "/usr/share/bash-completion/bash_completion";
  it.skipIf(!existsSync(BASH_COMPLETION))(
    "writes only a file of its own where bash-completion loads it",
    async () => {
      const start = `. ${BASH_COMPLETION}\n`;
      write(".bashrc", start);
      const own = file(".local/share/bash-completion/completions/kitshn");
      expect((await install("bash")).said).toContain(`Changed: ${own}`);
      expect(readFileSync(file(".bashrc"), "utf8")).toBe(start);
      expect((await install("bash")).said).toContain("Nothing changed.");
      expect(
        inShell("bash", [
          "-ic",
          "{ _comp_load kitshn || __load_completion kitshn; } 2>/dev/null; complete -p kitshn",
        ]),
      ).toEqual(["complete -o nospace -F _kitshn kitshn"]);
    },
    SLOW,
  );

  it("writes only a file of its own for fish, and never over another one", async () => {
    const own = file(".config/fish/completions/kitshn.fish");
    expect((await install("fish")).said).toContain(`Changed: ${own}`);
    expect((await install("fish")).said).toContain("Nothing changed.");
    if (has("fish")) expect(inShell("fish", ["-c", 'complete -C "kitshn run b"'])).toEqual(["box\tonline"]);
    writeFileSync(own, "# mine\n");
    const kept = await install("fish");
    expect(kept.code).toBe(EXIT.failed);
    expect(kept.said).toContain("holds something else, so it stays as it is.");
    expect(readFileSync(own, "utf8")).toBe("# mine\n");
  });

  it("changes nothing where a line loads it already, and says what to do where it cannot write", async () => {
    write(".zshrc", '# kitshn completion\neval "$(kitshn completion zsh)"\n');
    expect((await install("zsh")).said).toContain("Nothing changed.");
    write(".config", "a file, so no folder can be there");
    const blocked = await install("fish");
    expect(blocked.code).toBe(EXIT.failed);
    expect(blocked.said).toContain("kitshn completion fish | source");
    const unknown = await install(null, { SHELL: "/bin/tcsh" });
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.said).toContain("kitshn completion install zsh|bash|fish|powershell");
  });
});

describe("PowerShell", () => {
  it("sends the words as Base64, so an empty one and quotes arrive", () => {
    const words = ["run", 'it\'s "é"', ""];
    const tab = tabOf(
      ["__complete", "--shell", "powershell", "--", Buffer.from(words.join("\0")).toString("base64")],
      "app",
    );
    expect(tab).toMatchObject({ plan: planCompletion(words, "app") });
  });

  it.skipIf(!has("pwsh"))(
    "completes in a real one from its profile, with names in quotes, and hands over after --",
    async () => {
      const first = await install(null, { PSModulePath: `${home}/.local/share/powershell/Modules` });
      expect(first.said).toContain("Tab completion for powershell works in each new shell.");
      expect((await install("pwsh")).said).toContain("Nothing changed.");
      const complete = (line: string) =>
        inShell("pwsh", [
          "-NoLogo",
          "-Command",
          `(TabExpansion2 '${line}' ${line.length}).CompletionMatches | ForEach-Object { $_.CompletionText }`,
        ]);
      expect(complete("kitshn run ")).toEqual(["box", "'it''s $(touch PWNED)'"]);
      const argv = readFileSync(file("bin/argv"), "utf8").trim().split("\n");
      expect(argv.slice(0, 4)).toEqual(["__complete", "--shell", "powershell", "--"]);
      expect(Buffer.from(argv[4]!, "base64").toString()).toBe("run\0");
      writeFileSync(file("bin/tab"), ":command\n");
      writeFileSync(file("report.txt"), "");
      expect(complete("kitshn run box -- Get-ChildIte").join()).toContain("Get-ChildItem");
      expect(complete("kitshn run box -- cat ./repo").join()).toContain("report.txt");
    },
    4 * SLOW,
  );
});
