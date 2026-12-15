import { SECRET_KEY_PATTERN } from "./card.ts";

export interface EnvParse {
  readonly entries: readonly (readonly [string, string])[];
  /** Unsupported assignments, counted once even when a quoted value spans several lines. */
  readonly invalid: number;
}

const escapes: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

/** Map imports and local runs use store keys, literal dollar signs and last assignment wins. */
export function parseEnv(text: string): EnvParse {
  const entries = new Map<string, string>();
  const lines = text.split(/\r\n?|\n/);
  let invalid = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trimStart();
    if (!line || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals < 0 || line.slice(0, equals).includes("#")) {
      invalid += 1;
      continue;
    }
    const key = line
      .slice(0, equals)
      .replace(/^export\s+/, "")
      .trim();
    const raw = line.slice(equals + 1).trimStart();
    const quote = raw[0];
    let value: string;
    if (quote === '"' || quote === "'" || quote === "`") {
      // Consume the whole assignment even for an invalid key. Its contents may look like more keys.
      const parts: string[] = [];
      let part = raw.slice(1);
      let end = closingQuote(part, quote);
      while (end < 0 && i + 1 < lines.length) {
        parts.push(part);
        i += 1;
        part = lines[i] ?? "";
        end = closingQuote(part, quote);
      }
      const tail = part.slice(end + 1).trimStart();
      if (end < 0 || (tail && !tail.startsWith("#"))) {
        invalid += 1;
        continue;
      }
      parts.push(part.slice(0, end));
      const inner = parts.join("\n");
      value = quote === '"' ? inner.replace(/\\(.)/g, (pair, char: string) => escapes[char] ?? pair) : inner;
    } else {
      const hash = raw.indexOf("#");
      value = (hash < 0 ? raw : raw.slice(0, hash)).trimEnd();
    }
    if (!SECRET_KEY_PATTERN.test(key) || value.includes("\0")) invalid += 1;
    else entries.set(key, value);
  }
  return { entries: [...entries], invalid };
}

function closingQuote(line: string, quote: string): number {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === quote) return i;
    if (quote === '"' && line[i] === "\\") i += 1;
  }
  return -1;
}
