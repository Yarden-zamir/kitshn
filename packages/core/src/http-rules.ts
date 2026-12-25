// The rules of an outside HTTPS call that kitshn makes for a card: which URL it may call (no SSRF), and which headers a
// config may set. The proxy (`proxy.configure`), the hooks of Active Sites, the site metadata fetch and the `http`
// Actions share them, and the CLI checks a recipe with them before a deploy. Pure: no Schema, no I/O.
import { SECRET_KEY_PATTERN } from "./card.ts";

/** Names that never resolve to a public site: local, private and reserved suffixes (RFC 6761, RFC 8375). */
const PRIVATE_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "lan",
  "localdomain",
  "home.arpa",
  "test",
  "invalid",
];

const isDigits = (text: string) => text !== "" && [...text].every((char) => char >= "0" && char <= "9");

/**
 * Why kitshn does not fetch `url`, or null. `allowHttp`: the card holds an explicit `http://` address. The URL parser
 * turns every IPv4 form (`0x7f.1`, `2130706433`) into dotted digits and wraps IPv6 in brackets, so both checks below
 * see every IP literal. Known limit: a public name that resolves to a private address passes; the Worker cannot reach
 * private networks, so the request fails there. Revisit if kitshn fetches through a tunnel.
 */
export function urlProblem(url: URL, allowHttp: boolean): string | null {
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowHttp))
    return `${url.protocol} is not https.`;
  if (url.username !== "" || url.password !== "") return "The address holds credentials.";
  if (url.port !== "") return "kitshn fetches sites on the default port only.";
  const host = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
  if (host.startsWith("[")) return "The address is an IP literal.";
  const labels = host.split(".");
  if (labels.some((label) => label === "")) return "The address has an empty host label.";
  if (isDigits(labels.at(-1) ?? "")) return "The address is an IP literal.";
  if (labels.length < 2) return "The address has no public domain.";
  if (PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)))
    return "The address is a private name.";
  return null;
}

/**
 * Why kitshn does not call `url` for a card, or null: `urlProblem`, then kitshn's own hosts and the DNS zones that it
 * manages, so no config calls kitshn itself or a site behind its Access apps.
 */
export function outsideUrlProblem(
  url: URL,
  reservedHosts: readonly string[],
  reservedZones: readonly string[],
): string | null {
  const ssrf = urlProblem(url, false);
  if (ssrf !== null) return ssrf;
  const raw = url.hostname.toLowerCase();
  const host = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (reservedHosts.some((reserved) => reserved.toLowerCase() === host))
    return "kitshn does not call itself.";
  const zones = reservedZones.map((zone) => zone.toLowerCase()).filter((zone) => zone !== "");
  if (zones.some((zone) => host === zone || host.endsWith(`.${zone}`)))
    return "hosts in kitshn's own zones are reserved.";
  return null;
}

export const MAX_HEADER_VALUE_CHARS = 1024;
/** RFC 9110 token characters, so a name never splits a header line. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** Headers that belong to one hop, to the caller, or to Cloudflare and kitshn: no config sets them. */
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "cookie",
  "origin",
  "referer",
  "forwarded",
  "x-real-ip",
  "kitshn-audit-name",
]);
const FORBIDDEN_PREFIXES = ["cf-", "x-kitshn-", "x-forwarded-", "proxy-", "sec-"];

/** Why a config may not set this header, or null. `authorization` passes: each caller decides on it. */
export function headerNameProblem(name: string): string | null {
  if (!HEADER_NAME.test(name)) return `${JSON.stringify(name)} is no HTTP header name.`;
  const lower = name.toLowerCase();
  if (FORBIDDEN_HEADERS.has(lower) || FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix)))
    return `kitshn does not set the header ${lower}.`;
  return null;
}

/** Why a header value cannot go on a request line, or null: no control characters such as CR, LF or NUL. */
export function headerValueProblem(value: string): string | null {
  if (value.length > MAX_HEADER_VALUE_CHARS)
    return `A header value has at most ${MAX_HEADER_VALUE_CHARS} characters.`;
  return /\p{Cc}/u.test(value) ? "A header value has no control characters." : null;
}

/** A `{secret:KEY}` or `{value:KEY}` in the headers or the body of an `http` Action: a key of the card itself. */
export interface KeyRef {
  readonly kind: "secret" | "value";
  readonly key: string;
}

type KeyRefPart = { readonly text: string } | { readonly ref: KeyRef };

/**
 * The text and key references of a template, in order. Any other `{` stays text, and the search goes on right after
 * it, so a reference inside JSON braces (`{"token":"{secret:T}"}`) still counts.
 */
function keyRefParts(template: string): KeyRefPart[] {
  const parts: KeyRefPart[] = [];
  let text = "";
  let at = 0;
  while (at < template.length) {
    const open = template.indexOf("{", at);
    const close = open < 0 ? -1 : template.indexOf("}", open);
    if (close < 0) break;
    const inner = template.slice(open + 1, close);
    const colon = inner.indexOf(":");
    const kind = inner.slice(0, colon);
    const key = inner.slice(colon + 1);
    if (colon > 0 && (kind === "secret" || kind === "value") && SECRET_KEY_PATTERN.test(key)) {
      text += template.slice(at, open);
      if (text !== "") parts.push({ text });
      text = "";
      parts.push({ ref: { kind, key } });
      at = close + 1;
    } else {
      text += template.slice(at, open + 1);
      at = open + 1;
    }
  }
  text += template.slice(at);
  if (text !== "") parts.push({ text });
  return parts;
}

/** Stands for the name of a key that a reader may not see. It is no name, so a text that holds it sends no key. */
export const HIDDEN_KEY = "[hidden]";
export const hidesKey = (text: string) => text.includes(`:${HIDDEN_KEY}}`);

/** The `{secret:KEY}` and `{value:KEY}` references of a text, once each. */
export function keyRefsOf(template: string): KeyRef[] {
  const seen = new Map<string, KeyRef>();
  for (const part of keyRefParts(template))
    if ("ref" in part) seen.set(`${part.ref.kind}:${part.ref.key}`, part.ref);
  return [...seen.values()];
}

/** Fills each `{secret:KEY}` and `{value:KEY}` of a text with `fill(ref)`. */
export const fillKeyRefs = (template: string, fill: (ref: KeyRef) => string): string =>
  keyRefParts(template)
    .map((part) => ("ref" in part ? fill(part.ref) : part.text))
    .join("");

/** Every key that an `http` Action reads on its card, from its headers and its body, once each. */
export function httpActionKeyRefs(action: {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}): KeyRef[] {
  const texts = [...Object.values(action.headers ?? {}), action.body ?? ""];
  const seen = new Map<string, KeyRef>();
  for (const ref of texts.flatMap(keyRefsOf)) seen.set(`${ref.kind}:${ref.key}`, ref);
  return [...seen.values()];
}
