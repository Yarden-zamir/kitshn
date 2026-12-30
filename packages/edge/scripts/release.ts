// Packs a release bundle that the bootstrap script uploads (K-1203): worker.js, assets/, assets.json with the hash,
// size and content type of each asset, the Worker and daemon versions, and the oldest reader of its data (schema.ts).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, relative } from "node:path";

import { DAEMON_STAMP, SUMS_STAMP } from "../src/v3/daemon-version.ts";
import { NEEDS_READER } from "../src/v3/db/schema.ts";

const TYPES: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  // K-625: Windows PowerShell 5.1 `irm` reads text with no charset as ISO-8859-1.
  ".ps1": "text/plain; charset=utf-8",
  "": "text/plain; charset=utf-8",
};

/** Every file under `dir`, as `{ path, name }` with the name relative to `dir`. */
export const filesIn = (dir: string): Array<{ path: string; name: string }> =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => ({ path: join(dir, name), name }))
    .filter(({ path, name }) => statSync(path).isFile() && name !== ".assetsignore");

export interface Release {
  /** The bundled Worker module. */
  readonly worker: string;
  /** Each asset and its served name, without the leading slash. */
  readonly assets: ReadonlyArray<{ readonly path: string; readonly name: string }>;
  /** The folder that holds the unpacked bundle. */
  readonly out: string;
  readonly tarball: string;
}

export function packRelease({ worker, assets, out, tarball }: Release): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "assets"), { recursive: true });
  cpSync(worker, join(out, "worker.js"));
  const manifest: Record<string, { hash: string; size: number; type: string }> = {};
  for (const { path, name } of [...assets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (`/${name}` in manifest) throw new Error(`Two assets have the name ${name}.`);
    const bytes = readFileSync(path);
    const extension = extname(name);
    const type = TYPES[extension];
    if (type === undefined) throw new Error(`No content type for ${name}. Add its extension to TYPES.`);
    // The Workers API takes any 32 hex characters; this is the hash of its own examples.
    const hash = createHash("sha256")
      .update(bytes.toString("base64") + extension.slice(1))
      .digest("hex")
      .slice(0, 32);
    manifest[`/${name}`] = { hash, size: bytes.length, type };
    mkdirSync(join(out, "assets", hash.slice(0, 2)), { recursive: true });
    cpSync(path, join(out, "assets", hash.slice(0, 2), hash));
  }
  writeFileSync(join(out, "assets.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "local";
  archive(out, tarball, version, version);
}

/** `at`: when somebody made the commit, in seconds. It tells which of two builds is newer. */
export function stampRelease(out: string, tarball: string, version: string, daemon: string, at: number) {
  if (!/^[0-9a-f]{12}$/.test(daemon)) throw new Error("Invalid daemon version");
  stamp(out, DAEMON_STAMP, daemon, "daemon stamp");
  writeFileSync(join(out, "commit-time"), `${at}\n`);
  archive(out, tarball, version, daemon);
}

/** Puts the SHA-256 of `files` into the Worker of a packed release, so what machines and deploys take is known to it. */
export function stampSums(tarball: string, files: readonly string[]) {
  const out = mkdtempSync(join(tmpdir(), "kitshn-sums-"));
  try {
    execFileSync("tar", ["-xzf", tarball, "-C", out]);
    const sums = files.map(
      (file) => `${createHash("sha256").update(readFileSync(file)).digest("hex")} ${basename(file)}`,
    );
    stamp(out, SUMS_STAMP, sums.join(","), "stamp for checksums");
    execFileSync("tar", ["-czf", tarball, "-C", out, "."]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function stamp(out: string, mark: string, text: string, what: string) {
  const path = join(out, "worker.js");
  const source = readFileSync(path, "utf8");
  if (source.split(mark).length !== 2) throw new Error(`Expected exactly one ${what} in worker.js`);
  writeFileSync(path, source.replace(mark, text));
}

function archive(out: string, tarball: string, version: string, daemon: string) {
  writeFileSync(join(out, "version"), `${version}\n`);
  writeFileSync(join(out, "daemon-version"), `${daemon}\n`);
  writeFileSync(join(out, "needs-reader"), `${NEEDS_READER}\n`);
  execFileSync("tar", ["-czf", tarball, "-C", out, "."]);
  const size = (statSync(tarball).size / 1024).toFixed(0);
  console.log(`${relative(process.cwd(), tarball)}: ${size} KiB, version ${version}`);
}
