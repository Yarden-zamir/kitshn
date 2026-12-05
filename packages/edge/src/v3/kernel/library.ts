/** A page or a file in R2 (sections 10 and 11). The card on the map is the resource with the same id. */
export interface LibraryItem {
  readonly id: string;
  readonly kind: "page" | "file";
  readonly title: string;
  /** The file name in the address of a file; null for a page. */
  readonly fileName: string | null;
  readonly thread: string | null;
  readonly machine: string | null;
  readonly size: number;
  readonly contentType: string;
  readonly createdAt: number;
  /** K-1117: the slot in R2 whose bytes serve now. */
  readonly slot: 0 | 1;
}

export const isLibraryId = (id: string) => /^[23456789abcdefghjkmnpqrstuvwxyz]{20}$/.test(id);

/**
 * The R2 key of the current bytes of an item. K-1117: an item has two slots; an update writes the slot that is not
 * current, and a restore only switches `slot`, so a failed upload never touches the bytes that serve.
 */
export const objectKey = (item: Pick<LibraryItem, "id" | "kind" | "fileName" | "slot">) =>
  slotKey(item, item.slot);

export const slotKey = (item: Pick<LibraryItem, "id" | "kind" | "fileName">, slot: 0 | 1) => {
  const base = item.kind === "page" ? `pages/${item.id}.html` : `files/${item.id}/${item.fileName ?? ""}`;
  return slot === 0 ? base : `${base}.1`;
};
/** The HTML page header of the T3 render route: an opaque origin with scripts, so a page reads no cookie. */
export const contentSecurityPolicy = (adminHosts: ReadonlyArray<string>) =>
  // Only the map may frame a page or a file (its live previews), so no other site can overlay one.
  `sandbox allow-scripts allow-forms allow-popups allow-downloads; frame-ancestors 'self' ${adminHosts.map((host) => `https://${host}`).join(" ")}`;
