// The path rule of a site: the `files` plugin checks each path that it stores, and the map checks a drop before it
// makes a card. Pure, so the UI imports it with no `effect`.

/** A relative path of a site: no empty, `.` or `..` segment, no backslash and no control character. */
export const isRelativePath = (path: string) =>
  path.length > 0 &&
  path.length <= 512 &&
  ![...path].some((char) => char === "\\" || char.charCodeAt(0) < 0x20 || char === "\u007f") &&
  !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
/**
 * K-805, K-1129: a dot file or folder is never part of a site, from the CLI or the browser: `.git` holds the checkout
 * token, and `.env` holds secrets.
 */
export const isHiddenName = (name: string) => name.startsWith(".");

/** The path of every runtime route of a Site (`ACTIVE_PREFIX`), as a file path. */
export const RESERVED_UPLOAD_PREFIX = "_kitshn/";
/** The R2 folder of the uploads of a site card, below its own prefix `files/<cardId>/`. */
export const UPLOADS_DIR = "_uploads/";

/** Why a Site takes no version with this list of files, for whoever sends it and for the Worker. */
export function filesProblem(files: readonly { readonly path: string }[]): string | null {
  if (new TextEncoder().encode(JSON.stringify(files)).length > 1024 * 1024)
    return "The Site file manifest exceeds 1 MiB.";
  let previous = "";
  for (const { path } of files) {
    for (const own of [RESERVED_UPLOAD_PREFIX, UPLOADS_DIR])
      if (path.startsWith(own))
        return `A Site cannot hold ${path}, because kitshn keeps the folder ${own} for itself. Rename it.`;
    if (path <= previous || !isRelativePath(path) || path.split("/").some(isHiddenName))
      return "Use unique, sorted, visible Site paths.";
    previous = path;
  }
  return null;
}

/** Maximum size of each root _headers and _redirects file on the edge. */
export const EDGE_SITE_RULES_MAX_BYTES = 16 * 1024;

export type SiteSpa = boolean | { readonly fallback: string };

export function siteFallback(spa: SiteSpa | undefined) {
  return spa === true ? "index.html" : spa ? spa.fallback : undefined;
}

const reserved = /^(?:_kitshn|_uploads|_headers|_redirects|api|cdn-cgi)(?:\/|$)/i;

export function validFallback(path: string) {
  return (
    isRelativePath(path) &&
    path.endsWith(".html") &&
    !reserved.test(path) &&
    !path.split("/").some(isHiddenName) &&
    !/[?#%]/.test(path)
  );
}

/** After a new release, an open page can still load the scripts and styles of the version before for this long. */
export const OLD_ASSET_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the name of a script or style looks like a build tool put a hash of its content into it, as Vite
 * (`index-DiwrgTda.js`), webpack (`123.8c3f2a1b.chunk.js`) and esbuild (`chunk-ABCD1234.js`) do. The hash has at least
 * 8 characters, one of them a digit or a capital letter, so `config-production.js` has none. About one hash of Vite in
 * 750 has neither, and is not found. Only a hash of 8 characters, as Vite makes it, can hold a `-`.
 */
export const isHashedAsset = (path: string) =>
  /(?:^|[-._/])(?=[\w-]*[A-Z\d])(?:[\w-]{8}|\w{8,})(?:\.\w+)?\.(?:[cm]?js|css)$/.test(path);

/** Whether the client takes HTML, by the closest range that it names. A client that names none takes everything. */
function takesHtml(accept: string | null): boolean {
  const ranges = (accept?.trim() || "*/*").split(",").map((range) =>
    range
      .trim()
      .toLowerCase()
      .split(/\s*;\s*/),
  );
  for (const type of ["text/html", "application/xhtml+xml", "text/*", "*/*"]) {
    const range = ranges.find(([name]) => name === type);
    if (range !== undefined) return !range.some((param) => /^q=0(?:\.0*)?$/.test(param));
  }
  return false;
}

/** Whether the fetch metadata of a browser asks for a page. Null: a client that sends none. */
export function fetchesPage(header: (name: string) => string | null): boolean | null {
  const mode = header("sec-fetch-mode");
  const dest = header("sec-fetch-dest");
  if (mode === null && dest === null) return null;
  // A service worker of the app passes a page on without a destination. Firefox then also sends `same-origin`, as each
  // browser does once the worker changed the request. A script cannot send `navigate`, and its fetch() names no HTML.
  if (dest === "empty") {
    const accept = header("accept");
    return (
      mode === "navigate" ||
      (mode === "same-origin" && accept !== null && /text\/html/i.test(accept) && takesHtml(accept))
    );
  }
  return (
    (mode === null || mode === "navigate") && (dest === null || dest === "document" || dest === "iframe")
  );
}

/**
 * Whether a request asks for a page. Browser fetch metadata takes precedence over Accept, also for a plain fetch() with
 * an HTML Accept header. Without it, a chat that makes a preview, a monitor and curl get the page too: they send any type.
 */
export function siteNavigation(request: Pick<Request, "url" | "method" | "headers">) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  let path: string;
  try {
    const decoded = decodeURIComponent(new URL(request.url).pathname.slice(1));
    if (decoded.startsWith("/")) return false;
    path = decoded.replace(/\/$/, "");
  } catch {
    return false;
  }
  if (
    path &&
    (!isRelativePath(path) ||
      path.split("/").some(isHiddenName) ||
      reserved.test(path) ||
      /^(?:assets|static|_next|_nuxt|build)(?:\/|$)/i.test(path) ||
      /\.(?:[cm]?js|css|json|map|wasm|webmanifest|xml|txt|ico|gif|jpe?g|png|svg|webp|avif|woff2?|ttf|mp[34]|webm|pdf)$/i.test(
        path,
      ))
  )
    return false;
  const header = (name: string) => request.headers.get(name);
  return fetchesPage(header) ?? takesHtml(header("accept"));
}

export function hasSiteRewrite(text: string) {
  return text.split("\n").some((line) => /^\s*\/\S*\s+\S+\s+200!?(?:\s|$)/.test(line));
}
