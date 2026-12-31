import { ACCESS_LOGOUT_PATH, LOGOUT_PATH } from "@kitshn/core/active-site";
import { fetchesPage } from "@kitshn/core/paths";
import { escapeHtml } from "@kitshn/core/publish";

/** Marks a page that kitshn wrote itself, so that nobody takes its title or its icon for those of the Site. */
export const VISITOR_PAGE_HEADER = "x-kitshn-page";

interface Step {
  readonly label: string;
  readonly href: string;
}

/** What a page says. It never names an owner, a Room or a card, and gives no reason that a visitor may not know. */
interface VisitorPage {
  readonly kind: string;
  /** The light: a refusal, a wait, or an address with nothing on it. */
  readonly light: "coral" | "warning" | "stone";
  readonly tag: string;
  readonly title: string;
  readonly says: string;
  /** A command that the visitor may run. */
  readonly command?: string;
  /** The visitor's own address. */
  readonly account?: string | null;
  readonly steps: readonly Step[];
}

/** An empty link opens the same address again, with no script. */
const again = (label = "Try again"): Step => ({ label, href: "" });

/** The path of a request, as `next` of a login or a logout (`safeNext`). */
const pathOf = (url: URL) => url.pathname.replace(/^\/+/, "/") + url.search;

/** The Access logout, which comes back to `next` and so to the login of the address. */
export const accessLogout = (origin: string, next: string) =>
  `${ACCESS_LOGOUT_PATH}?returnTo=${encodeURIComponent(origin + next)}`;

/**
 * How a login ends at an address: `site` at `LOGOUT_PATH`, which also drops the passkey cookies; `access` where nothing
 * answers that path for a refused visitor; `none` in the libraries, which have no way back from their login.
 */
type SignOut = "site" | "access" | "none";
const signOut = (url: URL, how: SignOut = "site", next = pathOf(url)): Step[] => {
  const href =
    how === "site" ? `${LOGOUT_PATH}?next=${encodeURIComponent(next)}` : accessLogout(url.origin, next);
  return how === "none" ? [] : [{ label: "Sign in with another account", href }];
};

export const pages = {
  /** `account` null: nobody is signed in, or kitshn does not count the login. `stale`: the browser sent one. */
  private: (
    url: URL,
    account: string | null,
    { how, stale = false }: { how?: SignOut; stale?: boolean } = {},
  ): VisitorPage => ({
    kind: "private",
    light: "coral",
    tag: "Private",
    title: account === null ? "This address is private" : "Your account cannot open this",
    says:
      account === null
        ? "Only an account with access opens it."
        : "This address is private. Only an account with access opens it.",
    account,
    steps:
      account !== null
        ? [...signOut(url, how), again()]
        : stale
          ? [...signOut(url, how).map((step) => ({ ...step, label: "Sign in" })), again()]
          : [again()],
  }),
  /** Everybody reads the same, with access or without, and nobody reads why. */
  notNow: (): VisitorPage => ({
    kind: "not-now",
    light: "coral",
    tag: "Closed",
    title: "This address does not open now",
    says: "Another account does not change that. Try again later.",
    steps: [again()],
  }),
  updating: (): VisitorPage => ({
    kind: "updating",
    light: "warning",
    tag: "Starts again",
    title: "kitshn starts again",
    says: "This takes a few seconds, for example after an update. If you changed something, check whether it is there.",
    steps: [again()],
  }),
  oldLogin: (url: URL, account: string | null, how?: SignOut): VisitorPage => ({
    kind: "old-login",
    light: "warning",
    tag: "Private",
    title: "Please sign in again",
    says: "The access rules of this address are newer than your passkey login.",
    account,
    steps: signOut(url, how).map((step) => ({ ...step, label: "Sign in again" })),
  }),
  passkeyNotReady: (url: URL, next: string, account: string | null): VisitorPage => ({
    kind: "passkey",
    light: "warning",
    tag: "Private",
    title: "Your passkey does not open this yet",
    says: "Passkey sign-in is not ready on this address yet, or this is another account.",
    account,
    steps: [again(), ...signOut(url, "site", next)],
  }),
  unchecked: (says: string): VisitorPage => ({
    kind: "login-unchecked",
    light: "warning",
    tag: "One moment",
    title: "Your login is not checked yet",
    says,
    steps: [again()],
  }),
  /** `how`: for a visitor who may publish to it. */
  empty: (how: string | null): VisitorPage => {
    const [, says, command] = /^([^:]+:) (.+)$/s.exec(how ?? "") ?? [];
    return {
      kind: "empty",
      light: "stone",
      tag: "Empty",
      title: "Nothing here yet",
      says: `No file has arrived yet.${how === null ? "" : ` ${says ?? how}`}`,
      ...(command === undefined ? {} : { command }),
      steps: [again()],
    };
  },
  stopped: (): VisitorPage => ({
    kind: "stopped",
    light: "coral",
    tag: "Stopped",
    title: "Closed for now",
    says: "All public pages of this kitshn are stopped.",
    steps: [again()],
  }),
  moving: (says: string): VisitorPage => ({
    kind: "closed",
    light: "warning",
    tag: "One moment",
    title: "Back in a moment",
    says,
    steps: [again()],
  }),
  broken: (says = "kitshn cannot serve this address now."): VisitorPage => ({
    kind: "broken",
    light: "coral",
    tag: "Problem",
    title: "Not available right now",
    says,
    steps: [again()],
  }),
  offline: (says = "The machine of this address does not answer."): VisitorPage => ({
    kind: "offline",
    light: "warning",
    tag: "Offline",
    title: "The kitchen is closed",
    says,
    steps: [again("Knock again")],
  }),
  updateFirst: (): VisitorPage => ({
    kind: "update-first",
    light: "warning",
    tag: "Update",
    title: "Update to 3.0 first",
    says: "This version does not start here, because this kitshn still approves in the way from before 3.0. It changed none of your data. Run the installer: it brings the version before back, and says what to do first.",
    steps: [{ label: "Open the installer", href: "https://kitshn.com/install/" }, again()],
  }),
  /** The address for apps, when a person opens it. */
  forApps: (): VisitorPage => ({
    kind: "for-apps",
    light: "stone",
    tag: "For apps",
    title: "This address is for apps",
    says: "Add it in an app that speaks MCP. The app then opens a page of kitshn, where you choose what it gets.",
    steps: [{ label: "Open kitshn", href: "/" }],
  }),
  /** An app sent this person here, and it cannot be connected. */
  noConnection: (says: string): VisitorPage => ({
    kind: "no-connection",
    light: "coral",
    tag: "App access",
    title: "This app cannot connect",
    says,
    steps: [{ label: "Open kitshn", href: "/" }],
  }),
  /** `start`: the address has a start page. */
  missing: (start: boolean): VisitorPage => ({
    kind: "missing",
    light: "stone",
    tag: "Not found",
    title: "There is no page here",
    says: "Check the address for a typing mistake.",
    steps: start ? [{ label: "Go to the start page", href: "/" }] : [],
  }),
};

const STYLE = `
:root{color-scheme:light;--canvas:#fbfbf9;--dots:#19191b18;--surface:#fff;--raised:#f4f4f2;--ink:#19191b;--muted:#606066;--border:#19191b;--shadow:#19191b;--focus:#ffd23f99;--coral:#ff7a6b;--warning:#ffad4d;--stone:#c8c8c3;--mono:"JetBrains Mono",ui-monospace,monospace;font:112.5%/1.5 "Bricolage Grotesque",system-ui,-apple-system,sans-serif}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--canvas:#141417;--dots:#ffffff14;--surface:#1e1e23;--raised:#27272e;--ink:#f4f4ef;--muted:#a1a1aa;--border:#3c3c46;--shadow:#070709;--focus:#ffd23f99;--stone:#8b8b94}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:1rem;color:var(--ink);background:radial-gradient(var(--dots) 1.2px,transparent 1.2px) 0 0/18px 18px var(--canvas)}
main{width:min(26rem,100%);padding:clamp(1rem,5vw,1.5rem);background:var(--surface);border:1.5px solid var(--border);border-radius:12px;box-shadow:3px 3px 0 0 var(--shadow)}
header{display:flex;align-items:center;gap:.5rem;font-size:.85rem;font-weight:800;letter-spacing:-.02em}
header svg{width:1.6rem;height:1.6rem}
.tag{display:flex;align-items:center;gap:.35rem;margin-left:auto;padding:.1rem .4rem;font-size:.62rem;letter-spacing:.06em;text-transform:uppercase;background:var(--raised);border:1.5px solid var(--border);border-radius:4px}
.tag i{width:6px;height:6px;border-radius:50%}
h1{margin:1.1rem 0 0;font-size:1.6rem;font-weight:800;line-height:1.1;letter-spacing:-.02em;text-wrap:balance}
p{margin:.6rem 0 0;color:var(--muted);text-wrap:pretty}
.host,.command{font-family:var(--mono);font-size:.75rem;overflow-wrap:anywhere}
.host{margin-top:.5rem}
.command{margin-top:.75rem;padding:.5rem .6rem;color:var(--ink);background:var(--raised);border:1.5px solid var(--border);border-radius:5px;user-select:all}
.command span{white-space:nowrap}
.account{margin-top:.9rem;padding-top:.8rem;border-top:1.5px solid var(--raised);font-size:.85rem}
.account b{color:var(--ink);overflow-wrap:anywhere}
nav{display:flex;flex-wrap:wrap;gap:.6rem;margin-top:1.1rem}
nav a{padding:.45rem .8rem;font-weight:700;color:var(--ink);text-decoration:none;background:var(--surface);border:1.5px solid var(--border);border-radius:5px;box-shadow:2px 2px 0 0 var(--shadow);transition:transform .15s cubic-bezier(.34,1.56,.64,1),box-shadow .15s}
nav a:first-child{color:#19191b;background:#ffd23f}
nav a:hover{transform:translate(-1px,-1px)}
nav a:active{transform:translate(2px,2px);box-shadow:none}
nav a:focus-visible{outline:2px solid var(--ink);outline-offset:2px;box-shadow:0 0 0 5px var(--focus)}
@media(prefers-reduced-motion:reduce){nav a{transition:none}}
`;

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" aria-hidden="true"><rect x="12" y="12" width="112" height="112" rx="22" fill="#000"/><rect x="4" y="4" width="112" height="112" rx="22" fill="#ffe14d" stroke="#000" stroke-width="6"/><g fill="#1a1a1a" transform="translate(17 18) scale(6)"><rect x="6" y="1.2" width="2" height="1.6" rx=".5"/><rect x="2.2" y="3.4" width="9.6" height="1.5" rx=".75"/><rect x="3" y="5.6" width="8" height="6.6" rx="1.6"/><rect x=".8" y="6.8" width="2.4" height="1.4" rx=".7"/><rect x="10.8" y="6.8" width="2.4" height="1.4" rx=".7"/></g></svg>`;

export function visitorHtml(hostname: string, page: VisitorPage): string {
  const steps = page.steps
    .map(({ label, href }) => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`)
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(page.title)} · kitshn</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO)}">
<style>${STYLE}</style></head>
<body><main>
<header>${LOGO}kitshn<span class="tag"><i style="background:var(--${page.light})"></i>${escapeHtml(page.tag)}</span></header>
<h1>${escapeHtml(page.title)}</h1>
<p class="host">${escapeHtml(hostname)}</p>
<p>${escapeHtml(page.says)}</p>
${page.command === undefined ? "" : `<p class="command">${escapeHtml(page.command).replace(/--\w+/g, "<span>$&</span>")}</p>\n`}${page.account ? `<p class="account">Signed in as <b>${escapeHtml(page.account)}</b></p>\n` : ""}${steps && `<nav>${steps}</nav>\n`}</main></body></html>`;
}

/** The headers of a page for a visitor. It loads nothing and runs nothing, and a Site preview may still frame it. */
export const visitorHeaders = (page: VisitorPage) => ({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  [VISITOR_PAGE_HEADER]: page.kind,
});

/** Whether a person opened this address in a browser. A program gets the short text, also if it takes any type. */
export const wantsPage = (method: string | undefined, header: (name: string) => string | null) =>
  (method === "GET" || method === "HEAD") &&
  (fetchesPage(header) ?? (header("accept") ?? "").toLowerCase().includes("text/html"));

/** What else a recipe can set for its own files. A page of kitshn says what is true now, and is no download. */
const OF_FILES = [
  "content-length",
  "content-disposition",
  "expires",
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
];

/** `plain` for a program, and the same status and headers with a page for a person. */
export function forVisitor(request: Request, plain: Response, page: VisitorPage): Response {
  const headers = new Headers(plain.headers);
  headers.append("vary", "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  const init = { status: plain.status, headers };
  if (!wantsPage(request.method, (name) => request.headers.get(name))) return new Response(plain.body, init);
  void plain.body?.cancel();
  for (const name of OF_FILES) headers.delete(name);
  headers.set("cache-control", "no-store");
  for (const [name, value] of Object.entries(visitorHeaders(page))) headers.set(name, value);
  return new Response(
    request.method === "HEAD" ? null : visitorHtml(new URL(request.url).hostname, page),
    init,
  );
}
