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

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const site = siteUrl(data.url);
  // A site lives on its own host: open it in a new window and leave the map tab as it is.
  if (site !== null && new URL(site).origin !== self.location.origin) {
    event.waitUntil(self.clients.openWindow(site));
    return;
  }
  const href = site ?? sameOrigin(data.path);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((each) => new URL(each.url).origin === self.location.origin);
      return open
        ? open.navigate(href).then((each) => (each || open).focus())
        : self.clients.openWindow(href);
    }),
  );
});
