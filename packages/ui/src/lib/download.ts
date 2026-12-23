// How a file that the page holds leaves the browser.

/** Long enough for a phone that asks where to save a large file. */
const KEPT_MS = 60_000;

export function downloadFile(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), KEPT_MS);
}

/**
 * Whether this page is an app on the home screen of an iPhone or iPad. It has no list of downloads, so a file leaves
 * through the share sheet, which offers "Save to Files".
 */
export const savesByShare = (file: File): boolean =>
  (navigator as { readonly standalone?: boolean }).standalone === true &&
  typeof navigator.canShare === "function" &&
  navigator.canShare({ files: [file] });

/** false: the person closed the sheet, or the browser wants a new tap first. */
export const shareFile = (file: File): Promise<boolean> =>
  navigator.share({ files: [file] }).then(
    () => true,
    () => false,
  );
