// The source bundle of a deploy, and which files a request for it names. The client reads the archive that it is about to
// send, and the machine reads its own disk after it unpacked that archive: only what lies there gets built.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";
import { gunzipSync } from "node:zlib";

/** The files of a bundle, as the request for the deploy names them. */
export interface BundleFiles {
  /** Files and links, without the folders. */
  readonly count: number;
  /** Of every path with its content. Times, owners and other mode bits differ between two checkouts of one commit. */
  readonly digest: string;
  /** Of the paths that are executable. The disk of a Windows machine does not keep that. */
  readonly executable: string;
}

/** A folder has only its path. */
export interface BundleEntry {
  readonly path: string;
  readonly sha256?: string;
  readonly executable?: boolean;
  readonly link?: string;
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** Throws for two entries with one path, because a disk holds only one of them. */
export function bundleFiles(read: readonly BundleEntry[]): BundleFiles {
  // The tar of a Mac writes the letters of a name in another Unicode form than it read.
  const entries = read.map((entry) => ({ ...entry, path: entry.path.normalize("NFC") }));
  const named = new Set<string>();
  for (const { path } of entries) {
    if (named.has(path)) throw new Error(`source bundle contains '${path}' twice.`);
    named.add(path);
  }
  // Not every archive names the folders that its files are in, and a disk always has them.
  const folders = new Set(
    entries.flatMap(({ path }) => path.split("/").map((_, at, parts) => parts.slice(0, at).join("/"))),
  );
  const all = [
    ...entries,
    ...[...folders].filter((path) => path !== "" && !named.has(path)).map((path): BundleEntry => ({ path })),
  ];
  const lines = (of: readonly BundleEntry[], show: (entry: BundleEntry) => unknown) =>
    sha256(JSON.stringify(of.map((entry) => JSON.stringify(show(entry))).sort()));
  return {
    count: entries.filter((entry) => entry.sha256 !== undefined || entry.link !== undefined).length,
    digest: lines(all, (entry) => [
      entry.path,
      entry.sha256 !== undefined ? "file" : entry.link !== undefined ? "link" : "folder",
      entry.sha256 ?? entry.link ?? null,
    ]),
    executable: lines(
      entries.filter((entry) => entry.executable === true),
      ({ path }) => path,
    ),
  };
}

/** Everything below `root`, as it lies on the disk. */
export function readBundleFolder(root: string, folder = ""): BundleEntry[] {
  return readdirSync(join(root, folder)).flatMap((name): BundleEntry[] => {
    const path = folder === "" ? name : `${folder}/${name}`;
    const at = join(root, path);
    const stat = lstatSync(at);
    if (stat.isDirectory()) return [{ path }, ...readBundleFolder(root, path)];
    if (stat.isSymbolicLink()) return [{ path, link: readlinkSync(at) }];
    if (!stat.isFile())
      throw new Error(`source bundle contains '${path}', which is no file, folder or link.`);
    return [{ path, sha256: sha256(readFileSync(at)), executable: (stat.mode & 0o100) !== 0 }];
  });
}

export const OTHER_FILES =
  "The files that arrived are not the files that the request names. Nothing was started.";

/** Throws unless `root` holds exactly the files of `named`. A client from before this names none. */
export function checkBundle(
  root: string,
  named: BundleFiles | undefined,
  windows = process.platform === "win32",
) {
  if (named === undefined) return;
  const arrived = bundleFiles(readBundleFolder(root));
  if (arrived.digest !== named.digest || (!windows && arrived.executable !== named.executable))
    throw new Error(OTHER_FILES);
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
        if (linkTarget === "" || linkTarget.includes("\0") || linkTarget.startsWith("/")) {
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
          sha256: sha256(tar.subarray(dataStart, dataEnd)),
          executable: (Number.parseInt(readStr(offset + 100, 8).trim() || "0", 8) & 0o100) !== 0,
        });
    }
    offset = nextOffset;
  }
  return entries;
}
