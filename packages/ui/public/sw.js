// The service worker of kitshn v3 (K-1907). It shows each Web Push and opens its `path` on a tap, such as
// `/ask/<askId>` for a new Ask, or its `url`: the https page of the Active Site that sent it (`/_kitshn/notify`). It caches nothing: the map sits behind Access, and a cache could show a stale map.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  const message = event.data ? event.data.json() : { title: "kitshn", body: "", tag: "kitshn", path: "/" };
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      // Else a phone that still shows the last one replaces it without a sound. It needs a tag.
      renotify: message.renotify === true && Boolean(message.tag),
      icon: "/favicon.svg",
      data: { path: message.path, url: message.url },
    }),
  );
});

/** Only a path of this origin; anything else, or a path that is no URL, opens the map. */
const sameOrigin = (path) => {
  const map = new URL("/", self.location.origin).href;
  try {
    const asked = new URL(path || "/", self.location.origin);
    return asked.origin === self.location.origin ? asked.href : map;
  } catch {
    return map;
  }
};

/** The page of a site push: an https URL only, so a push never opens `javascript:` or plain http; else null. */
const siteUrl = (url) => {
  if (typeof url !== "string") return null;
  try {
    const asked = new URL(url);
    return asked.protocol === "https:" ? asked.href : null;
  } catch {
    return null;
  }
};

/** The pages that answer `ask` (src/lib/open.ts): the map and the Approval page. */
const answers = (page) => {
  const { origin, pathname } = new URL(page.url);
  return origin === self.location.origin && (pathname === "/" || pathname.startsWith("/ask/"));
};
/** First the page of the target itself, then a map, which can show most targets without a load. */
const rank = (page, href) => (page.url === href ? 0 : new URL(page.url).pathname === "/" ? 1 : 2);

/** A browser lets a tap open or show a window only for about a second. */
const ANSWER_MS = 300;

/**
 * Asks a page whether it can show `href`, which changes nothing there. false: it holds unfinished work. null: no
 * answer, such as from a tab that the browser froze.
 */
const ask = (page, href) =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const end = (answer) => {
      clearTimeout(timer);
      port1.close();
      resolve(answer);
    };
    const timer = setTimeout(() => end(null), ANSWER_MS);
    port1.onmessage = (event) => end(event.data === true);
    page.postMessage({ type: "kitshn:open", href, at: Date.now() }, [port2]);
  });

/** Only this page shows `href`. A page that sleeps gets the message once it is on the screen. */
const show = (page, href) => {
  page.postMessage({ type: "kitshn:show", href, at: Date.now() });
  return page.focus();
};

/** Opens `href` where nobody loses work. Only the page knows what it holds, so this never replaces one by itself. */
const open = async (href) => {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const pages = windows.filter(answers).sort((a, b) => rank(a, href) - rank(b, href));
  const until = Date.now() + 2 * ANSWER_MS;
  let silent = null;
  for (const page of pages) {
    if (Date.now() >= until) break;
    const answer = await ask(page, href);
    if (answer) return show(page, href);
    if (answer === null) silent ??= page;
  }
  // In an app on a phone a second window could take the place of a page that sleeps.
  return silent === null ? self.clients.openWindow(href) : show(silent, href);
};

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const site = siteUrl(data.url);
  // A site lives on its own host: open it in a new window and leave the map tab as it is.
  const elsewhere = site !== null && new URL(site).origin !== self.location.origin;
  event.waitUntil(elsewhere ? self.clients.openWindow(site) : open(site ?? sameOrigin(data.path)));
});
