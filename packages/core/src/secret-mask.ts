// Secret log masking (K-1834, K-1835): replaces the values of secrets with `[secret]` in output that a log, a Session
// or a GitHub Actions run shows. Pure TypeScript with WebCrypto-era globals only, so the daemon, the CLI and the
// Worker all run it.
import { base64 } from "./base64.ts";

export const SECRET_MASK = "[secret]";

/** A value shorter than this is no secret worth masking: masking it would cut ordinary words out of a log. */
export const MIN_SECRET_LENGTH = 4;
/** Base64 of a shorter value is too short and too common to mask. */
const MIN_BASE64_SOURCE_LENGTH = 6;

/**
 * Every form in which a secret may show up in output: the raw value, its URL encoding, its base64 (UTF-8) and its
 * JSON string escape, and the same for each line of a multiline secret. Sorted longest first, so a scan takes the
 * longest match at a position.
 */
export const expandSecretVariants = (secrets: readonly string[]): readonly string[] => {
  const variants = new Set<string>();
  const add = (value: string) => {
    if (value.length < MIN_SECRET_LENGTH) return;
    variants.add(value);
    variants.add(encodeURIComponent(value));
    if (value.length >= MIN_BASE64_SOURCE_LENGTH) variants.add(base64(new TextEncoder().encode(value)));
    variants.add(JSON.stringify(value).slice(1, -1));
  };
  for (const secret of secrets) {
    add(secret);
    if (!secret.includes("\n")) continue;
    for (const line of secret.split("\n")) add(line.endsWith("\r") ? line.slice(0, -1) : line);
  }
  return [...variants].sort(longestFirst);
};

const longestFirst = (a: string, b: string) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);

/** The variants of each first character, longest first: a scan tests only the variants that can start at a position. */
type VariantIndex = ReadonlyMap<string, readonly string[]>;

const indexVariants = (variants: readonly string[]): VariantIndex => {
  const index = new Map<string, string[]>();
  for (const variant of [...variants].sort(longestFirst)) {
    const first = variant[0];
    if (first === undefined) continue;
    const list = index.get(first);
    if (list) list.push(variant);
    else index.set(first, [variant]);
  }
  return index;
};

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/**
 * Scans `text` for the leftmost longest variants. With `final` false, more text follows: the scan stops at the first
 * position where a longer variant could still match once that text comes, and holds the rest back. So it holds only a
 * tail that may be the start of a secret, never ordinary output such as a prompt.
 */
const scan = (index: VariantIndex, mask: string, text: string, final: boolean) => {
  let out = "";
  let literalFrom = 0;
  let at = 0;
  while (at < text.length) {
    const candidates = index.get(text[at]!);
    if (candidates === undefined) {
      at += 1;
      continue;
    }
    const rest = text.length - at;
    if (
      !final &&
      candidates[0]!.length > rest &&
      candidates.some((variant) => variant.length > rest && variant.startsWith(text.slice(at)))
    )
      break;
    const match = candidates.find((variant) => text.startsWith(variant, at));
    if (match === undefined) {
      at += 1;
      continue;
    }
    out += text.slice(literalFrom, at) + mask;
    at += match.length;
    literalFrom = at;
  }
  // Never split a surrogate pair between two pushes: the half pair would turn into U+FFFD on the way out.
  if (!final && at > literalFrom && isHighSurrogate(text.charCodeAt(at - 1))) at -= 1;
  return { out: out + text.slice(literalFrom, at), rest: text.slice(at) };
};

/** Replaces every variant (see `expandSecretVariants`) in `text` with `[secret]`, longest match first. */
export const scrubSecrets = (text: string, variants: readonly string[]): string =>
  variants.length === 0 ? text : scan(indexVariants(variants), SECRET_MASK, text, true).out;

export interface Scrubber<T> {
  /** Scrubs the next chunk of a stream. Holds back a tail that may be the start of a secret split across chunks. */
  readonly push: (chunk: T) => T;
  /** Scrubs and returns the held tail at the end of the stream. */
  readonly flush: () => T;
}
export type SecretScrubber = Scrubber<string>;

const textScrubber = (variants: readonly string[], mask: string): Scrubber<string> => {
  if (variants.length === 0) return { push: (chunk) => chunk, flush: () => "" };
  const index = indexVariants(variants);
  let tail = "";
  return {
    push: (chunk) => {
      const { out, rest } = scan(index, mask, tail + chunk, false);
      tail = rest;
      return out;
    },
    flush: () => {
      const { out } = scan(index, mask, tail, true);
      tail = "";
      return out;
    },
  };
};

/**
 * A scrubber of one text stream. It holds back at most the longest variant minus one character, and only while that
 * tail may still grow into a secret, so a secret split across chunks is masked whole.
 */
export const createSecretScrubber = (secrets: readonly string[]): SecretScrubber =>
  textScrubber(expandSecretVariants(secrets), SECRET_MASK);

/** Bytes as a string of one character per byte (0-255), so the text scan matches bytes exactly. */
const binaryOf = (bytes: Uint8Array) => {
  let text = "";
  for (let at = 0; at < bytes.byteLength; at += 0x2000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x2000));
  return text;
};
const bytesOf = (binary: string) => {
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
};

/**
 * A scrubber of one byte stream (a pipe, a Session): it matches the UTF-8 bytes of each variant, so output that is no
 * UTF-8 (an archive, an image) passes unchanged apart from a secret in it.
 */
export const createSecretByteScrubber = (secrets: readonly string[]): Scrubber<Uint8Array> => {
  const variants = expandSecretVariants(secrets);
  if (variants.length === 0) return { push: (chunk) => chunk, flush: () => new Uint8Array(0) };
  const encoder = new TextEncoder();
  const text = textScrubber(
    variants.map((variant) => binaryOf(encoder.encode(variant))),
    SECRET_MASK,
  );
  return {
    push: (chunk) => bytesOf(text.push(binaryOf(chunk))),
    flush: () => bytesOf(text.flush()),
  };
};

/**
 * The GitHub Actions workflow commands that register every variant of the secrets as a mask, one line each.
 * A multiline value is registered line by line (its lines are variants of their own), and the data is escaped as the
 * runner expects (`%` as `%25`).
 */
export const ghAddMaskLines = (secrets: readonly string[]): readonly string[] =>
  expandSecretVariants(secrets)
    .filter((variant) => !variant.includes("\n") && !variant.includes("\r"))
    .map((variant) => `::add-mask::${variant.replaceAll("%", "%25")}`);
