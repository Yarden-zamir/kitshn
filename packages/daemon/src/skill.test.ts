import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fetchSkill, skillVersion, versionedSkill } from "kitshn/skill";
import {
  checkSkill,
  globalSkillPaths,
  installGlobalSkill,
  installRepoSkill,
  refreshGlobalSkill,
  skillUpdates,
} from "./skill.ts";

const SKILL = "---\nname: kitshn\ndescription: Deploy with kitshn.\n---\n\n# kitshn\n";
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";

/** A home whose `~/.claude` is stowed from a dotfiles checkout, as on the owner's machines. */
function stowedHome() {
  const home = mkdtempSync(join(tmpdir(), "kitshn-skill-"));
  mkdirSync(join(home, "Github", "dotfiles", "main", ".claude", "skills"), { recursive: true });
  symlinkSync("Github/dotfiles/main/.claude", join(home, ".claude"));
  return home;
}

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-skill-repo-"));
  execFileSync("git", ["init", "-q"], {
    cwd: dir,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  return dir;
}

describe("kitshn skill (K-618)", () => {
  it("installs the global copy behind the same link that the dotfiles track", () => {
    const home = stowedHome();
    installGlobalSkill(home, A, SKILL);
    // The tracked dotfiles link: ~/Github/dotfiles/main/.claude/skills/kitshn -> ../../../../../.local/share/...
    expect(readlinkSync(join(home, "Github", "dotfiles", "main", ".claude", "skills", "kitshn"))).toBe(
      "../../../../../.local/share/kitshn/skills/kitshn",
    );
    expect(readlinkSync(join(home, ".agents", "skills", "kitshn"))).toBe(
      "../../.local/share/kitshn/skills/kitshn",
    );
    const copy = readFileSync(join(home, ".claude", "skills", "kitshn", "SKILL.md"), "utf8");
    // The front matter stays first, and the next line names the release and the update.
    expect(copy.startsWith("---\nname: kitshn\n")).toBe(true);
    expect(copy).toContain(`---\n<!-- kitshn edge-${A}. Update it with: kitshn skill install -->\n`);
    expect(skillVersion(copy)).toBe(A);
    // A second run keeps the link, and a folder that kitshn did not write stops it.
    installGlobalSkill(home, B, SKILL);
    expect(lstatSync(join(home, ".claude", "skills", "kitshn")).isSymbolicLink()).toBe(true);
    // kitshn's own link stays kitshn's, also when it does not resolve on this machine.
    const moved = stowedHome();
    symlinkSync("/elsewhere/.local/share/kitshn/skills/kitshn", join(moved, ".claude", "skills", "kitshn"));
    installGlobalSkill(moved, A, SKILL);
    expect(readlinkSync(join(moved, ".claude", "skills", "kitshn"))).toBe(
      "../../../../../.local/share/kitshn/skills/kitshn",
    );
  });

  it("links with a junction to the real folder on Windows, which needs no Administrator", () => {
    const home = stowedHome();
    const link = join(home, ".claude", "skills", "kitshn");
    installGlobalSkill(home, A, SKILL, "win32");
    const target = realpathSync(join(home, ".local", "share", "kitshn", "skills", "kitshn"));
    expect(readlinkSync(link)).toBe(target);
    expect(readlinkSync(join(home, ".agents", "skills", "kitshn"))).toBe(target);
    // A second run keeps the junction, and the check and the refusal know it.
    const before = lstatSync(link).ino;
    installGlobalSkill(home, B, SKILL, "win32");
    expect(lstatSync(link).ino).toBe(before);
    expect(readlinkSync(link)).toBe(target);
    expect(checkSkill(home, tmpdir(), B, SKILL).ok).toBe(true);
    // kitshn's own junction that does not resolve, with a trailing separator, becomes a junction that resolves.
    unlinkSync(link);
    symlinkSync(`/elsewhere/.local/share/kitshn/skills/kitshn${sep}`, link);
    installGlobalSkill(home, A, SKILL, "win32");
    expect(readlinkSync(link)).toBe(target);
  });

  it("leaves a folder or a link of the user alone and writes nothing, also at the daemon start", () => {
    const mine = (setup: (link: string, home: string) => void) => {
      const home = stowedHome();
      setup(join(home, ".claude", "skills", "kitshn"), home);
      return home;
    };
    const homes = {
      folder: mine((link) => mkdirSync(link)),
      link: mine((link, home) => {
        mkdirSync(join(home, "mine"));
        symlinkSync(join(home, "mine"), link);
      }),
      broken: mine((link) => symlinkSync("../../mine-gone", link)),
    };
    for (const [name, home] of Object.entries(homes)) {
      expect(() => installGlobalSkill(home, A, SKILL), name).toThrow(
        name === "folder" ? "folder" : "links to",
      );
      expect(existsSync(join(home, ".local", "share", "kitshn")), name).toBe(false);
      expect(checkSkill(home, tmpdir(), A, SKILL).ok, name).toBe(false);
    }
    expect(readlinkSync(join(homes.broken, ".claude", "skills", "kitshn"))).toBe("../../mine-gone");

    // An old copy behind a link that the user changed later: the daemon says so once per release, and changes nothing.
    const home = stowedHome();
    installGlobalSkill(home, A, SKILL);
    const link = join(home, ".claude", "skills", "kitshn");
    unlinkSync(link);
    symlinkSync("../../mine-gone", link);
    expect(refreshGlobalSkill(home, B, SKILL)).toContain("links to ../../mine-gone");
    expect(refreshGlobalSkill(home, B, SKILL)).toBeNull();
    expect(readlinkSync(link)).toBe("../../mine-gone");
  });

  it("repairs a missing second link on reconnect, but never creates an unrequested global install", () => {
    const home = stowedHome();
    const link = join(home, ".agents", "skills", "kitshn");
    expect(refreshGlobalSkill(home, A, SKILL)).toBeNull();
    expect(existsSync(link)).toBe(false);
    installGlobalSkill(home, A, SKILL);
    unlinkSync(link);
    const missing = checkSkill(home, tmpdir(), A, SKILL);
    expect(missing.ok).toBe(false);
    expect(missing.lines.join("\n")).toContain(link);
    expect(refreshGlobalSkill(home, A, SKILL)).toContain("edge-" + A);
    expect(refreshGlobalSkill(home, A, SKILL)).toBeNull();
    expect(checkSkill(home, tmpdir(), A, SKILL).ok).toBe(true);
    unlinkSync(link);
    symlinkSync("../../mine", link);
    expect(refreshGlobalSkill(home, B, SKILL)).toContain("links to ../../mine");
    expect(refreshGlobalSkill(home, B, SKILL)).toBeNull();
    expect(readlinkSync(link)).toBe("../../mine");
    expect(skillVersion(readFileSync(join(home, ".claude/skills/kitshn/SKILL.md"), "utf8"))).toBe(A);
  });

  it("refuses user-owned .agents paths before writing either copy", () => {
    const installs = [
      { home: stowedHome, install: (root: string) => installGlobalSkill(root, A, SKILL) },
      { home: repo, install: (root: string) => installRepoSkill(root, SKILL) },
    ];
    for (const { home, install } of installs) {
      for (const folder of [false, true]) {
        const root = home();
        const link = join(root, ".agents", "skills", "kitshn");
        mkdirSync(join(root, ".agents", "skills"), { recursive: true });
        if (folder) mkdirSync(link);
        else symlinkSync("../../mine", link);
        expect(() => install(root)).toThrow(".agents");
        expect(existsSync(join(root, ".local/share/kitshn"))).toBe(false);
        expect(existsSync(join(root, ".claude/skills/kitshn"))).toBe(false);
        if (folder) expect(lstatSync(link).isDirectory()).toBe(true);
        else expect(readlinkSync(link)).toBe("../../mine");
      }
    }
  });

  it("leaves a hand-written repo skill and linked repo parents untouched", () => {
    const root = repo();
    const dir = join(root, ".claude/skills/kitshn");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, SKILL);
    expect(() => installRepoSkill(root, SKILL)).toThrow("not a kitshn copy");
    expect(readFileSync(file, "utf8")).toBe(SKILL);
    unlinkSync(file);
    symlinkSync(".claude", join(root, ".agents"));
    expect(() => installRepoSkill(root, SKILL)).toThrow("is a link");
    expect(existsSync(file)).toBe(false);
  });

  it("points from a repo to the guide, refuses a linked skill folder, and checks the global copy", () => {
    const home = stowedHome();
    const dir = repo();
    expect(() => installRepoSkill(tmpdir(), SKILL)).toThrow("no git repo");
    installRepoSkill(dir, SKILL);
    const mirror = join(dir, ".agents/skills/kitshn");
    expect(readlinkSync(mirror)).toBe("../../.claude/skills/kitshn");
    const file = join(dir, ".claude", "skills", "kitshn", "SKILL.md");
    const pointer = readFileSync(file, "utf8");
    expect(readFileSync(join(mirror, "SKILL.md"), "utf8")).toBe(pointer);
    expect(pointer).toContain("Run `kitshn skill show` and follow that guide.");

    expect(checkSkill(home, dir, A, SKILL)).toMatchObject({ ok: false });
    installGlobalSkill(home, A, SKILL);
    expect(checkSkill(home, dir, A, SKILL).ok).toBe(true);
    unlinkSync(mirror);
    expect(checkSkill(home, dir, A, SKILL).ok).toBe(false);
    installRepoSkill(dir, SKILL);
    expect(checkSkill(home, dir, A, SKILL).ok).toBe(true);

    // The daemon start writes an old global copy again, and leaves a current one alone. The repo never gets old.
    expect(checkSkill(home, dir, B, SKILL).lines.join("\n")).toContain(
      "Update it with: kitshn skill install",
    );
    expect(refreshGlobalSkill(home, A, SKILL)).toBeNull();
    expect(refreshGlobalSkill(home, B, SKILL)).not.toBeNull();
    expect(checkSkill(home, dir, B, SKILL).ok).toBe(true);

    // A whole copy that an earlier kitshn committed.
    writeFileSync(file, versionedSkill(SKILL, A));
    const old = checkSkill(home, dir, B, SKILL);
    expect(old.ok).toBe(false);
    expect(old.lines.join("\n")).toContain("Let it point to the guide with: kitshn skill install --repo");
    installRepoSkill(dir, SKILL);
    expect(readFileSync(file, "utf8")).toBe(pointer);

    const linked = repo();
    mkdirSync(join(linked, "skill"));
    mkdirSync(join(linked, ".claude", "skills"), { recursive: true });
    symlinkSync("../../skill", join(linked, ".claude", "skills", "kitshn"));
    writeFileSync(join(linked, "skill", "SKILL.md"), SKILL);
    expect(() => installRepoSkill(linked, SKILL)).toThrow("is a link");
  });
});

it("refreshes on accepted links, ignores stale replies and leaves an offline copy intact", async () => {
  const home = stowedHome();
  const file = join(home, ".agents/skills/kitshn/SKILL.md");
  const logs: string[] = [];
  let loads = 0;
  const stale = Promise.withResolvers<{ version: string; text: string }>();
  const updates = skillUpdates(
    home,
    "https://kit.example",
    (line) => logs.push(line),
    async () => {
      loads++;
      if (loads === 1) throw new Error("offline");
      if (loads === 2) return stale.promise;
      return { version: B, text: SKILL + "new\n" };
    },
  );
  await updates.accepted();
  expect(loads).toBe(0);
  installGlobalSkill(home, A, SKILL);
  await updates.accepted();
  expect(logs[0]).toContain("offline");
  expect(skillVersion(readFileSync(file, "utf8"))).toBe(A);
  const old = updates.accepted();
  updates.dropped();
  await updates.accepted();
  stale.resolve({ version: A, text: SKILL });
  await old;
  expect(readFileSync(file, "utf8")).toContain("new\n");
  expect(checkSkill(home, tmpdir(), B, SKILL).ok).toBe(false);
  const inode = lstatSync(file).ino;
  await updates.accepted();
  expect(lstatSync(file).ino).toBe(inode);
  updates.dropped();
});

it("picks up a later installation on a surviving connection and retries a missed update", async () => {
  const home = stowedHome();
  const file = join(home, ".agents/skills/kitshn/SKILL.md");
  let attempts = 0;
  const updates = skillUpdates(
    home,
    "https://kit.example",
    () => {},
    async () => {
      if (++attempts === 1) throw new Error("offline");
      return { version: B, text: SKILL };
    },
  );
  vi.useFakeTimers();
  try {
    await updates.accepted();
    expect(attempts).toBe(0);
    installGlobalSkill(home, A, SKILL);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(attempts).toBe(1);
    expect(skillVersion(readFileSync(file, "utf8"))).toBe(A);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(skillVersion(readFileSync(file, "utf8"))).toBe(B);
    updates.dropped();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(attempts).toBe(2);
  } finally {
    updates.dropped();
    vi.useRealTimers();
  }
});

it("protects hand-written global files while allowing a linked folder with a managed copy", () => {
  const home = stowedHome();
  const { dir, links } = globalSkillPaths(home);
  mkdirSync(join(dir, ".."), { recursive: true });
  const folder = mkdtempSync(join(tmpdir(), "kitshn-folder-"));
  symlinkSync(folder, dir);
  const file = join(dir, "SKILL.md");
  writeFileSync(file, SKILL);
  expect(() => installGlobalSkill(home, A, SKILL)).toThrow(file);
  expect(refreshGlobalSkill(home, A, SKILL)).toContain(file);
  expect(readFileSync(file, "utf8")).toBe(SKILL);
  expect(links.some((link) => existsSync(link))).toBe(false);
  unlinkSync(file);
  installGlobalSkill(home, A, SKILL);
  expect(refreshGlobalSkill(home, B, SKILL)).toContain("edge-" + B);
  expect(skillVersion(readFileSync(file, "utf8"))).toBe(B);
});

it("keeps a group-writable umask out of new skills", () => {
  const home = stowedHome();
  const mask = process.umask(0o002);
  try {
    installGlobalSkill(home, A, SKILL);
  } finally {
    process.umask(mask);
  }
  const { dir } = globalSkillPaths(home);
  expect(lstatSync(dir).mode & 0o777).toBe(0o755);
  expect(lstatSync(join(dir, "SKILL.md")).mode & 0o777).toBe(0o644);
});

it("retries a failed atomic rename in the same process", () => {
  const home = stowedHome();
  installGlobalSkill(home, A, SKILL);
  const { dir, links } = globalSkillPaths(home);
  const log = join(dir, "refused");
  const link = links[0]!;
  unlinkSync(link);
  symlinkSync("../../mine", link);
  mkdirSync(log);
  expect(() => refreshGlobalSkill(home, B, SKILL)).toThrow();
  expect(existsSync(log + ".tmp-" + process.pid)).toBe(false);
  rmdirSync(log);
  expect(refreshGlobalSkill(home, B, SKILL)).toContain("links to ../../mine");
  unlinkSync(link);
  expect(refreshGlobalSkill(home, B, SKILL)).toContain("edge-" + B);
});

it("waits for reconnect after an unsupported response and logs once until recovery", async () => {
  const home = stowedHome();
  installGlobalSkill(home, A, SKILL);
  const logs: string[] = [];
  let attempts = 0;
  const updates = skillUpdates(
    home,
    "https://kit.example",
    (line) => logs.push(line),
    (server) =>
      fetchSkill(server, undefined, async () => {
        attempts++;
        if (attempts === 1) return new Response(null, { status: 404 });
        if (attempts === 2)
          return new Response("<html>", { headers: { "content-type": "text/html", "x-kitshn-version": A } });
        if (attempts === 3) return new Response(SKILL, { headers: { "content-type": "text/markdown" } });
        return new Response(SKILL, { headers: { "content-type": "text/markdown", "x-kitshn-version": B } });
      }),
  );
  vi.useFakeTimers();
  try {
    for (let n = 1; n <= 3; n++) {
      await updates.accepted();
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(attempts).toBe(n);
      expect(logs).toHaveLength(1);
    }
    await updates.accepted();
    expect(logs[1]).toContain("edge-" + B);
  } finally {
    updates.dropped();
    vi.useRealTimers();
  }
});

it("backs off network failures to an hour and resets after recovery", async () => {
  const home = stowedHome();
  installGlobalSkill(home, A, SKILL);
  let attempts = 0;
  const updates = skillUpdates(
    home,
    "https://kit.example",
    () => {},
    async () => {
      if (++attempts !== 7) throw new Error("offline");
      return { version: B, text: SKILL };
    },
  );
  vi.useFakeTimers();
  try {
    await updates.accepted();
    let expected = 1;
    for (const minutes of [5, 10, 20, 40, 60, 60, 60, 5]) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(attempts).toBe(expected);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(++expected);
    }
  } finally {
    updates.dropped();
    vi.useRealTimers();
  }
});
