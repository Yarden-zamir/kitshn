// Run from the workspace root. Only version files and archive metadata vary with the checkout or clock.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseAsset } from "../packages/daemon/src/service.ts";
import { compileDaemon, releaseDefines } from "../packages/daemon/scripts/compile.ts";
import { filesIn, stampRelease, stampSums } from "../packages/edge/scripts/release.ts";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export function fingerprint(root: string, settings: string[] = []) {
  const files = filesIn(root).map(({ name, path }) => [name, digest(readFileSync(path))]);
  for (const path of settings) files.push([path, digest(readFileSync(path))]);
  return digest(JSON.stringify(files.sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0))));
}

const worker = "packages/edge/dist/release-v3";
const fixed = "000000000000";
function build() {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-inputs-"));
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("pnpm", args, { cwd, stdio: "inherit", env: { ...process.env, KITSHN_SHA: fixed } });
  try {
    run("packages/edge", "run", "build");
    run("packages/kitshn", "run", "build");
    run("packages/kitshn", "pack", "--out", "dist/kitshn.tgz");
    execFileSync("tar", ["-xzf", "packages/kitshn/dist/kitshn.tgz", "-C", dir]);
    const cli = fingerprint(join(dir, "package"));
    rmSync(join(dir, "package"), { recursive: true });
    // Bundle with the native entry and defines, before AOT adds platform-specific bytes.
    compileDaemon(null, join(dir, "daemon.js"), releaseDefines(fixed), { bundleOnly: true });
    return {
      worker: fingerprint(worker, ["packages/edge/wrangler.v3.jsonc", "packages/edge/public/install.ps1"]),
      cli,
      daemon: fingerprint(dir, [
        ".bun-version",
        ...["build-release.sh", "build.ts", "compile.ts", "compile.bun.ts"].map(
          (name) => "packages/daemon/scripts/" + name,
        ),
      ]),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Inputs = ReturnType<typeof build>;
interface Release extends Inputs {
  revision: string;
  /** When somebody made the commit, in seconds. A release from before this has none. */
  at?: number;
  daemonRevision: string;
}

function liveVersion(server = process.env.KITSHN_SERVER) {
  if (!server || !/^https:\/\/[a-z0-9.-]+$/.test(server)) return;
  try {
    const version = execFileSync("curl", ["-fsS", "--max-time", "5", server + "/deploy/version"], {
      encoding: "utf8",
      maxBuffer: 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{12}$/.test(version)) return version;
  } catch {
    // The public version probe is optional. Only a confirmed mismatch overrides equal inputs.
  }
}

export function select(inputs: Inputs, revision: string, previous?: Release, live?: string) {
  const changes = {
    worker: previous?.worker !== inputs.worker,
    cli: previous?.cli !== inputs.cli,
    daemon: previous?.daemon !== inputs.daemon,
  };
  const retry = previous !== undefined && live !== undefined && previous.revision.slice(0, 12) !== live;
  const daemonRevision = previous && !changes.daemon ? previous.daemonRevision : revision;
  return {
    changes,
    retry,
    release: retry || Object.values(changes).some(Boolean),
    rebuild: changes.daemon,
    manifest: { ...inputs, revision, daemonRevision },
  };
}

export const daemons = [
  ...(["linux", "darwin"] as const).flatMap((os) => ["x64", "arm64"].map((cpu) => releaseAsset(os, cpu))),
  releaseAsset("win32", "x64"),
].map((name) => name + ".gz");

const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8" });
const tagRevision = (tag: string) =>
  gh("api", "repos/{owner}/{repo}/git/ref/tags/" + tag, "--jq", ".object.sha").trim();

export function verifiedRelease(json: string, sums: string, revision: string): Release {
  const prior = JSON.parse(json) as Release;
  if (
    !/^[0-9a-f]{40}$/.test(revision) ||
    prior.revision !== revision ||
    typeof prior.daemonRevision !== "string" ||
    !/^[0-9a-f]{40}$/.test(prior.daemonRevision) ||
    ![prior.worker, prior.cli, prior.daemon].every(
      (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
    ) ||
    !sums.split("\n").includes(digest(json) + "  release.json")
  )
    throw new Error("Unverified release record");
  return prior;
}

/** Whether this workflow made the release on this branch from `revision`, as `FROM_MAIN` of edge.yml asks it. */
function fromMain(tag: string, revision: string, sums: string) {
  const makers = gh(
    "api",
    "repos/{owner}/{repo}/releases/tags/" + tag,
    "--jq",
    '[.author.login, .assets[].uploader.login] | unique | join(" ")',
  );
  if (makers.trim() !== "github-actions[bot]") throw new Error("Somebody else made " + tag);
  const dir = mkdtempSync(join(tmpdir(), "kitshn-sums-"));
  try {
    const file = join(dir, "SHA256SUMS");
    writeFileSync(file, sums);
    gh(
      ...["attestation", "verify", file, "-R", process.env.GITHUB_REPOSITORY!, "--deny-self-hosted-runners"],
      ...["--cert-identity", "https://github.com/" + process.env.GITHUB_WORKFLOW_REF],
      ...["--source-digest", revision],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The newest build that works in our own kitshn: GitHub keeps a deployment of each one, and the job `deploy` ends well
 * only after the check of the new version. The latest release is a supported version, which can be days older.
 */
function deployed() {
  const list = (path: string, jq: string) =>
    gh("api", "repos/{owner}/{repo}/deployments" + path, "--jq", jq).trim();
  for (const line of list("?environment=kitshn-edge&per_page=30", '.[] | "\\(.id) \\(.sha)"').split("\n")) {
    const [id, revision] = line.split(" ");
    // A later deployment makes it inactive, so any success counts.
    if (revision && list(`/${id}/statuses`, 'any(.[]; .state == "success")') === "true")
      return "edge-" + revision.slice(0, 12);
  }
  throw new Error("No build was deployed yet");
}

/** The files of a release are complete, because `gh` publishes it only after the last upload. */
function previous() {
  try {
    const read = (tag: string) => {
      const file = (name: string) => gh("release", "download", tag, "-p", name, "-O", "-");
      const revision = tagRevision(tag);
      const sums = file("SHA256SUMS");
      const release = verifiedRelease(file("release.json"), sums, revision);
      fromMain(tag, revision, sums);
      return release;
    };
    const prior = read(deployed());
    const native = read("edge-" + prior.daemonRevision.slice(0, 12));
    if (
      native.revision !== prior.daemonRevision ||
      native.daemonRevision !== prior.daemonRevision ||
      native.daemon !== prior.daemon
    )
      throw new Error("The release of the daemons disagrees with the deployed one");
    return prior;
  } catch {
    console.warn("The deployed release is not complete and verified. Building all components.");
    return undefined;
  }
}

const dist = "packages/edge/dist";
const output = (key: string, value: string | boolean) =>
  appendFileSync(process.env.GITHUB_OUTPUT!, key + "=" + value + "\n");
if (import.meta.main) {
  const inputsFile = dist + "/inputs.json";
  if (process.argv[2] === "fingerprint") {
    const json = JSON.stringify(build());
    console.log(json);
    writeFileSync(inputsFile, json);
  } else if (process.argv[2] === "plan") {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (revision !== process.env.KITSHN_SHA) throw new Error("Checkout differs from tested revision");
    const inputs = JSON.parse(readFileSync(inputsFile, "utf8")) as Inputs;
    const compare = process.env.COMPARE === "true";
    const prior = compare ? previous() : undefined;
    const live = prior && liveVersion();
    const { release, rebuild, changes, retry, ...selected } = select(inputs, revision, prior, live);
    const at = Number(execFileSync("git", ["show", "-s", "--format=%ct", "HEAD"], { encoding: "utf8" }));
    const manifest = { ...selected.manifest, at };
    const daemon = manifest.daemonRevision.slice(0, 12);
    stampRelease(worker, dist + "/kitshn-v3-edge.tar.gz", revision.slice(0, 12), daemon, at);
    writeFileSync(dist + "/release.json", JSON.stringify(manifest, null, 2) + "\n");
    output("release", release);
    output("rebuild", rebuild);
    const status = (changed: boolean) => (prior ? (changed ? "changed" : "unchanged") : "no comparison");
    const summary = [
      "### Release plan",
      "- Worker and assets — " + status(changes.worker),
      "- CLI package — " + status(changes.cli),
      "- Daemon — " + status(changes.daemon) + (rebuild ? "" : ", keep edge-" + daemon),
    ];
    if (retry && prior)
      summary.push(
        `The live Worker (${live}) differs from the last deployed release (${prior.revision.slice(0, 12)}). Deploy again.`,
      );
    else if (prior && !live)
      summary.push("Live Worker version unavailable. Compared with the published release only.");
    if (!release) summary.push("No release or deployment.");
    else if (compare && !prior) summary.push("No verified release available. Build all components.");
    else if (process.env.FORCE === "true") summary.push("Full rebuild requested.");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY!, summary.join("\n") + "\n");
  } else if (process.argv[2] === "sums") {
    const dir = process.argv[3]!;
    stampSums(
      join(dir, "kitshn-edge.tar.gz"),
      [...daemons, "kitshn.mjs"].map((name) => join(dir, name)),
    );
  } else throw new Error("Expected fingerprint, plan or sums");
}
