import { bundleFiles, readTarGz, type BundleFiles } from "@kitshn/core/bundle";
import { MAX_BUNDLE_BYTES, storageText } from "@kitshn/core/client";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorText, fail } from "../cli-error.ts";

interface Pack {
  readonly command: string;
  readonly args: readonly string[];
  readonly input?: string;
}
/** How each deploy packs its files. A service takes only what is committed. */
const PACK = {
  // `.git` differs between two checkouts of one commit, and in a workflow it can hold the token of the run. A named
  // file can be a link, and the machine gets nothing that it could point to.
  compose: (folder: string, paths?: readonly string[]) => ({
    command: "tar",
    args: [
      "-czf",
      "-",
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=.env.local",
      ...(paths ? ["-h"] : []),
      "-C",
      folder,
      ...(paths ?? ["."]),
    ],
  }),
  // Exactly the approved files. An `--exclude` for hidden ones leaves out every `./file` with GNU tar. The names go in on
  // stdin, because a site can have more of them than fit on a command line, and `./` keeps one from being an option.
  site: (folder: string, paths: readonly string[] = []) => ({
    command: "tar",
    args: ["-czf", "-", "-C", folder, "--null", "-T", "-"],
    input: paths.map((path) => "./" + path + "\0").join(""),
  }),
  service: (folder: string) => ({
    command: "git",
    args: [
      "-C",
      folder,
      "archive",
      "--format=tar.gz",
      "HEAD",
      "--",
      ".",
      ":(exclude,glob)**/.env",
      ":(exclude,glob)**/.env.*",
    ],
  }),
};
export interface Bundle {
  readonly archive: string;
  /** What a request for this deploy names, so an approval covers exactly what the machine gets. */
  readonly files: BundleFiles;
}

/** Packs the files of a deploy before anything asks for it. The archive is gone once `deploy` ends. */
export async function withBundle<T>(
  kind: keyof typeof PACK,
  folder: string,
  paths: readonly string[] | undefined,
  deploy: (bundle: Bundle) => Promise<T>,
): Promise<T> {
  const work = mkdtempSync(join(tmpdir(), "kitshn-bundle-"));
  try {
    const archive = join(work, "bundle.tar.gz");
    const out = openSync(archive, "wx", 0o600);
    const { command, args, input }: Pack = PACK[kind](folder, paths);
    try {
      execFileSync(command, args, {
        stdio: ["pipe", out, "inherit"],
        input: input ?? "",
        // Else the tar of a Mac packs a second file for each one with extended attributes.
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
    } catch (error) {
      fail(`${command} could not pack the bundle (${errorText(error)}).`);
    } finally {
      closeSync(out);
    }
    if (statSync(archive).size > MAX_BUNDLE_BYTES)
      fail(
        `The files of this deploy are larger than ${storageText(MAX_BUNDLE_BYTES)}, packed. Leave out what the build does not need.`,
      );
    const files = bundleFiles(readTarGz(readFileSync(archive), { symlinks: kind === "compose" }));
    return await deploy({ archive, files });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
