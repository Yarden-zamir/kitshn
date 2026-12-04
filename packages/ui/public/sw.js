// The service worker of kitshn v3 (K-1907). It shows each Web Push and opens its `path` on a tap, such as
// `/ask/<askId>` for a new Ask. It caches nothing: the map sits behind Access, and a cache could show a stale map.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  const message = event.data ? event.data.json() : { title: "kitshn", body: "", tag: "kitshn", path: "/" };
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      icon: "/favicon.svg",
      data: { path: message.path },
    }),
  );
});

/** Only a path of this origin; anything else opens the map. */
const sameOrigin = (path) => {
  const asked = new URL(path || "/", self.location.origin);
  return asked.origin === self.location.origin ? asked.href : new URL("/", self.location.origin).href;
};

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const href = sameOrigin(event.notification.data && event.notification.data.path);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((each) => new URL(each.url).origin === self.location.origin);
      return open
        ? open.navigate(href).then((each) => (each || open).focus())
        : self.clients.openWindow(href);
    }),
  );
});
