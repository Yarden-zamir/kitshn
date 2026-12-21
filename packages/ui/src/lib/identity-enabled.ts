// Only enabled HTML from this installation may start a login. Push paths carry no authority.
export function identityEnabled() {
  return (
    typeof document !== "undefined" &&
    location.protocol === "https:" &&
    document.querySelector('meta[name="kitshn-identity"]')?.getAttribute("content") === "1"
  );
}

let stale = false;
const watchers = new Set<() => void>();

/**
 * Reads the `Kitshn-Identity` header of a refusal: whether the server has identity on. A page whose marker disagrees
 * loaded before an owner changed that, and only a new page matches. Without HTTPS no page ever gets the marker.
 */
export function noteServerIdentity(server: string | null) {
  if (typeof document === "undefined" || location.protocol !== "https:") return;
  if (stale || server !== (identityEnabled() ? "off" : "on")) return;
  stale = true;
  for (const watcher of watchers) watcher();
}
export const pageIsStale = () => stale;
export function watchStalePage(watcher: () => void) {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}
/** For tests: a new page starts fresh. */
export const resetStalePage = () => void (stale = false);
