// What turns a file or folder into a page: the rules that the map and `kitshn publish` share. Pure, with no `effect`.
import { isHiddenName } from "./paths.ts";

/** Folders and files that a page never takes: VCS data, dependencies, caches and OS litter. */
export const SKIPPED_NAMES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".venv",
  "__pycache__",
  ".DS_Store",
  "Thumbs.db",
]);

/** K-805: whether a page may hold the file at this path. A hidden or skipped name anywhere in it leaves it out. */
export const isPublished = (path: string) =>
  !path.split("/").some((part) => isHiddenName(part) || SKIPPED_NAMES.has(part));

/** The refusal of an address that another card or page has, so a publisher can try the next one. */
export const ADDRESS_IN_USE = "This Site address is already in use.";

/** A DNS label from a title: lower case, `-` between words, at most 63 characters. */
export function slug(title: string): string {
  const words = title
    .toLowerCase()
    .split("")
    .map((char) => ((char >= "a" && char <= "z") || (char >= "0" && char <= "9") ? char : " "))
    .join("")
    .split(" ")
    .filter((word) => word !== "");
  return words.join("-").slice(0, 63).replace(/-+$/, "") || "app";
}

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
