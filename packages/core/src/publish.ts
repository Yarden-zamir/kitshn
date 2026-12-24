// What turns a file or folder into a page: the rules that the map and `kitshn publish` share. Pure, with no `effect`.
import type { SiteDrop, SiteRelease } from "./deploys.ts";
import { isIncluded } from "./model.ts";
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
/** The refusal of a version that no longer matches its approval or its page, so a publisher can ask again. */
export const RELEASE_CHANGED = "The release, authority or predecessor changed. Plan a new release.";

/** The refusal of a new version when another one went live after its publisher looked at the page. */
export const VERSION_REPLACED =
  "Somebody published a newer version meanwhile. Look at the page, then choose the files again.";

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

/** The name of a page in a domain. In the included one, names that start with `kitshn-` are for kitshn's own Workers. */
export function pageLabel(title: string, domain: string): string {
  const label = slug(title);
  return isIncluded(domain) && label.startsWith("kitshn")
    ? `page-${label}`.slice(0, 63).replace(/-+$/, "")
    : label;
}

/** Text for HTML that kitshn writes itself: element content and double-quoted attributes. */
export const escapeHtml = (text: string) =>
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
  return styledPage(title, out.join("\n"));
}

/** The start page of files that bring none: a link to each of them. Its address would show "Not found." otherwise. */
export function filesPage(title: string, paths: readonly string[]): string {
  const links = paths
    // The Site reads these two itself.
    .filter((path) => path !== "_headers" && path !== "_redirects")
    .toSorted()
    .map((path) => {
      const href = path.split("/").map(encodeURIComponent).join("/");
      return `<li><a href="${escapeHtml(href)}">${escapeHtml(path)}</a></li>`;
    });
  return styledPage(title, `<h1>${escapeHtml(title)}</h1>\n<ul>\n${links.join("\n")}\n</ul>`);
}

/** A page around `body`, which is HTML already. */
const styledPage = (title: string, body: string) => `<!doctype html>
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
${body}
</main></body>
</html>
`;

/** Uploads in flight at once. Each can hold one file open, so this also bounds open files. */
export const UPLOAD_CONCURRENCY = 8;
/** Attempts of one file, including the first. */
export const UPLOAD_ATTEMPTS = 4;

/** One file kept failing. What visitors see did not change. */
export class UploadFailed extends Error {}

export interface UploadPace {
  readonly sleep?: (ms: number) => Promise<void>;
  /** One line per retry. */
  readonly note?: (line: string) => void;
}

/**
 * Uploads `paths` with at most `UPLOAD_CONCURRENCY` calls in flight. `send` answers null once a file is stored, or the
 * reason why a repeat can help, and throws what is final. The first final failure stops new uploads and retries, and
 * throws once the calls in flight end, so nothing writes after this ends. Activate only after it resolves.
 */
export async function uploadAll(
  paths: readonly string[],
  send: (path: string) => Promise<string | null>,
  { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), note }: UploadPace,
): Promise<void> {
  const queue = paths.values();
  const failures: unknown[] = [];
  const worker = async () => {
    for (const path of queue)
      for (let attempt = 1; !failures.length; attempt++) {
        const reason = await send(path);
        if (reason === null) break;
        if (failures.length) return;
        if (attempt >= UPLOAD_ATTEMPTS)
          throw new UploadFailed(`The upload of ${path} failed after ${attempt} attempts (${reason}).`);
        const delay = 250 * 4 ** (attempt - 1);
        note?.(
          `The upload of ${path} failed (${reason}). Retry ${attempt + 1} of ${UPLOAD_ATTEMPTS} in ${delay} ms.`,
        );
        await sleep(delay);
      }
  };
  const guarded = () => worker().catch((error: unknown) => void failures.push(error));
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, paths.length) }, guarded));
  if (failures.length) throw failures[0];
}

/** The files that a staged version still needs: all of them counted, the first ones listed. */
export interface MissingFiles {
  readonly count: number;
  readonly files: SiteDrop["files"];
}

export interface ReleaseFlow extends UploadPace {
  /** The data of a call. It throws on an Ask, a refusal and a lost answer. */
  readonly call: (
    name: "release.deploy" | "release.missing" | "release.activate",
    input: unknown,
  ) => Promise<unknown>;
  /** As `send` of `uploadAll`; null when this device does not have the files. */
  readonly upload:
    ((input: { cardId: string; revision: string; path: string }) => Promise<string | null>) | null;
  readonly progress?: (sent: number, total: number) => void;
}

/**
 * Stages one version of a page, sends the files that kitshn does not have yet, and activates it. Every step repeats
 * safely with the same `requestId`, so a caller that lost an answer runs it again.
 */
export async function sendRelease(
  page: {
    readonly cardId: string;
    /** A version that a call before this one staged. */
    readonly revision?: string | null | undefined;
    readonly requestId: string;
    /** The version that this one replaces, or null for none. Without it, kitshn replaces whatever is live. */
    readonly live?: string | null | undefined;
    readonly manifest: { readonly files: SiteDrop["files"] };
  },
  flow: ReleaseFlow,
): Promise<{ readonly release: SiteRelease } | { readonly missing: MissingFiles }> {
  const { cardId, requestId, live, manifest } = page;
  let { revision } = page;
  if (!revision) {
    const input = { cardId, requestId, manifest, ...(live === undefined ? {} : { live }) };
    const staged = (await flow.call("release.deploy", input)) as SiteRelease;
    if (staged.state !== "staging") return { release: staged };
    revision = staged.revision;
  }
  const ref = { cardId, revision };
  const total = manifest.files.length;
  for (let before = Infinity; ;) {
    const missing = (await flow.call("release.missing", ref)) as MissingFiles;
    if (!missing.count) break;
    const { upload } = flow;
    if (!upload) return { missing };
    if (missing.count >= before) throw new Error("Upload unconfirmed.");
    before = missing.count;
    let sent = total - missing.count;
    const send = async (path: string) => {
      const reason = await upload({ ...ref, path });
      if (reason === null) flow.progress?.(++sent, total);
      return reason;
    };
    await uploadAll(
      missing.files.map((file) => file.path),
      send,
      flow,
    );
    // Activation lists storage again and refuses an incomplete version.
    if (missing.files.length === missing.count) break;
  }
  return { release: (await flow.call("release.activate", { ...ref, manifest })) as SiteRelease };
}

/** What a Site or file card says until its first file arrives. */
export const NO_FILE = "No file has arrived yet.";
/** How somebody who may publish to it fills it. `to` is its address or id; a card of a recipe deploys from its project. */
export const howToPublish = (to: string, workload: unknown) =>
  typeof workload === "object" && workload !== null && "appKey" in workload
    ? "Deploy it from its project."
    : `Publish one with: kitshn publish <file or folder> --to ${to}`;
