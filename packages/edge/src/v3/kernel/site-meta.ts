// The metadata of a card's own web address (`GET /api/cards/<cardId>/meta`) and its favicon (`.../favicon`): title,
// description, preview image, favicon and whether the admin host may show it in a frame. kitshn fetches only the
// address that the card holds, never a URL of the request, and each hop must pass `urlProblem` (no SSRF).
import {
  CARD_ICON_MAX_BYTES,
  addressConfigs,
  configAddress,
  urlProblem,
  type Card,
  type CardId,
} from "@kitshn/core";
import { iconType } from "kitshn/icon";
import { Option, Schema } from "effect";
import { SiteMeta } from "../shared/reads.ts";
import { VISITOR_PAGE_HEADER } from "../shared/visitor-page.ts";
import * as store from "../db/store.ts";

/** The `plugin_kv` kind of the cached metadata, one row per card. */
export const SITE_META_KIND = "site_meta";
export const META_TTL_MS = 6 * 60 * 60 * 1000;
/** A site that did not answer is asked again sooner than one that did. */
export const META_FAILURE_TTL_MS = 10 * 60 * 1000;
/** For the page, and then again for its icons, so a slow page leaves them their time. */
export const FETCH_TIMEOUT_MS = 4000;
export const MAX_REDIRECTS = 3;
/** kitshn reads the head of a page only; the rest of a larger page is cut off. */
export const HTML_MAX_BYTES = 256 * 1024;
/** The `blobs` table holds a favicon like a card icon, so it has the same limit. */
export const FAVICON_MAX_BYTES = CARD_ICON_MAX_BYTES;

const TEXT_MAX_CHARS = 1000;
/** kitshn tries at most this many favicon addresses of one page, so a page cannot make it fetch without end. */
export const MAX_ICON_CANDIDATES = 5;

/** The web address of a card (`configAddress`). A bare hostname means https. */
export function cardAddress(card: Card): { readonly url: URL; readonly allowHttp: boolean } | string {
  const raw =
    addressConfigs(card)
      .map(configAddress)
      .find((address) => address !== null) ?? null;
  if (raw === null) return `Card ${card.id} has no web address.`;
  const explicit = raw.includes("://");
  const text = explicit ? raw : `https://${raw}`;
  if (!URL.canParse(text)) return `Card ${card.id} has the address ${raw}, which is no URL.`;
  const url = new URL(text);
  url.hash = "";
  const allowHttp = explicit && url.protocol === "http:";
  const problem = urlProblem(url, allowHttp);
  return problem === null ? { url, allowHttp } : `kitshn does not fetch ${url.href}: ${problem}`;
}

const CachedMeta = Schema.Struct({
  iconsChecked: Schema.Literal(true),
  /** Missing in an entry from before kitshn read `data:` icons and its own files: one without an icon is read again once. */
  iconsRead: Schema.optionalKey(Schema.Literal(2)),
  /** The card address that the entry is for: a new address misses the cache. */
  source: Schema.String,
  expiresAt: Schema.Number,
  meta: SiteMeta,
});
const decodeCached = Schema.decodeUnknownOption(Schema.fromJsonString(CachedMeta));

export const faviconBlobId = (cardId: CardId) => `favicon:${cardId}`;
export const faviconPath = (cardId: CardId) => `/api/cards/${encodeURIComponent(cardId)}/favicon`;

/**
 * Deletes the cached metadata and favicon of a card that goes. The cache is not part of an Undo patch: a card that
 * Undo brings back fetches its metadata again.
 */
export function deleteCardSiteMeta(sql: SqlStorage, cardId: string): void {
  store.deletePluginKv(sql, SITE_META_KIND, cardId);
  store.deleteBlob(sql, faviconBlobId(cardId as CardId));
}

/** The cached metadata of a card, or null when it is missing, expired or for another address. */
export function cachedMeta(sql: SqlStorage, cardId: CardId, source: string, now: number): SiteMeta | null {
  const blob = store.getPluginKv(sql, SITE_META_KIND, cardId);
  if (blob === null) return null;
  const cached = decodeCached(new TextDecoder().decode(blob));
  if (Option.isNone(cached) || cached.value.source !== source || cached.value.expiresAt <= now) return null;
  if (cached.value.meta.faviconUrl ? !cached.value.meta.faviconSource : !cached.value.iconsRead) return null;
  return cached.value.meta;
}

/**
 * Warm cached metadata for the given visible cards, skipping missing, expired or address-mismatched rows.
 * Uses primary-key point lookups per visible card so deleted or hidden rows are never scanned.
 */
export function cachedMetas(sql: SqlStorage, cards: readonly Card[], now: number): Record<string, SiteMeta> {
  const entries: [string, SiteMeta][] = [];
  for (const card of cards) {
    const address = cardAddress(card);
    if (typeof address === "string") continue;
    const meta = cachedMeta(sql, card.id, address.url.href, now);
    if (meta !== null) entries.push([card.id, meta]);
  }
  return Object.fromEntries(entries);
}

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

const ACCESS_LOGIN_SUFFIX = ".cloudflareaccess.com";

type Fetched =
  | { readonly kind: "ok"; readonly response: Response; readonly url: URL }
  | { readonly kind: "access" }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * GET `start`, with each redirect target checked again by `urlProblem`. A redirect to an Access login stops: kitshn
 * holds no login for the site.
 */
async function fetchSafe(
  fetcher: Fetcher,
  start: URL,
  allowHttp: boolean,
  signal: AbortSignal,
): Promise<Fetched> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await fetcher(url.href, {
        redirect: "manual",
        signal,
        headers: { "user-agent": "kitshn-site-meta", accept: "text/html,image/*;q=0.9,*/*;q=0.5" },
      });
    } catch (error) {
      return {
        kind: "failed",
        reason: `The site did not answer (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null)
      return { kind: "ok", response, url };
    await response.body?.cancel();
    if (!URL.canParse(location, url.href)) return { kind: "failed", reason: "The site redirects to no URL." };
    const next = new URL(location, url);
    next.hash = "";
    if (next.hostname.endsWith(ACCESS_LOGIN_SUFFIX)) return { kind: "access" };
    // A redirect may not leave https once the start was https.
    const problem = urlProblem(next, allowHttp);
    if (problem !== null) return { kind: "failed", reason: `The site redirects to ${next.href}: ${problem}` };
    url = next;
  }
  return { kind: "failed", reason: `The site redirects more than ${MAX_REDIRECTS} times.` };
}

/** The first `max` bytes of a body; `reject` gives null for a larger body, `truncate` cuts it. */
async function readCapped(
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

/** The words of a text, split at any whitespace. */
const words = (text: string) => text.split(/\s+/).filter((word) => word !== "");

const clean = (text: string | null) => {
  const collapsed = text === null ? "" : words(text).join(" ");
  return collapsed === "" ? null : collapsed.slice(0, TEXT_MAX_CHARS);
};

interface ParsedHtml {
  readonly title: string | null;
  readonly description: string | null;
  readonly image: string | null;
  /** Favicon hrefs, best first. */
  readonly icons: readonly string[];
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

/** The title, description, preview image and favicons of a page head, read with the Workers HTMLRewriter. */
export async function parseHtml(html: Uint8Array): Promise<ParsedHtml> {
  let title: string | null = null;
  let titleText = "";
  let titles = 0;
  const meta = new Map<string, string>();
  const icons: Array<{ rank: number; href: string }> = [];
  await new HTMLRewriter()
    .on("title", {
      element: () => void titles++,
      text(chunk) {
        if (titles !== 1 || title !== null) return;
        titleText += chunk.text;
        if (chunk.lastInTextNode) title = titleText;
      },
    })
    .on("meta", {
      element(element) {
        const key = (element.getAttribute("property") ?? element.getAttribute("name"))?.toLowerCase();
        const content = element.getAttribute("content");
        if (key !== undefined && content !== null && !meta.has(key)) meta.set(key, content);
      },
    })
    .on("link", {
      element(element) {
        const rel = element.getAttribute("rel")?.toLowerCase().trim();
        const href = element.getAttribute("href");
        const rank = ICON_RELS.findIndex((each) => each === rel);
        if (rank >= 0 && href !== null && href.trim() !== "")
          icons.push({ rank, href: attributeText(href.trim()) });
      },
    })
    .transform(new Response(html))
    .arrayBuffer();
  return {
    title: clean(meta.get("og:title") ?? title),
    description: clean(meta.get("og:description") ?? meta.get("description") ?? null),
    image: meta.get("og:image")?.trim() || null,
    icons: icons.sort((a, b) => a.rank - b.rank).map((icon) => icon.href),
  };
}

/** Whether a CSP host source (`*`, `https:`, `https://host`, `*.zone`) lets the admin host frame the site. */
function sourceAllows(source: string, adminHost: string | null): boolean {
  if (source === "*" || source === "https:") return true;
  if (adminHost === null) return false;
  const withoutScheme = source.startsWith("https://") ? source.slice("https://".length) : source;
  if (withoutScheme.includes("://")) return false;
  const host = withoutScheme.split("/")[0]!.split(":")[0]!;
  if (host.startsWith("*.")) return adminHost.endsWith(host.slice(1));
  return host === adminHost;
}

/**
 * Whether the admin host may show the site in a frame. CSP `frame-ancestors` wins over `X-Frame-Options`, as in
 * browsers; every policy of a response must allow the frame.
 */
export function frameCheck(
  headers: Headers,
  adminHost: string | null,
): { frameable: boolean; reason: string | null } {
  const policies = (headers.get("content-security-policy") ?? "").split(",");
  const ancestors = policies.flatMap((policy) =>
    policy
      .split(";")
      .map(words)
      .filter(([name]) => name?.toLowerCase() === "frame-ancestors")
      .map(([, ...sources]) => sources),
  );
  if (ancestors.length > 0) {
    const allowed = ancestors.every((sources) =>
      sources.some((source) => sourceAllows(source.toLowerCase(), adminHost)),
    );
    return allowed
      ? { frameable: true, reason: null }
      : {
          frameable: false,
          reason: `Its Content-Security-Policy frame-ancestors does not allow ${adminHost ?? "kitshn"}.`,
        };
  }
  // A server can send the header twice, which `Headers` joins with a comma; any blocking value blocks.
  const frameOptions = (headers.get("x-frame-options") ?? "")
    .split(",")
    .map((value) => value.trim().toUpperCase());
  const blocking = frameOptions.find((value) => value === "DENY" || value === "SAMEORIGIN");
  if (blocking !== undefined) return { frameable: false, reason: `It sends X-Frame-Options: ${blocking}.` };
  return { frameable: true, reason: null };
}

/** The top-level types that a browser shows in a frame. */
const VIEWABLE_GROUPS = ["text", "image", "audio", "video"];
/** The `application/` types that a browser shows in a frame, with every `+xml` and `+json` type (feeds, manifests). */
const VIEWABLE_TYPES = [
  "application/xhtml+xml",
  "application/pdf",
  "application/json",
  "application/xml",
  "application/javascript",
];

/** Why a browser downloads a response of this `Content-Type` (parameters ignored) and does not show it, or null. */
export function typeDownloadReason(contentType: string): string | null {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  const viewable =
    mime === "" ||
    VIEWABLE_GROUPS.includes(mime.split("/")[0]!) ||
    VIEWABLE_TYPES.includes(mime) ||
    mime.endsWith("+xml") ||
    mime.endsWith("+json");
  return viewable ? null : `It serves ${mime}, which downloads instead of previewing.`;
}

/**
 * Why a frame of the response starts a download and shows nothing, or null. A response with no `Content-Type` passes:
 * the browser then decides from the bytes. The UI reads the words "downloads instead of previewing" (`downloads` in
 * packages/ui/src/rooms/display.ts).
 */
export function downloadReason(headers: Headers): string | null {
  if ((headers.get("content-disposition") ?? "").trim().toLowerCase().startsWith("attachment"))
    return "It sends Content-Disposition: attachment, so it downloads instead of previewing.";
  return typeDownloadReason(headers.get("content-type") ?? "");
}

export interface MetaContext {
  readonly sql: SqlStorage;
  readonly fetcher: Fetcher;
  /** The admin host that frames the site; null when this kitshn does not know it. */
  readonly adminHost: string | null;
  readonly now: number;
  /**
   * The `Content-Type` that this kitshn serves at the address (the R2 object of a `file` card), or null. The probe
   * cannot read the type behind an Access login, so this is the one source of it there.
   */
  readonly servedType?: () => Promise<string | null>;
  readonly icons?: Pick<R2Bucket, "get"> | null;
  /** Where R2 keeps the files of a Site that this kitshn hosts, for one that asks a stranger for a login. */
  readonly own?: () => OwnFiles | null;
}

/** The R2 keys of a card, best first. Only for its icon: no text of a page behind a login leaves here. */
export interface OwnFiles {
  readonly page: readonly string[];
  readonly at: (pathname: string) => readonly string[];
}

/** The first object that is there, or null. A larger one than `max` is cut or skipped. */
async function readObject(
  bucket: Pick<R2Bucket, "get"> | null | undefined,
  keys: readonly string[],
  max: number,
  overflow: "truncate" | "reject",
): Promise<{ readonly bytes: Uint8Array; readonly html: boolean } | null> {
  for (const key of keys) {
    const object = await bucket?.get(key).catch(() => null);
    if (!object) continue;
    const bytes = await readCapped(new Response(object.body), max, overflow).catch(() => null);
    const type = object.httpMetadata?.contentType?.toLowerCase() ?? "";
    return bytes && { bytes, html: type.includes("html") || /\.html?(\.1)?$/i.test(key) };
  }
  return null;
}

type FoundIcon = Pick<store.StoredBlob, "contentType" | "bytes"> & { source: "site" | "fallback" };
/** The bytes name their type: neither a server's content type nor the one of a `data:` address is trusted. */
function asIcon(bytes: Uint8Array | null, source: FoundIcon["source"]): FoundIcon | null {
  const contentType = bytes === null ? null : iconType(bytes);
  return bytes && contentType && { contentType, bytes: bytes.slice().buffer, source };
}

/**
 * The first icon that the page names and that is one. `settled`: every address answered, so without an icon the site has
 * none. An address that did not answer, or that answered an error of its server, leaves that open.
 */
async function findFavicon(
  context: MetaContext,
  hrefs: readonly string[],
  page: URL,
  allowHttp: boolean,
  own: OwnFiles | null,
): Promise<{ readonly icon: FoundIcon | null; readonly settled: boolean }> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let settled = true;
  for (const href of hrefs.slice(0, MAX_ICON_CANDIDATES)) {
    let bytes: Uint8Array | null = null;
    if (/^data:/i.test(href)) bytes = dataBytes(href);
    else {
      if (!URL.canParse(href, page.href)) continue;
      const url = new URL(href, page);
      if (urlProblem(url, allowHttp) !== null) continue;
      if (own && url.host === page.host)
        bytes =
          (await readObject(context.icons, own.at(url.pathname), FAVICON_MAX_BYTES, "reject"))?.bytes ?? null;
      else {
        const fetched = await fetchSafe(context.fetcher, url, allowHttp, signal);
        if (fetched.kind === "failed") settled = false;
        if (fetched.kind !== "ok") continue;
        if (!fetched.response.ok) {
          if (fetched.response.status >= 500 || fetched.response.status === 429) settled = false;
          await fetched.response.body?.cancel();
          continue;
        }
        bytes = await readCapped(fetched.response, FAVICON_MAX_BYTES, "reject").catch(() => {
          settled = false;
          return null;
        });
      }
    }
    const icon = asIcon(bytes, "site");
    if (icon) return { icon, settled: true };
  }
  return { icon: null, settled };
}

const sameBytes = (a: ArrayBuffer, b: ArrayBuffer) => {
  const [left, right] = [new Uint8Array(a), new Uint8Array(b)];
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
};

/**
 * Fetches the metadata of the card's address, stores it with its favicon while the card still exists, and returns it.
 * Never throws for a site that fails: the answer then says why in `frameReason`. Deleting the card removes both rows.
 * The last good icon of the same address stays until the site answers without one.
 */
export async function refreshMeta(
  context: MetaContext,
  cardId: CardId,
  address: { readonly url: URL; readonly allowHttp: boolean },
): Promise<SiteMeta> {
  const { url: start, allowHttp } = address;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const base = {
    cardId,
    url: start.href,
    title: null,
    description: null,
    ogImage: null,
    faviconUrl: null,
    checkedAt: context.now,
  };
  let meta: SiteMeta;
  let icons: readonly string[] = [];
  let page = start;
  /** The Site itself answered, and no login, error or page of kitshn in its place. */
  let answered = false;
  let ttl = META_TTL_MS;
  const fetched = await fetchSafe(context.fetcher, start, allowHttp, signal);
  if (fetched.kind === "access") {
    const servedType = (await context.servedType?.().catch(() => null)) ?? null;
    meta = {
      ...base,
      frameable: false,
      // The UI still tries a frame behind Access, so a download must name itself here.
      frameReason:
        (servedType === null ? null : typeDownloadReason(servedType)) ??
        "It asks for a Cloudflare Access login, so kitshn cannot read it.",
    };
  } else if (fetched.kind === "failed") {
    meta = { ...base, frameable: false, frameReason: fetched.reason };
    ttl = META_FAILURE_TTL_MS;
  } else {
    const { response, url } = fetched;
    const frame = frameCheck(response.headers, context.adminHost);
    const download = downloadReason(response.headers);
    // A page that kitshn wrote has neither the title nor the icon of the Site.
    const written = response.headers.has(VISITOR_PAGE_HEADER);
    const isHtml = !written && (response.headers.get("content-type") ?? "").toLowerCase().includes("html");
    const html = isHtml ? await readCapped(response, HTML_MAX_BYTES, "truncate").catch(() => null) : null;
    if (!isHtml) await response.body?.cancel();
    const parsed = html === null ? null : await parseHtml(html);
    const image = parsed?.image && URL.canParse(parsed.image, url.href) ? new URL(parsed.image, url) : null;
    page = url;
    answered = response.ok && !written && (!isHtml || html !== null);
    if (!written) icons = [...(parsed?.icons ?? []), "/favicon.ico"];
    // A page that answers an error is no page to show, whatever its frame headers say.
    if (!response.ok) ttl = META_FAILURE_TTL_MS;
    meta = {
      ...base,
      url: url.href,
      title: parsed?.title ?? null,
      description: parsed?.description ?? null,
      // The UI loads the image itself, so it passes the same check as every address that kitshn fetches.
      ogImage:
        image !== null && image.protocol === "https:" && urlProblem(image, false) === null
          ? image.href
          : null,
      frameable: response.ok && frame.frameable && download === null,
      frameReason: frame.reason ?? (response.ok ? download : `It answered HTTP ${response.status}.`),
    };
  }
  let own: OwnFiles | null = null;
  if (!answered) {
    const files = context.own?.() ?? null;
    const file = files && (await readObject(context.icons, files.page, HTML_MAX_BYTES, "truncate"));
    if (file?.html) {
      own = files;
      page = start;
      icons = [...(await parseHtml(file.bytes)).icons, "/favicon.ico"];
      answered = true;
    }
  }
  const found = await findFavicon(context, icons, page, allowHttp, own);
  const settled = answered && found.settled;
  let { icon } = found;
  const old = store.getPluginKv(context.sql, SITE_META_KIND, cardId);
  const before = old && Option.getOrNull(decodeCached(new TextDecoder().decode(old)));
  // An error page can bring an icon of its own, such as the one of a maintenance service. It shows only where none is known.
  const kept =
    (!icon || !answered) && !settled && before?.source === start.href && before.meta.faviconSource === "site"
      ? store.getBlob(context.sql, faviconBlobId(cardId))
      : null;
  if (!icon && !kept) {
    // Only the deployment can supply a fallback for a card.
    const fallback = await readObject(context.icons, [`map-icons/${cardId}`], FAVICON_MAX_BYTES, "reject");
    icon = asIcon(fallback?.bytes ?? null, "fallback");
  }
  if (store.getCard(context.sql, cardId) === null) {
    deleteCardSiteMeta(context.sql, cardId);
    return meta;
  }
  if (kept) meta = { ...meta, faviconUrl: faviconPath(cardId), faviconSource: "site" };
  else if (icon) {
    const stored = before?.meta.faviconUrl ? store.getBlob(context.sql, faviconBlobId(cardId)) : null;
    if (stored?.contentType !== icon.contentType || !sameBytes(stored.bytes, icon.bytes))
      store.putBlob(context.sql, { id: faviconBlobId(cardId), ...icon });
    meta = { ...meta, faviconUrl: faviconPath(cardId), faviconSource: icon.source };
  } else store.deleteBlob(context.sql, faviconBlobId(cardId));
  const cached: typeof CachedMeta.Type = {
    iconsChecked: true,
    iconsRead: 2,
    source: start.href,
    expiresAt: context.now + ttl,
    meta,
  };
  store.putPluginKv(
    context.sql,
    SITE_META_KIND,
    cardId,
    new TextEncoder().encode(JSON.stringify(cached)).buffer as ArrayBuffer,
  );
  return meta;
}

/** The headers of a stored favicon. An SVG can hold script, so it gets a sandbox and no sniffing. */
export function faviconResponse(
  blob: store.StoredBlob,
  cache = `private, max-age=${META_TTL_MS / 1000}`,
): Response {
  return new Response(blob.bytes, {
    headers: {
      "content-type": blob.contentType,
      "content-length": String(blob.bytes.byteLength),
      "cache-control": cache,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    },
  });
}
