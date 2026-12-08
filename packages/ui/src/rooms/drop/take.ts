// The part of a drop that must run inside the `drop` event: a `DataTransfer` is empty once the handler returns, so the
// map takes its entries, files and text here, synchronously, and `normalizeTaken` (normalize.ts) reads them later,
// after the drop code has loaded. Tiny on purpose: the map loads it up front, the rest of `drop/` loads on a drop.

/** What a drop carried, taken out of its `DataTransfer` before the first `await`. */
export interface TakenDrop {
  /** The dropped files and folders, to walk. */
  readonly entries: readonly FileSystemEntry[];
  /** Files with no entry: a browser without `webkitGetAsEntry`. */
  readonly looseFiles: readonly File[];
  readonly uriList: string;
  readonly plain: string;
}

/** The `DataTransfer` types of a drag from outside the page that the map takes. */
const EXTERNAL_TYPES = ["Files", "text/uri-list", "text/plain"];

/** Whether a drag carries something that a drop on the map can take. */
export const carriesDrop = (types: readonly string[]) => types.some((type) => EXTERNAL_TYPES.includes(type));

export function takeDataTransfer(dt: DataTransfer): TakenDrop {
  const entries: FileSystemEntry[] = [];
  const looseFiles: File[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry !== null) entries.push(entry);
    else {
      const file = item.getAsFile();
      if (file !== null) looseFiles.push(file);
    }
  }
  // A browser without entries still lists the files.
  if (entries.length === 0 && looseFiles.length === 0) looseFiles.push(...Array.from(dt.files));
  return { entries, looseFiles, uriList: dt.getData("text/uri-list"), plain: dt.getData("text/plain") };
}
