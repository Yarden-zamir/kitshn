// Which jobs of the checks a pull request does not need, by the files that it changes (.github/workflows/edge.yml).
//
//   node scripts/needed.ts <changed file…>     prints it for a person
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parts } from "./checks.ts";

const root = join(import.meta.dirname, "..");
interface Job {
  /** Each change below these needs the job. */
  readonly own: readonly string[];
  /** What it runs in other folders: each file that these name needs the job too, and what that one names. */
  readonly runs: readonly string[];
}
const page: Job = {
  own: ["packages/ui"],
  runs: ["packages/ui/scripts/{overflow,site-worker}.ts", "packages/ui/src/{,*/}main.tsx"],
};
const worker: Job = { own: ["packages/edge"], runs: ["packages/edge/test/**/*.ts"] };

/** A part of `checks.ts` or a job of edge.yml. One that is missing here always runs: `static`, and the plan. */
export const JOBS: Readonly<Record<string, Job>> = {
  ...Object.fromEntries(
    Object.keys(parts).flatMap((name) =>
      name.startsWith("browser-") ? [[name, page]] : name.startsWith("workers-") ? [[name, worker]] : [],
    ),
  ),
  edge: { own: ["packages/edge"], runs: ["packages/edge/src/**/*.test.ts"] },
  packages: {
    own: ["packages/core", "packages/kitshn", "packages/ui"],
    runs: ["packages/{core,kitshn,ui}/src/**/*.test.{ts,tsx}"],
  },
  daemon: { own: ["packages/daemon"], runs: ["packages/{daemon,kitshn}/src/**/*.test.ts"] },
  installer: {
    own: ["packages/edge", "site/install"],
    runs: ["packages/edge/src/v3/{install*,update}.test.ts"],
  },
  // These two build everything and start it.
  "whole-way": { own: ["packages"], runs: [] },
  packaging: { own: ["packages", "examples", "docs/user"], runs: [] },
  updates: { own: ["packages/daemon"], runs: ["packages/daemon/src/**/*.test.ts"] },
};

/** Only a change below these can leave a job out. Anything else, such as the lockfile or a workflow, needs all. */
const KNOWN = /^(?:(?:packages\/[^/]+|docs|site|examples|ad)\/|[^/]+\.md$)/;
/** The settings of a package change what each of its files means. */
const SETTINGS = /^packages\/[^/]+\/[^/]+$/;

/** The source behind `@kitshn/edge/reads`, as `exports` of that package says. */
export function given(name: string): string | undefined {
  const [, folder, path] = /^(?:@kitshn\/)?([a-z]+)(?:\/(.+))?$/.exec(name) ?? [];
  const file = join(root, "packages", folder ?? "", "package.json");
  if (folder === undefined || !existsSync(file)) return;
  type Target = string | Readonly<Record<string, string>>;
  const { exports = {} } = JSON.parse(readFileSync(file, "utf8")) as { exports?: Record<string, Target> };
  const target = exports[path === undefined ? "." : `./${path}`] ?? "";
  const source =
    typeof target === "string" ? target : Object.values(target).find((each) => each.includes("/src/"));
  return source && join(dirname(file), source);
}

/** These files and all that they name, by an import or by another path to a file in quotes, such as a guide. */
export function reach(from: readonly string[]): ReadonlySet<string> {
  const seen = new Set(from.map((file) => join(root, file)));
  for (const file of seen) {
    if (!/\.(?:tsx?|mjs)$/.test(file)) continue;
    for (const [, name] of readFileSync(file, "utf8").matchAll(
      /["'`]((?:\.\.?|@kitshn|kitshn)(?:\/[\w./@-]+)?)["'`]/g,
    )) {
      const path = name!.startsWith(".") ? join(dirname(file), name!) : given(name!);
      if (path && /\.\w+$/.test(path) && existsSync(path)) seen.add(path);
    }
  }
  return new Set([...seen].map((file) => relative(root, file)));
}

/** The jobs that a change of these files does not need. */
export function leftOut(changed: readonly string[]): readonly string[] {
  if (changed.length === 0 || changed.some((file) => !KNOWN.test(file) || SETTINGS.test(file))) return [];
  const reached = new Map<Job, ReadonlySet<string>>();
  const needs = (job: Job, file: string) => {
    if (job.own.some((folder) => file.startsWith(folder + "/"))) return true;
    if (!reached.has(job)) reached.set(job, reach(job.runs.flatMap((glob) => globSync(glob, { cwd: root }))));
    return reached.get(job)!.has(file);
  };
  return Object.keys(JOBS).filter((name) => !changed.some((file) => needs(JOBS[name]!, file)));
}

/** The names of the jobs of `linux` in edge.yml. */
export const LINUX = ["daemon", "installer", "whole-way"] as const;

if (import.meta.main) {
  if (process.argv[2] !== "--github") console.log(leftOut(process.argv.slice(2)).join("\n"));
  else {
    // A pull request is the merge with main, and its first parent is main.
    const git = ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"];
    const changed = () => execFileSync("git", git, { encoding: "utf8" }).split("\0").filter(Boolean);
    const left = process.env.COMPARE === "true" ? leftOut(changed()) : [];
    const rest = (names: readonly string[]) => JSON.stringify(names.filter((name) => !left.includes(name)));
    const lines = { parts: rest(Object.keys(parts)), linux: rest(LINUX), left: JSON.stringify(left) };
    for (const [key, value] of Object.entries(lines))
      appendFileSync(process.env.GITHUB_OUTPUT!, `${key}=${value}\n`);
    console.log(lines);
  }
}
