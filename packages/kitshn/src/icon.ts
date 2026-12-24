// The images that kitshn keeps as the icon of a card (K-1112, K-1113).

/** What the icon columns of the database allow since they exist. A new icon has at most `CARD_ICON_MAX_BYTES` (K-1113). */
export const ICON_LIMIT = 100 * 1024;

export const ICON_TYPES = [
  "image/png",
  "image/x-icon",
  "image/gif",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
] as const;
export type IconType = (typeof ICON_TYPES)[number];

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0) =>
  prefix.every((byte, index) => bytes[at + index] === byte);

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** The image type of the bytes from their first bytes, or null when they are no image that kitshn keeps. */
export function iconType(bytes: Uint8Array): IconType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  if (startsWith(bytes, ascii("GIF8"))) return "image/gif";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  // An SVG is text: an optional XML prolog and comments, then the svg element.
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart().toLowerCase();
  if (
    (head.startsWith("<svg") || head.startsWith("<?xml") || head.startsWith("<!--")) &&
    head.includes("<svg")
  )
    return "image/svg+xml";
  return null;
}
