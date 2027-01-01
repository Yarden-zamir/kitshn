// The files of the copies of kitshn on this machine: `<root>/<installation>/<time>-<reason>.json`. This part knows only
// a folder and bytes. A copy is whole or not there, and an older one goes only after a newer one is complete.
import { copiesToKeep, COPY_NAME, INSTALLATION_ID } from "@kitshn/core/client";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { BEAM_CLOSE_WAIT_MS, BEAM_IDLE_TIMEOUT_MS, receive } from "./plugins/beam.ts";

const PART = /^\.[0-9a-f-]{36}\.part$/;
const WINDOWS = process.platform === "win32";

export interface OfferedCopy {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** The folder is not one that only the user of the daemon can read, so nothing goes into it. */
export class CopyFolderError extends Error {}

async function ownFolder(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700, recursive: true });
  const found = await lstat(path);
  // A link leads to a place that somebody else chose.
  if (!found.isDirectory()) throw new CopyFolderError(`${path} is no folder`);
  if (WINDOWS) return;
  if (found.uid !== process.getuid?.()) throw new CopyFolderError(`${path} belongs to another user`);
  await chmod(path, 0o700);
}

/**
 * The folder of one installation, made when it is missing. `protect` limits the root on Windows, where a mode means
 * nothing. Leftovers of a stop in the middle go here, so no download may run.
 */
export async function copyFolder(
  root: string,
  installation: string,
  protect: (folder: string) => Promise<void> = async () => {},
): Promise<string> {
  if (!INSTALLATION_ID.test(installation)) throw new CopyFolderError("kitshn named no valid installation");
  const folder = join(root, installation);
  await ownFolder(root);
  if (WINDOWS) await protect(root);
  await ownFolder(folder);
  for (const name of await readdir(folder))
    if (PART.test(name)) await rm(join(folder, name), { force: true });
  return folder;
}

/** The complete copies in the folder, the newest first. Any other file is not ours. */
export async function copiesIn(folder: string): Promise<{ readonly name: string; readonly bytes: number }[]> {
  const found: { name: string; bytes: number }[] = [];
  for (const name of await readdir(folder)) {
    if (!COPY_NAME.test(name)) continue;
    const file = await lstat(join(folder, name));
    if (file.isFile()) found.push({ name, bytes: file.size });
  }
  return found.sort((a, b) => (a.name < b.name ? 1 : -1));
}

async function isWhole(path: string, sha256: string): Promise<boolean> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } catch {
    return false;
  }
  return hash.digest("hex") === sha256;
}

/**
 * Which copies to load, the newest first: only those that stay, also beside newer ones that are here already. A file that
 * somebody damaged comes again.
 */
export async function missingCopies(folder: string, offered: readonly OfferedCopy[]): Promise<OfferedCopy[]> {
  const here = new Map((await copiesIn(folder)).map(({ name, bytes }) => [name, bytes]));
  const all = new Set([...here.keys(), ...offered.map(({ name }) => name)]);
  const stay = new Set(copiesToKeep([...all].map((name) => ({ name }))).map(({ name }) => name));
  const missing: OfferedCopy[] = [];
  for (const copy of offered)
    if (
      COPY_NAME.test(copy.name) &&
      stay.has(copy.name) &&
      (here.get(copy.name) !== copy.bytes || !(await isWhole(join(folder, copy.name), copy.sha256)))
    )
      missing.push(copy);
  return missing.sort((a, b) => (a.name < b.name ? 1 : -1));
}

/**
 * Writes one copy under another name, checks its size and SHA-256, brings it to the disk and gives it its name. Only then
 * the older ones go (`copiesToKeep`). When anything fails before, the folder is as it was.
 */
export async function keepCopy(
  folder: string,
  { name, bytes, sha256 }: OfferedCopy,
  body: AsyncIterable<Uint8Array>,
  idleTimeoutMs = BEAM_IDLE_TIMEOUT_MS,
): Promise<void> {
  if (!COPY_NAME.test(name)) throw new CopyFolderError("kitshn named no valid copy");
  const part = join(folder, `.${randomUUID()}.part`);
  try {
    await receive(part, body, bytes, idleTimeoutMs, BEAM_CLOSE_WAIT_MS, sha256);
    await rename(part, join(folder, name));
  } finally {
    await rm(part, { force: true });
  }
  if (!WINDOWS) {
    const entry = await open(folder, "r");
    await entry.sync().finally(() => entry.close());
  }
  const here = await copiesIn(folder);
  const stay = new Set(copiesToKeep(here));
  for (const old of here) if (!stay.has(old)) await rm(join(folder, old.name), { force: true });
}
