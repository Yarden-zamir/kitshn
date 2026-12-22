// Where the viewer left the app: the view of the map (rooms/map-place.ts) and the open panel (app/App.tsx). A reload
// reads the place of its own tab, a new tab the last place of this browser. Ids in it can be stale: each reader checks
// them against the map.

/** The demo maps share the origin of a real one, so each keeps a place of its own. */
const keyOf = (name: string) =>
  `kitshn.ui.place.${name}${new URLSearchParams(window.location.search).get("demo") ?? ""}`;

export function readPlace(name: string): Readonly<Record<string, unknown>> {
  try {
    const key = keyOf(name);
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? localStorage.getItem(key) ?? "null");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    // Blocked storage or a bad value: the app opens as on a first visit.
    return {};
  }
}

export function writePlace(name: string, place: object): void {
  try {
    const value = JSON.stringify(place);
    sessionStorage.setItem(keyOf(name), value);
    localStorage.setItem(keyOf(name), value);
  } catch {
    // Blocked storage forgets the place.
  }
}
