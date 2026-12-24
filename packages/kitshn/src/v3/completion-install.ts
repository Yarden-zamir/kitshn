// `kitshn completion install`: Tab completion in each new shell. fish and bash-completion load a file of our own. Else
// one marked block goes into the start file. Both only name a loader, which gets the script from kitshn at the first
// Tab: a shell starts as fast as before, and a new version of kitshn needs no new set-up.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { errorText, fail, usage } from "../cli-error.ts";
import { COMPLETION_SHELLS } from "./commands.ts";
import type { CliIo } from "./common.ts";
import { isShell, type Shell } from "./completion.ts";

/** What turns completion on in an open shell, or by hand in a start file. */
const LINES: Readonly<Record<Shell, string>> = {
  zsh: 'eval "$(kitshn completion zsh)"',
  bash: 'eval "$(kitshn completion bash)"',
  fish: "kitshn completion fish | source",
  powershell: "kitshn completion powershell | Out-String | Invoke-Expression",
};

const BLOCKS: Partial<Record<Shell, string>> = {
  // A zsh without the completion system starts it at the first Tab, because that would double its start.
  zsh: `_kitshn_load() {
  local script="$(kitshn completion zsh 2>/dev/null)"
  [[ -n "$script" ]] && eval "$script" && _kitshn "$@"
}
if (( $+functions[compdef] )); then
  compdef _kitshn_load kitshn
else
  # Tab goes back to what it ran before, such as the completion of fzf.
  _kitshn_was=\${"$(bindkey '^I')"##* }
  _kitshn_tab() {
    bindkey '^I' $_kitshn_was
    autoload -Uz compinit && compinit -i && compdef _kitshn_load kitshn
    zle $_kitshn_was
  }
  zle -N _kitshn_tab
  bindkey '^I' _kitshn_tab
fi`,
  // `sh` can read the same file.
  bash: `if [ -n "$BASH_VERSION" ]; then
  _kitshn_load() { eval "$(kitshn completion bash 2>/dev/null)"; declare -F _kitshn >/dev/null && _kitshn; }
  complete -o nospace -F _kitshn_load kitshn
fi`,
  powershell: `Register-ArgumentCompleter -Native -CommandName kitshn -ScriptBlock {
  ${LINES.powershell}
  if ($global:KitshnCompleter) { & $global:KitshnCompleter @args }
}`,
};

/** What a shell prints behind an `@` after its own start files, or null. It gets no terminal to take over. */
const ask = (env: CliIo["env"], shell: string, ...args: readonly string[]) =>
  new Promise<string | null>((done) => {
    const detached = process.platform !== "win32";
    const child = spawn(shell, args, {
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "ignore"],
      detached,
      timeout: 10_000,
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.once("error", () => done(null));
    child.once("close", () => done(/^@(.+?)\r?$/m.exec(out)?.[1] ?? null));
  });

/** The program of the shell here: PowerShell tells its children by `PSModulePath`, the others by `SHELL`. */
function programHere(env: CliIo["env"]): string {
  const modules = env["PSModulePath"];
  if (modules === undefined && process.platform !== "win32") return env["SHELL"] ?? "";
  // Windows PowerShell 5.1 looks in WindowsPowerShell first.
  return /^[^;:]*(:[^;:]*)?[\\/]PowerShell[\\/]/i.test(modules ?? "") ? "pwsh" : "powershell";
}
const shellName = (program: string) =>
  basename(program)
    .replace(/\.exe$/i, "")
    .replace(/^pwsh$/, "powershell");

/** The file that loads completion: one of our own (`own`), or a start file. */
async function placeOf(
  shell: Shell,
  program: string,
  env: CliIo["env"],
): Promise<{ file: string; own?: true }> {
  const home = env["HOME"] || homedir();
  if (shell === "fish")
    return {
      file: join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "fish/completions/kitshn.fish"),
      own: true,
    };
  if (shell === "zsh")
    return {
      file: join((await ask(env, program, "-c", 'print -r -- "@${ZDOTDIR:-$HOME}"')) ?? home, ".zshrc"),
    };
  if (shell === "powershell") {
    const runs = "if ((Get-ExecutionPolicy) -notin 'Restricted', 'AllSigned')";
    const profile = await ask(
      env,
      program,
      "-NoProfile",
      "-Command",
      `${runs} { '@' + $PROFILE.CurrentUserAllHosts }`,
    );
    return {
      file: profile ?? fail(`${program} runs no profile here. In each shell, run:\n  ${LINES[shell]}`),
    };
  }
  // Terminals of macOS open login shells, which read another file than .bashrc.
  const login = process.platform === "darwin";
  const data = "${BASH_COMPLETION_USER_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion}";
  const loads = "{ declare -F _comp_load || declare -F __load_completion; } >/dev/null";
  const folder = await ask(env, program, login ? "-lic" : "-ic", `${loads} && printf '\\n@%s\\n' "${data}"`);
  if (folder !== null) return { file: join(folder.split(":")[0]!, "completions/kitshn"), own: true };
  const files = [".bash_profile", ".bash_login", ".profile"].map((name) => join(home, name));
  const profile = files.find((file) => existsSync(file)) ?? files[0]!;
  const reads = existsSync(profile) && readFileSync(profile, "utf8").includes("bashrc");
  return { file: login && !reads ? profile : join(home, ".bashrc") };
}

export async function installCompletion(wanted: string | undefined, io: CliIo): Promise<void> {
  const here = programHere(io.env);
  const shell = shellName(wanted ?? here);
  if (!isShell(shell))
    return usage(`Name your shell: kitshn completion install ${COMPLETION_SHELLS.join("|")}.`);
  // The very program that runs here, such as a newer bash than the one of the system.
  const program = shellName(here) === shell ? here : shell === "powershell" ? "pwsh" : shell;
  const { file, own } = await placeOf(shell, program, io.env);
  const now = `In this shell, run:\n  ${LINES[shell]}`;
  const text = own
    ? `# Written by kitshn completion install.\n${LINES[shell]}\n`
    : `# >>> kitshn completion >>>\n${BLOCKS[shell]}\n# <<< kitshn completion <<<\n`;
  try {
    const old = existsSync(file) ? readFileSync(file, "utf8") : "";
    // A line of the person that loads it counts too.
    if (/^[^#\n]*kitshn completion/m.test(old))
      return io.out(`Tab completion for ${shell} is set up already in ${file}. Nothing changed.\n${now}`);
    // UTF-16, as an old PowerShell writes it, starts with bytes that are no UTF-8.
    if ((own && old !== "") || old.startsWith("\ufffd"))
      return fail(`${file} holds something else, so it stays as it is. ${now}`);
    mkdirSync(dirname(file), { recursive: true });
    // Both write through a symlink, as in a folder of dotfiles.
    if (own) writeFileSync(file, text);
    else appendFileSync(file, (old === "" || old.endsWith("\n") ? "" : "\n") + text);
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return fail(`cannot write ${file}: ${errorText(error)}. ${now}`);
  }
  const undo = own ? "delete that file" : 'delete the block between the two "kitshn completion" lines';
  io.out(
    `Tab completion for ${shell} works in each new shell. Changed: ${file}\nTo take it out, ${undo}.\n${now}`,
  );
}
