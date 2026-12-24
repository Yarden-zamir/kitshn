// The source bundle of a deploy, and which files a request for it names. One reader serves both sides: the client names
// what it is about to send, and the machine writes exactly what it read. No second program reads the archive in between.
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { gunzipSync } from "node:zlib";

/** The files of a bundle, as the request for the deploy names them. */
export interface BundleFiles {
  /** Files and links, without the folders. */
  readonly count: number;
  /**
   * Of every path with its content or link target, and whether it is executable. Times, owners and other mode bits
   * differ between two checkouts of one commit.
   */
  readonly digest: string;
}

/** A folder has only its path. */
export interface BundleEntry {
  readonly path: string;
  readonly data?: Uint8Array;
  readonly executable?: boolean;
  readonly link?: string;
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** With the folders that the archive only implies, each before what is in it. */
const foldersOf = (entries: readonly BundleEntry[]) =>
  [
    ...new Set(
      entries.flatMap(({ path, data, link }) => {
        const parts = path.split("/");
        const own = data === undefined && link === undefined ? parts.length : parts.length - 1;
        return parts.slice(0, own).map((_, at) => parts.slice(0, at + 1).join("/"));
      }),
    ),
  ].sort();

export function bundleFiles(entries: readonly BundleEntry[]): BundleFiles {
  const files = entries.filter(({ data, link }) => data !== undefined || link !== undefined);
  const lines = [
    ...foldersOf(entries).map((path) => [path]),
    ...files.map(({ path, data, link, executable }) =>
      link === undefined ? [path, sha256(data!), executable === true] : [path, link],
    ),
  ];
  return {
    count: files.length,
    digest: sha256(JSON.stringify(lines.map((line) => JSON.stringify(line)).sort())),
  };
}

export const OTHER_FILES =
  "The files that arrived are not the files that the request names. Nothing was started.";

/**
 * Writes the bundle at `archive` into `folder`, which is new and empty, and removes the archive. It writes nothing
 * unless the bundle holds the files of `named`. A client from before this names none.
 */
export async function unpackBundle(
  archive: string,
  folder: string,
  named: BundleFiles | undefined,
  options?: Parameters<typeof readTarGz>[1],
): Promise<void> {
  const entries = readTarGz(await readFile(archive), options);
  await rm(archive);
  if (named !== undefined) {
    const { count, digest } = bundleFiles(entries);
    if (named.count !== count || named.digest !== digest) throw new Error(OTHER_FILES);
  }
  // Each step refuses a name that is taken, also when only this disk treats two names as one.
  for (const path of foldersOf(entries)) await mkdir(join(folder, path), { mode: 0o755 });
  for (const { path, data, executable } of entries) {
    if (data === undefined) continue;
    const mode = executable === true ? 0o755 : 0o644;
    await writeFile(join(folder, path), data, { flag: "wx", mode });
    await chmod(join(folder, path), mode);
  }
  // Last, so nothing is ever written through a link. Not even another link, in a spelling that this disk accepts.
  const root = await realpath(folder);
  for (const { path, link } of entries) {
    if (link === undefined) continue;
    const parent = dirname(join(root, path));
    if ((await realpath(parent)) !== parent)
      throw new Error(`source bundle link '${path}' leads through another link.`);
    await symlink(link, join(root, path));
  }
}

/** The most bytes of a bundle after gunzip, so a gzip bomb fails before it fills memory or the disk. */
export const MAX_BUNDLE_TAR_BYTES = 1024 * 1024 * 1024;

/**
 * Validates every entry in a gzipped tar archive before extraction so crafted archives cannot escape the staging
 * directory via absolute paths, `..` traversal, unsafe symlinks, symlinked ancestors, hardlinks, or device nodes. A
 * symlink target may climb only before its first name (`../../a`, never `a/../..`) and never through another symlink
 * of the archive, so no chain of links leaves the root. `symlinks: false` refuses every symlink. Answers its entries.
 */
export function readTarGz(
  bytes: Uint8Array,
  { symlinks: allowSymlinks = true, maxTarBytes = MAX_BUNDLE_TAR_BYTES } = {},
): BundleEntry[] {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: maxTarBytes });
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE")
      throw new Error(`source bundle unpacks to more than ${maxTarBytes} bytes.`);
    throw error;
  }
  const decoder = new TextDecoder();
  const readStr = (start: number, len: number): string => {
    let end = start;
    while (end < start + len && tar[end] !== 0) end++;
    return decoder.decode(tar.subarray(start, end));
  };
  const readSize = (start: number): number => {
    const first = tar[start] ?? 0;
    if ((first & 0x80) !== 0) {
      let value = 0;
      for (let i = start + 1; i < start + 12; i++) value = value * 256 + (tar[i] ?? 0);
      return value;
    }
    const raw = readStr(start, 12).trim();
    return raw === "" ? 0 : Number.parseInt(raw, 8);
  };
  const entries: BundleEntry[] = [];
  const symlinks = new Set<string>();
  let nextPath: string | null = null;
  let nextLink: string | null = null;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    let empty = true;
    for (let i = offset; i < offset + 512; i++) {
      if (tar[i] !== 0) {
        empty = false;
        break;
      }
    }
    if (empty) break;
    const size = readSize(offset + 124);
    if (!Number.isFinite(size) || size < 0) throw new Error("source bundle has an invalid tar entry size.");
    const typeByte = tar[offset + 156] ?? 0;
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("source bundle is truncated.");
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === "L") {
      nextPath = decoder.decode(tar.subarray(dataStart, dataEnd)).replace(/\0+$/, "");
      offset = nextOffset;
      continue;
    }
    if (typeFlag === "K") {
      nextLink = decoder.decode(tar.subarray(dataStart, dataEnd)).replace(/\0+$/, "");
      offset = nextOffset;
      continue;
    }
    if (typeFlag === "x" || typeFlag === "g") {
      const pax = tar.subarray(dataStart, dataEnd);
      let pos = 0;
      while (pos < pax.length) {
        const sp = pax.indexOf(32, pos);
        if (sp < 0) break;
        const recLen = Number.parseInt(decoder.decode(pax.subarray(pos, sp)), 10);
        if (!Number.isFinite(recLen) || recLen <= 0) break;
        // The length counts bytes, and a name can hold letters of several bytes.
        const rec = decoder.decode(pax.subarray(sp + 1, pos + recLen)).replace(/\n$/, "");
        const eq = rec.indexOf("=");
        if (eq > 0) {
          const key = rec.slice(0, eq);
          const val = rec.slice(eq + 1);
          if (key === "size") {
            throw new Error("source bundle contains disallowed pax size header.");
          }
          if (typeFlag === "x") {
            if (key === "path") nextPath = val;
            else if (key === "linkpath") nextLink = val;
          }
        }
        pos += recLen;
      }
      offset = nextOffset;
      continue;
    }

    if (typeFlag !== "0" && typeFlag !== "5" && typeFlag !== "2") {
      throw new Error(`source bundle contains disallowed tar entry type '${typeFlag}'.`);
    }

    const magic = readStr(offset + 257, 6);
    const rawName = readStr(offset, 100);
    const prefix = magic.startsWith("ustar") ? readStr(offset + 345, 155) : "";
    const entryPath = nextPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const linkTarget = nextLink ?? readStr(offset + 157, 100);
    nextPath = null;
    nextLink = null;

    // No disk takes a longer one, and each folder in it costs memory before the disk says so.
    if (entryPath.length > 4096) throw new Error("source bundle contains a path that is too long.");
    if (entryPath.includes("\0") || entryPath.includes("\\") || entryPath.startsWith("/")) {
      throw new Error(`source bundle contains unsafe path '${entryPath}'.`);
    }
    const stripped = entryPath.replace(/\/+$/, "");
    if (stripped !== "" && stripped !== ".") {
      const segments = stripped.split("/");
      if (segments.some((seg) => seg === "..")) {
        throw new Error(`source bundle contains path traversal '${entryPath}'.`);
      }
      const normalized = posix.normalize(stripped);
      if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
        throw new Error(`source bundle contains path traversal '${entryPath}'.`);
      }
      const parts = normalized.split("/");
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join("/");
        if (symlinks.has(ancestor)) {
          throw new Error(`source bundle entry '${entryPath}' traverses symlink '${ancestor}'.`);
        }
      }
      if (typeFlag === "2") {
        if (!allowSymlinks) throw new Error(`source bundle contains a symlink '${entryPath}'.`);
        // Windows also takes a backslash between folders, and `C:` starts a path of its own there.
        if (linkTarget === "" || linkTarget.startsWith("/") || /[\0\\]|^[A-Za-z]:/.test(linkTarget)) {
          throw new Error(`source bundle contains unsafe symlink '${entryPath}' -> '${linkTarget}'.`);
        }
        const targetSegments = linkTarget.split("/").filter((seg) => seg !== "" && seg !== ".");
        const firstName = targetSegments.findIndex((seg) => seg !== "..");
        if (firstName >= 0 && targetSegments.slice(firstName).includes("..")) {
          throw new Error(`source bundle symlink '${entryPath}' -> '${linkTarget}' climbs after a name.`);
        }
        const resolved = posix.normalize(posix.join(posix.dirname(normalized), linkTarget));
        if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/")) {
          throw new Error(`source bundle symlink '${entryPath}' escapes archive root.`);
        }
        const through = resolved.split("/");
        for (let i = 1; i <= through.length; i++) {
          const passed = through.slice(0, i).join("/");
          if (symlinks.has(passed))
            throw new Error(`source bundle symlink '${entryPath}' passes through symlink '${passed}'.`);
        }
        symlinks.add(normalized);
        entries.push({ path: normalized, link: linkTarget });
      } else if (typeFlag === "5") entries.push({ path: normalized });
      else
        entries.push({
          path: normalized,
          data: tar.subarray(dataStart, dataEnd),
          executable: (Number.parseInt(readStr(offset + 100, 8).trim() || "0", 8) & 0o100) !== 0,
        });
    }
    offset = nextOffset;
  }
  return entries;
}
