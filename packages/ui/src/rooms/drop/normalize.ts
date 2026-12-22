// Turns a browser `DataTransfer` into a `DroppedPayload`: the files of a dropped folder (walked through
// `webkitGetAsEntry`), loose files, a URL list, or plain text such as an `.env` snippet.

import { SKIPPED_NAMES } from "@kitshn/core/publish";
import { takeDataTransfer, type TakenDrop } from "./take.ts";
import type { DroppedFile, DroppedPayload } from "./types.ts";

const DEFAULT_HEAD = 8192;

/**
 * A drop reads at most this many files of a folder, so a huge folder (a home folder, a photo library) cannot hang the
 * tab. The matchers say so on every choice; such a folder needs `kitshn deploy` or a smaller drop.
 */
export const MAX_DROP_FILES = 2000;

/** A `DroppedFile` whose text head is read lazily, once per size. */
export function droppedFile(path: string, file: File): DroppedFile {
  const heads = new Map<number, Promise<string>>();
  return {
    path,
    file,
    readTextHead(maxBytes = DEFAULT_HEAD) {
      let head = heads.get(maxBytes);
      if (head === undefined) {
        head = file.slice(0, maxBytes).text();
        heads.set(maxBytes, head);
      }
      return head;
    },
  };
}

const skipped = (path: string) => path.split("/").some((part) => SKIPPED_NAMES.has(part));

/** A payload from files that are already in hand, such as the files of a picker or a test. */
export function payloadOf(parts: {
  readonly files?: readonly { readonly path: string; readonly file: File }[];
  readonly folderName?: string | null;
  readonly urls?: readonly string[];
  readonly text?: string | null;
}): DroppedPayload {
  const folderName = parts.folderName ?? null;
  const files = (parts.files ?? []).filter(({ path }) => !skipped(path));
  return {
    files: files.slice(0, MAX_DROP_FILES).map(({ path, file }) => droppedFile(path, file)),
    truncated: files.length > MAX_DROP_FILES,
    isFolder: folderName !== null,
    folderName,
    urls: parts.urls ?? [],
    text: parts.text ?? null,
  };
}

/** A `localhost:<port>` or `127.0.0.1:<port>` with no scheme, as a terminal prints it. */
const BARE_LOCAL = /^(localhost|127\.0\.0\.1):(\d{1,5})(\/\S*)?$/;
const SCHEMES = ["http://", "https://", "tcp://", "udp://"];

/** The URL of one token, or null. A bare local address becomes `http://`. */
function urlOf(token: string): string | null {
  const lower = token.toLowerCase();
  if (SCHEMES.some((scheme) => lower.startsWith(scheme))) return URL.canParse(token) ? token : null;
  return BARE_LOCAL.test(lower) ? `http://${token}` : null;
}

/**
 * The URLs of dragged text, when the text is nothing but URLs (one per line). Text with anything else in it, such as
 * `API=http://localhost:3000` in an `.env` snippet, stays text, so a value never turns into a share.
 */
export function splitText(text: string): { readonly urls: readonly string[]; readonly text: string | null } {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) return { urls: [], text: null };
  const urls = lines.map(urlOf);
  if (urls.every((url) => url !== null)) return { urls: urls as string[], text: null };
  return { urls: [], text };
}

/** The URLs of `text/uri-list`: one per line, `#` lines are comments. */
export function uriList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .flatMap((line) => urlOf(line) ?? []);
}

const fileOf = (entry: FileSystemFileEntry) =>
  new Promise<File>((resolve, reject) => entry.file(resolve, reject));

/** Every entry of a folder: `readEntries` answers in batches until an empty one. */
async function entriesOf(folder: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = folder.createReader();
  const all: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (batch.length === 0) return all;
    all.push(...batch);
  }
}

const isFolderEntry = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry => entry.isDirectory;
const isFileEntry = (entry: FileSystemEntry): entry is FileSystemFileEntry => entry.isFile;

/** Walks a folder into `out`, and stops once it holds one file more than `MAX_DROP_FILES` (the sign of too many). */
async function walk(entry: FileSystemEntry, prefix: string, out: { path: string; file: File }[]) {
  if (SKIPPED_NAMES.has(entry.name) || out.length > MAX_DROP_FILES) return;
  const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
  if (isFileEntry(entry)) out.push({ path, file: await fileOf(entry) });
  else if (isFolderEntry(entry)) for (const child of await entriesOf(entry)) await walk(child, path, out);
}

/**
 * Reads a drop. The entries and the text are taken before the first `await`: a `DataTransfer` is empty once the
 * event handler returns.
 */
export const normalizeDataTransfer = (dt: DataTransfer): Promise<DroppedPayload> =>
  normalizeTaken(takeDataTransfer(dt));

/** The folder that a picker chose: its files carry their path below it, with its own name first. */
function pickedFolder(files: readonly File[]) {
  const folderName = files[0]?.webkitRelativePath?.split("/")[0];
  if (!folderName) return null;
  return {
    folderName,
    files: files.map((file) => ({ path: file.webkitRelativePath.slice(folderName.length + 1), file })),
  };
}

/** Reads what `takeDataTransfer` took during the `drop` event: walks the folders, then the URL list, then the text. */
export async function normalizeTaken(taken: TakenDrop): Promise<DroppedPayload> {
  const { entries, looseFiles } = taken;
  const picked = pickedFolder(looseFiles);
  if (picked !== null) return payloadOf(picked);
  const files: { path: string; file: File }[] = looseFiles.map((file) => ({ path: file.name, file }));
  const single =
    entries.length === 1 && entries[0] !== undefined && isFolderEntry(entries[0]) ? entries[0] : null;
  if (single !== null) for (const child of await entriesOf(single)) await walk(child, "", files);
  else for (const entry of entries) await walk(entry, "", files);

  if (files.length > 0) return payloadOf({ files, folderName: single?.name ?? null });
  const listed = taken.uriList === "" ? [] : uriList(taken.uriList);
  if (listed.length > 0) return payloadOf({ urls: listed });
  return payloadOf(splitText(taken.plain));
}
