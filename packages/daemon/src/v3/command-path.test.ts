import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CommandPath, safeFolders, shellPath } from "./command-path.ts";
import { otherKitshnLine } from "./machine-cli.ts";
import { tempFolder, until } from "./testkit.ts";

const SYSTEM = "/usr/bin:/bin";
const folderIn = (root: string, name: string, mode = 0o755) => {
  mkdirSync(join(root, name), { recursive: true });
  chmodSync(join(root, name), mode);
  return join(root, name);
};
/** A program that takes the place of the login shell: it reads its "start file" and then does what `-c` says. */
function shellIn(home: string, startFile = "") {
  const shell = join(home, "shell");
  writeFileSync(shell, `#!/bin/sh\necho started >> "${home}/starts"\n. "${home}/.profile"\neval "$2"\n`);
  chmodSync(shell, 0o755);
  writeFileSync(join(home, ".profile"), startFile);
  return shell;
}
const gone = (pid: number) => {
  try {
    return !process.kill(pid, 0);
  } catch {
    return true;
  }
};
const startsOf = (home: string) =>
  existsSync(join(home, "starts")) ? readFileSync(join(home, "starts"), "utf8").split("\n").length - 1 : 0;

function commandPath(home: string, more: Partial<ConstructorParameters<typeof CommandPath>[0]> = {}) {
  const said: string[] = [];
  const data = join(home, "data");
  mkdirSync(data, { recursive: true });
  const env = () => ({ PATH: SYSTEM, HOME: home });
  const options = {
    data,
    home,
    env,
    log: (text: string) => said.push(text),
    shell: () => join(home, "shell"),
  };
  return { path: new CommandPath({ ...options, ...more }), said, data };
}

describe.skipIf(process.platform === "win32")("the PATH of a command", { timeout: 20_000 }, () => {
  it("adds the folders of the login shell at the end, and a new daemon has them at once", async () => {
    const home = realpathSync(tempFolder());
    const mine = folderIn(home, "tools");
    shellIn(home, `echo "PATH=/nope"\nexport PATH="${mine}:/bin:$PATH"\n`);
    const { path, data, said } = commandPath(home);
    // No command waits for the shell.
    expect(path.env()["PATH"]).toBe(SYSTEM);
    await path.settled();
    expect(path.env()).toEqual({ PATH: `${SYSTEM}:${mine}`, HOME: home });
    const next = commandPath(home, { shell: () => "/no/such/shell" });
    expect(next.path.env()["PATH"]).toBe(`${SYSTEM}:${mine}`);
    await next.path.settled();
    // A failed lookup keeps the last good one.
    expect(next.path.env()["PATH"]).toBe(`${SYSTEM}:${mine}`);
    expect(next.said).toEqual([expect.stringContaining("could not say its PATH")]);
    expect([said, readFileSync(join(data, "command-path.json"), "utf8")]).toEqual([
      [],
      JSON.stringify({ path: `${mine}:/bin:${SYSTEM}` }),
    ]);
  });

  it("asks again when a command starts a day after the last answer, also with a clock that goes back", async () => {
    const home = realpathSync(tempFolder());
    shellIn(home);
    let now = 1_000_000;
    const { path } = commandPath(home, { now: () => now });
    await path.settled();
    const mine = folderIn(home, "new");
    writeFileSync(join(home, ".profile"), `PATH="$PATH:${mine}"\n`);
    now += 24 * 3600_000 - 1;
    for (let i = 0; i < 5; i++) expect(path.env()["PATH"]).toBe(SYSTEM);
    await path.settled();
    expect(startsOf(home)).toBe(1);
    now += 1;
    // This one does not wait for the answer. The next one has it.
    expect(path.env()["PATH"]).toBe(SYSTEM);
    await path.settled();
    expect([startsOf(home), path.env()["PATH"]]).toEqual([2, `${SYSTEM}:${mine}`]);
    now -= 48 * 3600_000;
    path.env();
    await path.settled();
    expect(startsOf(home)).toBe(3);
  });

  it("starts and gives commands their PATH whatever is broken in the home folder", async () => {
    const home = realpathSync(tempFolder());
    const closed = folderIn(home, "closed");
    symlinkSync(join(home, ".zshrc"), join(home, ".zshrc"));
    symlinkSync(join(closed, "rc"), join(home, ".bashrc"));
    writeFileSync(join(home, ".config"), "");
    symlinkSync(join(home, "loop"), join(home, "loop"));
    mkdirSync(join(home, "data"));
    const file = join(home, "data", "command-path.json");
    chmodSync(closed, 0);
    onTestFinished(() => chmodSync(closed, 0o755));
    const loops = [`${home}/loop`, `${home}/loop/bin`, `${closed}/bin`, `${home}/.config/bin`].join(":");
    for (const kept of [JSON.stringify({ path: loops }), "{}", "null", "[", '{"path":7}']) {
      writeFileSync(file, kept);
      // Also with a home folder that is gone.
      const { path } = commandPath(home, { home: join(home, "gone"), shell: () => "/bin/sh" });
      expect(path.env()["PATH"]).toBe(SYSTEM);
      await path.settled();
      expect(path.env()["PATH"]).toBe(SYSTEM);
      expect(path.other()).toBeNull();
    }
  });

  it("never logs what a file prints, and says once that it is broken", async () => {
    const home = realpathSync(tempFolder());
    shellIn(home, "echo token-of-the-person; echo token-of-the-person >&2; exit 1\n");
    let now = 0;
    const { path, said } = commandPath(home, { now: () => now });
    await path.settled();
    for (let times = 2; times < 4; times++) {
      now += 25 * 3600_000;
      path.env();
      await path.settled();
      expect([startsOf(home), path.env()["PATH"]]).toEqual([times, SYSTEM]);
    }
    // One line, however often.
    expect(said).toEqual([expect.stringContaining("did not say its PATH")]);
  });

  it("gives the shell no input, no terminal and a sign, and ends all of it when it is slow", async () => {
    const home = realpathSync(tempFolder());
    const shell = shellIn(
      home,
      [
        `echo "$KITSHN_READS_PATH" > "${home}/sign"`,
        `cat > "${home}/input"`,
        `(: < /dev/tty) 2>/dev/null && echo yes > "${home}/terminal"`,
        `sleep 300 &`,
        `echo "$$ $!" > "${home}/pids"`,
        "wait",
      ].join("\n"),
    );
    const before = Date.now();
    expect(await shellPath(shell, { PATH: SYSTEM }, home, 1500)).toBeNull();
    expect(Date.now() - before).toBeLessThan(5000);
    expect([readFileSync(join(home, "sign"), "utf8"), readFileSync(join(home, "input"), "utf8")]).toEqual([
      "1\n",
      "",
    ]);
    expect(existsSync(join(home, "terminal"))).toBe(false);
    const pids = readFileSync(join(home, "pids"), "utf8").trim().split(" ").map(Number);
    await until(() => pids.every(gone), "the end of the shell and its child");
  });

  it("takes the answer although a file left something in the background, and ends that too", async () => {
    const home = realpathSync(tempFolder());
    const shell = shellIn(home, `sleep 300 &\necho $! > "${home}/pid"\n`);
    expect(await shellPath(shell, { PATH: SYSTEM }, home)).toBe(SYSTEM);
    const pid = Number(readFileSync(join(home, "pid"), "utf8"));
    await until(() => gone(pid), "the end of the background program");
  });

  it.skipIf(!existsSync("/bin/bash"))("ends a program that job control took out of the group", async () => {
    const home = realpathSync(tempFolder());
    writeFileSync(join(home, ".bash_profile"), `set -m\nsleep 300 &\necho $! > "${home}/pid"\nwait\n`);
    expect(await shellPath("/bin/bash", { PATH: SYSTEM, HOME: home }, home, 1000)).toBeNull();
    const pid = Number(readFileSync(join(home, "pid"), "utf8"));
    await until(() => gone(pid), "the end of the program");
  });

  it.skipIf(!existsSync("/bin/bash"))("ends such a program also after the answer", async () => {
    const home = realpathSync(tempFolder());
    const file = `set -m\nsleep 300 >/dev/null 2>&1 &\necho $! > "${home}/pid"\n`;
    writeFileSync(join(home, ".bash_profile"), file);
    expect(await shellPath("/bin/bash", { PATH: SYSTEM, HOME: home }, home)).toContain("/bin");
    const pid = Number(readFileSync(join(home, "pid"), "utf8"));
    await until(() => gone(pid), "the end of the program");
  });

  it.skipIf(!existsSync("/usr/bin/yes"))("gives up on a file that prints without end", async () => {
    const home = realpathSync(tempFolder());
    const before = Date.now();
    expect(await shellPath(shellIn(home, "yes\n"), { PATH: SYSTEM }, home, 10_000)).toBeNull();
    expect(Date.now() - before).toBeLessThan(5000);
  });

  it.each(["/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell)))(
    "reads the interactive files of %s",
    async (shell) => {
      const home = realpathSync(tempFolder());
      const mine = folderIn(home, "in terminal");
      const line = `[ -n "$KITSHN_READS_PATH" ] && export PATH="$PATH:${mine}"\n`;
      writeFileSync(join(home, ".zshrc"), line);
      writeFileSync(join(home, ".bash_profile"), `case $- in *i*) ${line.trim()};; esac\n`);
      const path = await shellPath(shell, { PATH: SYSTEM, HOME: home, SHELL: shell }, home);
      expect(path?.split(":")).toContain(mine);
    },
  );

  it("takes only folders that are there, once, and that nobody else can write to", () => {
    const root = realpathSync(tempFolder());
    const mine = folderIn(root, "mine");
    const open = folderIn(root, "open", 0o777);
    const group = folderIn(root, "group", 0o775);
    const under = folderIn(root, "open/under");
    const sticky = folderIn(root, "sticky", 0o1777);
    const inSticky = folderIn(root, "sticky/mine");
    const world = folderIn(root, "world", 0o757);
    symlinkSync(under, join(root, "to-under"));
    symlinkSync(open, join(root, "link"));
    symlinkSync(mine, join(open, "link"));
    writeFileSync(join(root, "file"), "");
    const all = [
      "",
      ".",
      "mine",
      "~/bin",
      `${mine}/`,
      mine,
      open,
      group,
      under,
      world,
      join(root, "to-under"),
      sticky,
      inSticky,
      `${root}/link`,
      `${open}/link`,
      `${root}/file`,
      `${root}/none`,
    ];
    const trusted = process.platform !== "darwin" && process.getgid?.() === process.getuid?.();
    expect(safeFolders(all.join(":"))).toEqual([mine, ...(trusted ? [group] : []), inSticky]);
    // Another user, who owns none of them.
    expect(safeFolders(mine, 12345)).toEqual([]);
    const many = Array.from({ length: 150 }, (_, at) => folderIn(root, `many/${at}`));
    expect(safeFolders(many.join(":"))).toHaveLength(100);
  });

  it("follows each link as the system does, and looks at every folder on that way", () => {
    const root = realpathSync(tempFolder());
    const good = folderIn(root, "good/bin");
    const open = folderIn(root, "open", 0o777);
    symlinkSync(join(root, "good"), join(open, "current"));
    // Only the second link says that the way leads through a folder of everybody.
    symlinkSync("open/current", join(root, "tools"));
    symlinkSync("good", join(root, "mine"));
    // `..` after a link means the folder above its target.
    symlinkSync(join(root, "good/bin"), join(root, "deep"));
    const paths = ["tools/bin", "mine/bin", "deep/../bin", "open/../good/bin"].map(
      (path) => `${root}/${path}`,
    );
    expect(safeFolders(paths.join(":"))).toEqual([paths[1], paths[2]]);
    expect(safeFolders(good)).toEqual([good]);
  });

  it("takes links and dots as the system does", () => {
    const root = realpathSync(tempFolder());
    for (const name of ["a/b/bin", "bin", "s/mine"]) folderIn(root, name);
    chmodSync(join(root, "s"), 0o1777);
    symlinkSync("../a/./b/", join(root, "s/rel"));
    symlinkSync("../../bin", join(root, "a/b/up"));
    symlinkSync("l2", join(root, "l1"));
    symlinkSync("l1", join(root, "l2"));
    symlinkSync("nowhere", join(root, "dangling"));
    symlinkSync("/", join(root, "slash"));
    writeFileSync(join(root, "file"), "");
    const at = (paths: readonly string[]) => paths.map((path) => `${root}/${path}`);
    const yes = at(["s/rel/bin", "a/b/up", "a/b/../../bin", "s/mine", `slash${root}/bin`, "a//b/./bin/."]);
    const no = at(["l1", "l1/bin", "dangling", "file", "s", "s/.", "s/mine/..", "none/../bin"]);
    expect(safeFolders([...no, ...yes].join(":"))).toEqual(yes);
  });

  it("does not hold up a command for a PATH that repeats itself", () => {
    const mine = folderIn(realpathSync(tempFolder()), "a/b/c/bin");
    const before = performance.now();
    expect(safeFolders(Array.from({ length: 2000 }, () => mine).join(":"))).toEqual([mine]);
    expect(performance.now() - before).toBeLessThan(50);
  });

  it("looks at a folder again for each command, because somebody can open it", async () => {
    const home = realpathSync(tempFolder());
    const mine = folderIn(home, "tools");
    shellIn(home, `PATH="$PATH:${mine}"\n`);
    const { path } = commandPath(home);
    await path.settled();
    expect(path.env()["PATH"]).toBe(`${SYSTEM}:${mine}`);
    chmodSync(mine, 0o777);
    expect(path.env()["PATH"]).toBe(SYSTEM);
  });

  it("puts a link to its own program first, and follows it to another place", () => {
    const home = realpathSync(tempFolder());
    const programs = ["one", "two"].map((name) => {
      const file = join(folderIn(home, name), "kitshn");
      writeFileSync(file, `#!/bin/sh\necho ${name}\n`, { mode: 0o755 });
      return file;
    });
    const shell = () => "/no/such/shell";
    for (const program of programs) {
      const { path, data } = commandPath(home, { program, shell });
      expect(readlinkSync(join(data, "bin", "kitshn"))).toBe(program);
      const env = path.env();
      expect(env["PATH"]).toBe(`${join(data, "bin")}:${SYSTEM}`);
      expect(Bun.which("kitshn", { PATH: env["PATH"]! })).toBe(join(data, "bin", "kitshn"));
    }
  });

  it("names another kitshn that a terminal finds first, and how to remove it", async () => {
    const home = realpathSync(tempFolder());
    const [own, old] = ["own", "old"].map((name) => {
      const file = join(folderIn(home, name), "kitshn");
      writeFileSync(file, "", { mode: 0o755 });
      return file;
    }) as [string, string];
    const other = async (path: string) => {
      shellIn(home, `PATH="${path}"\n`);
      const made = commandPath(home, { program: own });
      await made.path.settled();
      return made.path.other();
    };
    expect(await other(`${home}/old:${home}/own:${SYSTEM}`)).toBe(old);
    expect(await other(`${home}/own:${home}/old:${SYSTEM}`)).toBeNull();
    expect(await other(SYSTEM)).toBeNull();
    const says = (path: string, uid?: number) => otherKitshnLine(path, uid).split("To use this one: ")[1];
    expect(says(old)).toBe(`rm ${old}`);
    expect(says(old, 12345)).toBe(`sudo rm ${old}`);
    const packaged = join(folderIn(home, "lib/node_modules/kitshn"), "kitshn.mjs");
    writeFileSync(packaged, "");
    symlinkSync(packaged, join(home, "linked"));
    expect(says(join(home, "linked"))).toBe("npm uninstall -g kitshn");
  });
});
