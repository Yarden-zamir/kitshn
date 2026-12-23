// K-618: install only the entry guide, from the joined installation.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  SKILL_UPDATE,
  type SkillScope,
  GuidesUnavailable,
  fetchSkill,
  isRepoSkill,
  repoSkill,
  skillVersion,
  versionedSkill,
} from "kitshn/skill";

const globalDir = join(".local", "share", "kitshn", "skills", "kitshn");
const claude = join(".claude", "skills", "kitshn");
const agents = join(".agents", "skills", "kitshn");
const repoTarget = join("..", "..", claude);

export const globalSkillPaths = (home: string) => ({
  dir: join(home, globalDir),
  links: [join(home, claude), join(home, agents)],
});

function pointsTo(link: string, dir: string) {
  return existsSync(dir) && existsSync(link) && realpathSync(link) === realpathSync(dir);
}

/** Accept a managed link even if its old target no longer resolves on this machine. */
function linkRefusal(link: string, dir: string, scope: SkillScope): string | null {
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (!stat) return null;
  const fix = `Move it away, then run ${SKILL_UPDATE[scope]}.`;
  if (!stat.isSymbolicLink()) return `kitshn: ${link} is a file or folder that kitshn did not write. ${fix}`;
  const text = readlinkSync(link);
  if (scope === "repo" && text === repoTarget) return null;
  if (scope === "global") {
    // A Windows junction can name its target with a trailing separator.
    const target = text.endsWith(sep) ? text.slice(0, -1) : text;
    if (target.endsWith(sep + globalDir) || pointsTo(link, dir)) return null;
  }
  return `kitshn: ${link} links to ${text}, which is not kitshn's skill, so kitshn leaves it. ${fix}`;
}

function copyRefusal(file: string): string | null {
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) return null;
  const text = existing.isFile() ? readFileSync(file, "utf8") : "";
  if (skillVersion(text) || isRepoSkill(text)) return null;
  return `${file} is not a kitshn copy. Move it away before installing.`;
}

function globalLinkRefusal(home: string): string | null {
  const { dir, links } = globalSkillPaths(home);
  for (const link of links) {
    const refusal = linkRefusal(link, dir, "global");
    if (refusal) return refusal;
  }
  return null;
}

/** Writes `text` to `path` through a temporary file, so a reader never sees half a file. */
function writeAtomic(path: string, text: string) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { flag: "wx", mode: 0o644 });
  replaceTemporary(temporary, path);
}

function replaceTemporary(temporary: string, path: string, removeExisting = false) {
  try {
    // Windows cannot rename over an existing junction.
    if (removeExisting) unlinkSync(path);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function installLink(link: string, target: string, junction: boolean) {
  const current = lstatSync(link, { throwIfNoEntry: false }) ? readlinkSync(link) : null;
  if (junction ? current !== null && pointsTo(link, target) : current === target) return;
  const temporary = `${link}.tmp-${process.pid}`;
  symlinkSync(target, temporary, junction ? "junction" : "dir");
  replaceTemporary(temporary, link, junction && current !== null);
}

/** Check both paths before writing. Resolve each stowed skills folder separately for dotfiles.
 * Global Windows junctions need neither Administrator nor Developer Mode. */
export function installGlobalSkill(
  home: string,
  version: string,
  text: string,
  os: NodeJS.Platform = process.platform,
): string {
  const { dir, links } = globalSkillPaths(home);
  const refusal = copyRefusal(join(dir, "SKILL.md")) ?? globalLinkRefusal(home);
  if (refusal) throw new Error(refusal);
  const copy = versionedSkill(text, version);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  writeAtomic(join(dir, "SKILL.md"), copy);
  const windows = os === "win32";
  const target = realpathSync(dir);
  for (const link of links) {
    const skills = dirname(link);
    mkdirSync(skills, { recursive: true, mode: 0o755 });
    installLink(link, windows ? target : relative(realpathSync(skills), target), windows);
  }
  return `kitshn: the skill of edge-${version} is in ${dir}. ${links.join(" and ")} link to it.`;
}

/** The root of the git repo around `cwd`, or null outside one. */
function repoRoot(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  } catch {
    return null;
  }
}

/** Keep the repo link relative so Git can carry it to another checkout. */
export function installRepoSkill(cwd: string, text: string): string {
  const root = repoRoot(cwd);
  if (root === null) throw new Error(`${cwd} is in no git repo, so kitshn has no place for the skill.`);
  const dir = join(root, claude);
  const link = join(root, agents);
  const file = join(dir, "SKILL.md");
  // Never follow a repo link out of the checkout or overwrite kitshn's own source skill.
  for (const path of [".claude", ".agents", dirname(claude), dirname(agents), claude]) {
    if (lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`${join(root, path)} is a link, so kitshn writes no copy there.`);
  }
  const refusal = copyRefusal(file) ?? linkRefusal(link, dir, "repo");
  if (refusal) throw new Error(refusal);
  const pointer = repoSkill(text);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  mkdirSync(dirname(link), { recursive: true, mode: 0o755 });
  writeAtomic(file, pointer);
  installLink(link, repoTarget, false);
  return `kitshn: ${file} points to the guide and never gets old. Commit it and ${link} with the repo.`;
}

export function checkSkill(
  home: string,
  cwd: string,
  version: string,
  text: string,
): { ok: boolean; lines: Array<string> } {
  const lines: Array<string> = [];
  let ok = true;
  function checkCopy(dir: string, links: string[], scope: SkillScope) {
    for (const link of links) {
      const refusal = linkRefusal(link, dir, scope);
      if (refusal || !pointsTo(link, dir)) {
        ok = false;
        lines.push(
          refusal ??
            `kitshn: ${link} does not link to the ${scope} copy. Fix it with: ${SKILL_UPDATE[scope]}`,
        );
      }
    }
    const path = join(dir, "SKILL.md");
    if (!existsSync(path)) {
      ok = false;
      lines.push(`kitshn: no ${scope} copy of the skill. Install it with: ${SKILL_UPDATE[scope]}`);
      return;
    }
    const copy = readFileSync(path, "utf8");
    const named = `(${path}) names edge-${skillVersion(copy) ?? "unknown"}`;
    if (scope === "repo") {
      if (isRepoSkill(copy)) return lines.push("kitshn: the repo points to the guide.");
      ok = false;
      return lines.push(
        `kitshn: the repo holds a whole copy of the guide ${named}, which gets old. Let it point to the guide with: ${SKILL_UPDATE.repo}`,
      );
    }
    if (copy === versionedSkill(text, version)) lines.push(`kitshn: the global copy is edge-${version}.`);
    else {
      ok = false;
      lines.push(
        `kitshn: the global copy ${named} and differs from the installation (edge-${version}). Update it with: ${SKILL_UPDATE.global}`,
      );
    }
  }
  const { dir, links } = globalSkillPaths(home);
  checkCopy(dir, links, "global");
  const root = repoRoot(cwd);
  if (root) {
    const repo = join(root, claude);
    const link = join(root, agents);
    const mirror = lstatSync(link, { throwIfNoEntry: false });
    if (
      !lstatSync(repo, { throwIfNoEntry: false })?.isSymbolicLink() &&
      (existsSync(join(repo, "SKILL.md")) || (mirror?.isSymbolicLink() && readlinkSync(link) === repoTarget))
    )
      checkCopy(repo, [link], "repo");
  }
  return { ok, lines };
}

/** Refresh an installed copy and repair missing links. Log a refusal only once per release. */
export function refreshGlobalSkill(home: string, version: string, text: string): string | null {
  const { dir, links } = globalSkillPaths(home);
  const file = join(dir, "SKILL.md");
  if (!existsSync(file)) return null;
  const blocked = copyRefusal(file);
  if (blocked) return blocked;
  if (
    readFileSync(file, "utf8") === versionedSkill(text, version) &&
    links.every((link) => pointsTo(link, dir))
  )
    return null;
  const refusal = globalLinkRefusal(home);
  if (!refusal) return installGlobalSkill(home, version, text);
  const said = join(dir, "refused");
  if (existsSync(said) && readFileSync(said, "utf8") === version) return null;
  writeAtomic(said, version);
  return refusal;
}

/** K-618: a Worker deployment normally reconnects the daemon. Recheck long-lived links too,
 * and retry a failed public read without waiting for another daemon start. */
export function skillUpdates(
  home: string,
  server: string,
  log: (message: string) => void,
  load = fetchSkill,
) {
  const file = join(globalSkillPaths(home).dir, "SKILL.md");
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function dropped() {
    generation++;
    clearTimeout(timer);
  }
  let warned = false;
  const hour = 60 * 60_000;
  async function refresh(current: number, retry = 5 * 60_000) {
    // The join script can install the skill after the daemon has already connected.
    let delay = hour;
    let nextRetry: number | undefined;
    if (existsSync(file))
      try {
        const { version, text } = await load(server);
        if (current !== generation) return;
        warned = false;
        const result = refreshGlobalSkill(home, version, text);
        if (result) log(result);
      } catch (error) {
        if (current !== generation) return;
        if (error instanceof GuidesUnavailable) {
          if (!warned) log(error.message);
          warned = true;
          return;
        }
        log("Could not refresh the global kitshn skill: " + String(error));
        delay = retry;
        nextRetry = Math.min(retry * 2, hour);
      }
    timer = setTimeout(() => void refresh(current, nextRetry), delay);
    timer.unref();
  }
  function accepted() {
    dropped();
    return refresh(generation);
  }
  return { accepted, dropped };
}
