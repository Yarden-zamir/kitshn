// The icon of a page: which ones it names, and which bytes count. The Worker reads websites by these rules, and a machine
// reads its own apps by them, for a website that asks a stranger for a login.
import { CARD_ICON_MAX_BYTES } from "@kitshn/core";
import { iconType, type IconType } from "kitshn/icon";

/** The `blobs` table holds a favicon like a card icon, so it has the same limit. */
export const FAVICON_MAX_BYTES = CARD_ICON_MAX_BYTES;
/** kitshn tries at most this many favicon addresses of one page, so a page cannot make it fetch without end. */
export const MAX_ICON_CANDIDATES = 5;
/** kitshn reads the head of a page only; the rest of a larger page is cut off. */
export const HTML_MAX_BYTES = 256 * 1024;
/** For the page, and then again for its icons, so a slow page leaves them their time. */
export const FETCH_TIMEOUT_MS = 4000;

/** The first `max` bytes of a body; `reject` gives null for a larger body, `truncate` cuts it. */
export async function readCapped(
  response: Response,
  max: number,
  overflow: "truncate" | "reject",
): Promise<Uint8Array | null> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      if (overflow === "reject") return null;
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(size, max));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
    if (offset >= bytes.length) break;
  }
  return bytes;
}

const ICON_RELS = ["icon", "shortcut icon", "apple-touch-icon"] as const;

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
/** The text of an attribute: HTMLRewriter leaves `&quot;` and `&#39;` as the page wrote them. */
const attributeText = (raw: string) =>
  raw.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|(amp|quot|apos|lt|gt));/gi, (all, hex, decimal, name) => {
    if (name !== undefined) return ENTITIES[name.toLowerCase()]!;
    const code = hex === undefined ? Number(decimal) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/**
 * The bytes of a `data:` address, or null when it is broken or larger than an icon may be. A `#` stays, as in a color of an
 * SVG that the page did not encode. The type that it names counts as little as the one of a server.
 */
export function dataBytes(href: string): Uint8Array | null {
  const comma = href.indexOf(",");
  // Percent-encoding makes three letters of a byte, so a longer text holds more than the limit for certain.
  if (!/^data:/i.test(href) || comma < 0 || href.length - comma > 3 * FAVICON_MAX_BYTES + 1) return null;
  const text = new TextEncoder().encode(href.slice(comma + 1));
  const bytes = new Uint8Array(text.length);
  let size = 0;
  for (let at = 0; at < text.length; at++) {
    const pair = text[at] === 0x25 ? String.fromCharCode(text[at + 1] ?? 0, text[at + 2] ?? 0) : "";
    const encoded = /^[0-9a-f]{2}$/i.test(pair);
    bytes[size++] = encoded ? parseInt(pair, 16) : text[at]!;
    if (encoded) at += 2;
  }
  let result = bytes.subarray(0, size);
  if (/;\s*base64\s*$/i.test(href.slice(0, comma)))
    try {
      result = Uint8Array.from(atob(new TextDecoder().decode(result)), (letter) => letter.charCodeAt(0));
    } catch {
      return null;
    }
  return result.length <= FAVICON_MAX_BYTES ? result : null;
}

/** Collects the favicon addresses that a page names while `rewriter` reads it, best first. */
export function iconLinks(rewriter: HTMLRewriter): () => readonly string[] {
  const icons: { readonly rank: number; readonly href: string }[] = [];
  rewriter.on("link", {
    element(element) {
      const rel = element.getAttribute("rel")?.toLowerCase().trim();
      const href = element.getAttribute("href");
      const rank = ICON_RELS.findIndex((each) => each === rel);
      if (rank >= 0 && href && href.trim() !== "") icons.push({ rank, href: attributeText(href.trim()) });
    },
  });
  return () => icons.sort((a, b) => a.rank - b.rank).map((icon) => icon.href);
}

export interface FoundIcon {
  readonly contentType: IconType;
  readonly bytes: ArrayBuffer;
}
/** The bytes name their type: neither a server's content type nor the one of a `data:` address is trusted. */
export function asIcon(bytes: Uint8Array | null): FoundIcon | null {
  const contentType = bytes === null || bytes.length > FAVICON_MAX_BYTES ? null : iconType(bytes);
  return bytes && contentType && { contentType, bytes: bytes.slice().buffer };
}

/** What an address of an icon answered. `none`: nothing there. `failed`: no answer, or an error of its server. */
export type IconAnswer = Uint8Array | "none" | "failed";

/** The bytes of an answer to a request for an icon. */
export async function iconAnswer(response: Response): Promise<IconAnswer> {
  if (!response.ok) {
    await response.body?.cancel();
    return response.status >= 500 || response.status === 429 ? "failed" : "none";
  }
  return readCapped(response, FAVICON_MAX_BYTES, "reject").then(
    (bytes) => bytes ?? "none",
    () => "failed",
  );
}

/**
 * The first of these addresses that is an icon. `settled`: every address answered, so without an icon the site has none.
 */
export async function findIcon(
  hrefs: readonly string[],
  page: URL,
  read: (url: URL) => Promise<IconAnswer>,
): Promise<{ readonly icon: FoundIcon | null; readonly settled: boolean }> {
  let settled = true;
  for (const href of hrefs.slice(0, MAX_ICON_CANDIDATES)) {
    let answer: IconAnswer = "none";
    if (/^data:/i.test(href)) answer = dataBytes(href) ?? "none";
    else if (URL.canParse(href, page.href)) answer = await read(new URL(href, page));
    if (answer === "failed") settled = false;
    const icon = typeof answer === "string" ? null : asIcon(answer);
    if (icon) return { icon, settled: true };
  }
  return { icon: null, settled };
}
