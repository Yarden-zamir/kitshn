// Run from the workspace root. Only version files and archive metadata vary with the checkout or clock.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseAsset } from "../packages/daemon/src/service.ts";
import { compileDaemon, releaseDefines } from "../packages/daemon/scripts/compile.ts";
import { filesIn, stampRelease } from "../packages/edge/scripts/release.ts";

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
  daemonRevision: string;
}

export function select(inputs: Inputs, revision: string, previous?: Release) {
  const reuse = previous?.daemon === inputs.daemon;
  const release = !reuse || previous.worker !== inputs.worker || previous.cli !== inputs.cli;
  return {
    release,
    rebuild: !reuse,
    manifest: { ...inputs, revision, daemonRevision: reuse ? previous.daemonRevision : revision },
  };
}

export const daemons = [
  ...(["linux", "darwin"] as const).flatMap((os) => ["x64", "arm64"].map((cpu) => releaseAsset(os, cpu))),
  releaseAsset("win32", "x64"),
].map((name) => name + ".gz");
const releaseFiles = [
  ...daemons,
  "kitshn-edge.tar.gz",
  "kitshn-install.sh",
  "kitshn-install.ps1",
  "kitshn.mjs",
  "kitshn.tgz",
  "release.json",
];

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

function previous() {
  try {
    const download = (name: string, tag = "edge") => gh("release", "download", tag, "-p", name, "-O", "-");
    const sums = download("SHA256SUMS");
    const prior = verifiedRelease(download("release.json"), sums, tagRevision("edge"));
    // A rolling upload can stop after moving the tag or replacing just some files.
    const assets = (tag: string) =>
      JSON.parse(
        gh(
          "api",
          "repos/{owner}/{repo}/releases/tags/" + tag,
          "--jq",
          ".assets | map({key:.name,value:.digest}) | from_entries",
        ),
      ) as Record<string, string>;
    const rolling = assets("edge");
    const daemonTag = "edge-" + prior.daemonRevision.slice(0, 12);
    if (tagRevision(daemonTag) !== prior.daemonRevision) throw new Error("Daemon tag moved");
    const original = assets(daemonTag);
    const originalSums = download("SHA256SUMS", daemonTag);
    const native = verifiedRelease(download("release.json", daemonTag), originalSums, prior.daemonRevision);
    if (native.daemonRevision !== prior.daemonRevision || native.daemon !== prior.daemon)
      throw new Error("Daemon release disagrees with edge");
    for (const name of releaseFiles) {
      const hash = rolling[name];
      if (
        !hash?.startsWith("sha256:") ||
        !sums.split("\n").includes(hash.slice(7) + "  " + name) ||
        (daemons.includes(name) &&
          (original[name] !== hash || !originalSums.split("\n").includes(hash.slice(7) + "  " + name)))
      )
        throw new Error("Incomplete release: " + name);
    }
    return prior;
  } catch {
    console.warn("No complete, verified edge release. Building all components.");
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
    output("fingerprints", json);
  } else if (process.argv[2] === "plan") {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (revision !== process.env.KITSHN_SHA) throw new Error("Checkout differs from tested revision");
    const inputs = JSON.parse(readFileSync(inputsFile, "utf8")) as Inputs;
    const { manifest, release, rebuild } = select(
      inputs,
      revision,
      process.env.COMPARE === "true" ? previous() : undefined,
    );
    const daemon = manifest.daemonRevision.slice(0, 12);
    stampRelease(worker, dist + "/kitshn-v3-edge.tar.gz", revision.slice(0, 12), daemon);
    writeFileSync(dist + "/release.json", JSON.stringify(manifest, null, 2) + "\n");
    output("release", release);
    output("rebuild", rebuild);
    const summary = !release
      ? "All shipped inputs match edge. No release or deployment."
      : rebuild
        ? "Build all components."
        : "Reuse the five verified daemons from edge-" + daemon + ".";
    appendFileSync(process.env.GITHUB_STEP_SUMMARY!, summary + "\n");
  } else throw new Error("Expected fingerprint or plan");
}
