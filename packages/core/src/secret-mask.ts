// Secret log masking: replaces the values of secrets with `[secret]` in output that a log, a Session or a
// GitHub Actions run shows. Pure TypeScript with WebCrypto-era globals only, so the daemon, the CLI and the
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
  return [...variants].filter((variant) => variant.length >= MIN_SECRET_LENGTH).sort(longestFirst);
};

const longestFirst = (a: string, b: string) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);

/** The variants of each first character, longest first: a scan tests only the variants that can start at a position. */
type VariantIndex = ReadonlyMap<string, readonly string[]>;

const indexVariants = (variants: readonly string[]): VariantIndex => {
  const index = new Map<string, string[]>();
  for (const variant of [...variants].sort(longestFirst)) {
    if (variant.length === 0) continue;
    const first = variant[0]!;
    const list = index.get(first);
    if (list) list.push(variant);
    else index.set(first, [variant]);
  }
  return index;
};

const matchAt = (index: VariantIndex, text: string, at: number): string | undefined =>
  index.get(text[at]!)?.find((variant) => text.startsWith(variant, at));

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/**
 * Scans `text` from the start and stops before `end` (a match that starts before `end` may run past it).
 * Returns the scrubbed text and the position where the scan stopped.
 */
const scan = (index: VariantIndex, text: string, end: number): { out: string; next: number } => {
  let out = "";
  let literalFrom = 0;
  let at = 0;
  while (at < end) {
    const match = matchAt(index, text, at);
    if (match === undefined) {
      at += 1;
      continue;
    }
    out += text.slice(literalFrom, at) + SECRET_MASK;
    at += match.length;
    literalFrom = at;
  }
  // Never split a surrogate pair between two pushes: the half pair would turn into U+FFFD on the way out.
  if (at > literalFrom && at < text.length && isHighSurrogate(text.charCodeAt(at - 1))) at -= 1;
  return { out: out + text.slice(literalFrom, at), next: at };
};

/** Replaces every variant (see `expandSecretVariants`) in `text` with `[secret]`, longest match first. */
export const scrubSecrets = (text: string, variants: readonly string[]): string => {
  if (variants.length === 0 || text.length === 0) return text;
  return scan(indexVariants(variants), text, text.length).out;
};

export interface SecretScrubber {
  /** Scrubs the next chunk of a stream. Holds back a tail that may be the start of a secret split across chunks. */
  readonly push: (chunk: string) => string;
  /** Scrubs and returns the held tail at the end of the stream. */
  readonly flush: () => string;
}

/**
 * A scrubber of one text stream. It holds back at most the length of the longest variant minus one character,
 * so a secret split across chunks is still masked whole.
 */
export const createSecretScrubber = (secrets: readonly string[]): SecretScrubber => {
  const variants = expandSecretVariants(secrets);
  if (variants.length === 0) return { push: (chunk) => chunk, flush: () => "" };
  const index = indexVariants(variants);
  const lookahead = variants[0]!.length;
  let tail = "";
  return {
    push: (chunk) => {
      const text = tail + chunk;
      // A position is safe to decide once the whole longest variant could fit after it.
      const { out, next } = scan(index, text, text.length - lookahead + 1);
      tail = text.slice(next);
      return out;
    },
    flush: () => {
      const { out } = scan(index, tail, tail.length);
      tail = "";
      return out;
    },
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
