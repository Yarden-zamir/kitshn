// The small text readers of the drop matchers: `.env` lines, a markdown page, the entry of a wrangler config and the
// published port of a Compose file. Each reads the few shapes that a drop needs; anything else falls back to the CLI.

/** A store key (`Key` of packages/edge/src/v3/plugins/stores.ts). */
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface EnvParse {
  readonly entries: readonly (readonly [string, string])[];
  /** Lines that are neither blank, a comment, nor `KEY=VALUE`, such as a quote that does not close on its line. */
  readonly invalid: number;
}

/** The escapes of a double-quoted value, as dotenv reads them. Any other `\x` is `x`, so `\\` is `\` and `\"` is `"`. */
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };

/** Index of the closing `quote` in `text` from `start` (skipping `\\.` in double quotes), or -1 if unclosed. */
function closingQuoteIndex(text: string, quote: '"' | "'", start: number): number {
  let index = start;
  while (index < text.length && text[index] !== quote) index += quote === '"' && text[index] === "\\" ? 2 : 1;
  return index < text.length ? index : -1;
}

/**
 * The value of `KEY=<raw>`, or null when it is not one. A quoted value must close on its line: a multi-line value,
 * such as a PEM key, counts as invalid rather than keeping its first line only.
 */
function valueOf(raw: string): string | null {
  const value = raw.trim();
  const quote = value[0];
  if (quote !== '"' && quote !== "'") {
    // An unquoted value ends at ` #`, as dotenv reads it.
    const comment = value.indexOf(" #");
    return (comment === -1 ? value : value.slice(0, comment)).trim();
  }
  const end = closingQuoteIndex(value, quote, 1);
  if (end === -1) return null;
  const rest = value.slice(end + 1).trim();
  if (rest !== "" && !rest.startsWith("#")) return null;
  const inner = value.slice(1, end);
  // One pass, so `\\n` stays a backslash and an `n`.
  return quote === "'" ? inner : inner.replace(/\\(.)/g, (_, char: string) => ESCAPES[char] ?? char);
}

/** The `KEY=VALUE` lines of `.env` text. `export KEY=…` counts; a later key wins over an earlier one. */
export function parseEnv(text: string): EnvParse {
  const entries = new Map<string, string>();
  let invalid = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (line === "" || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trimStart() : line;
    const equals = body.indexOf("=");
    const key = equals > 0 ? body.slice(0, equals).trim() : "";
    const rawValue = equals > 0 ? body.slice(equals + 1).trim() : "";
    const value = ENV_KEY.test(key) ? valueOf(rawValue) : null;
    if (value !== null) {
      entries.set(key, value);
      continue;
    }
    invalid += 1;
    // Skip continuation lines of a multi-line quoted value (e.g. a PEM key) so a base64 `=` line is not parsed as a key.
    const quote = rawValue[0];
    if (
      ENV_KEY.test(key) &&
      (quote === '"' || quote === "'") &&
      closingQuoteIndex(rawValue, quote, 1) === -1
    ) {
      while (i + 1 < lines.length) {
        i += 1;
        if (closingQuoteIndex(lines[i] ?? "", quote, 0) !== -1) break;
      }
    }
  }
  return { entries: [...entries], invalid };
}

/** Text that reads as `.env`: at least two `KEY=VALUE` lines and nothing else but comments. */
export const isEnvText = (text: string) => {
  const parsed = parseEnv(text);
  return parsed.entries.length >= 2 && parsed.invalid === 0;
};

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Inline markdown of already escaped text: code, bold, italic and links with an http(s) target. */
function inline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
}

/**
 * A styled HTML page of a markdown file: headings, paragraphs, lists, quotes, code fences and inline marks. A small
 * reader on purpose (no dependency); a page that needs more ships its own HTML.
 */
export function markdownPage(title: string, markdown: string): string {
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let fence: string[] | null = null;
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) out.push(`<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (list !== null) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of markdown.split(/\r?\n/)) {
    if (fence !== null) {
      if (raw.trim().startsWith("```")) {
        out.push(`<pre><code>${fence.join("\n")}</code></pre>`);
        fence = null;
      } else fence.push(escapeHtml(raw));
      continue;
    }
    const line = escapeHtml(raw.trim());
    if (raw.trim().startsWith("```")) {
      flush();
      closeList();
      fence = [];
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (line === "") {
      flush();
      closeList();
    } else if (heading?.[1] !== undefined) {
      flush();
      closeList();
      out.push(`<h${heading[1].length}>${inline(heading[2] ?? "")}</h${heading[1].length}>`);
    } else if (bullet !== null || numbered !== null) {
      flush();
      const kind = bullet !== null ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((bullet ?? numbered)?.[1] ?? "")}</li>`);
    } else if (line.startsWith("&gt; ")) {
      flush();
      closeList();
      out.push(`<blockquote>${inline(line.slice("&gt; ".length))}</blockquote>`);
    } else paragraph.push(line);
  }
  if (fence !== null) out.push(`<pre><code>${fence.join("\n")}</code></pre>`);
  flush();
  closeList();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;background:#fbfbf9;color:#19191b;font:17px/1.6 system-ui,-apple-system,sans-serif}
main{max-width:46rem;margin:0 auto;padding:2.5rem 1rem 4rem}
h1,h2,h3{line-height:1.2;letter-spacing:-0.02em}
a{color:inherit}
code{font:0.9em ui-monospace,monospace;background:#f4f4f2;padding:0.1em 0.3em;border-radius:4px}
pre{background:#f4f4f2;border:1.5px solid #19191b;border-radius:8px;padding:0.8rem;overflow:auto}
pre code{background:none;padding:0}
blockquote{margin:0;padding-left:1rem;border-left:3px solid #ffd23f}
@media (prefers-color-scheme:dark){body{background:#141417;color:#f4f4ef}code,pre{background:#27272e}pre{border-color:#3c3c46}}
</style>
</head>
<body><main>
${out.join("\n")}
</main></body>
</html>
`;
}

export interface WranglerEntry {
  /** The `main` module, relative to the config. */
  readonly main: string | null;
  /** The static assets folder (`[assets] directory`), relative to the config. */
  readonly assets: string | null;
}

const stripDotSlash = (path: string) => (path.startsWith("./") ? path.slice(2) : path).replace(/\/+$/, "");

/** `main` and the assets folder of `wrangler.toml`, `wrangler.json` or `wrangler.jsonc`. Other keys need the CLI. */
export function parseWrangler(name: string, text: string): WranglerEntry {
  if (name.endsWith(".toml")) {
    let section = "";
    let main: string | null = null;
    let assets: string | null = null;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("[")) section = line;
      const match = /^(main|directory)\s*=\s*["']([^"']+)["']/.exec(line);
      if (match?.[1] === "main" && section === "") main = stripDotSlash(match[2] ?? "");
      if (match?.[1] === "directory" && section === "[assets]") assets = stripDotSlash(match[2] ?? "");
    }
    return { main, assets };
  }
  // JSONC: drop line comments that start a line; a config with block comments or trailing commas needs the CLI.
  const json = text
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  try {
    const parsed = JSON.parse(json) as { main?: unknown; assets?: { directory?: unknown } };
    return {
      main: typeof parsed.main === "string" ? stripDotSlash(parsed.main) : null,
      assets: typeof parsed.assets?.directory === "string" ? stripDotSlash(parsed.assets.directory) : null,
    };
  } catch {
    return { main: null, assets: null };
  }
}

/**
 * The host port of each `ports:` block of a Compose file (`"8080:80"`, `127.0.0.1:8080:80`): the first one of each
 * block, so one entry per service that publishes ports. Two or more mean that the drop cannot tell the web one.
 */
export function composePorts(text: string): number[] {
  const ports: number[] = [];
  let inPorts = false;
  let found = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("ports:")) {
      inPorts = true;
      found = false;
      continue;
    }
    if (!inPorts) continue;
    if (!line.startsWith("-")) {
      if (line !== "" && !line.startsWith("#")) inPorts = false;
      continue;
    }
    const spec = line.slice(1).trim().replaceAll('"', "").replaceAll("'", "");
    const parts = spec.split("/")[0]?.split(":") ?? [];
    const host = parts.length >= 2 ? Number(parts[parts.length - 2]) : Number.NaN;
    if (!found && Number.isInteger(host) && host > 0 && host < 65536) {
      ports.push(host);
      found = true;
    }
  }
  return ports;
}

/** Whether a Compose file builds from local files (`build:`), which needs the folder. */
export const composeBuilds = (text: string) =>
  text.split(/\r?\n/).some((line) => line.trim().startsWith("build:"));
export const composeHasServices = (text: string) =>
  text.split(/\r?\n/).some((line) => line.trimEnd() === "services:");
