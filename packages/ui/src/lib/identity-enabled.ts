import { rulesChanged, rulesFit } from "./reload.ts";

// Only enabled HTML from this installation may start a login. Push paths carry no authority.
export function identityEnabled() {
  return (
    typeof document !== "undefined" &&
    location.protocol === "https:" &&
    document.querySelector('meta[name="kitshn-identity"]')?.getAttribute("content") === "1"
  );
}

/**
 * Whether the server has identity on, from the `Kitshn-Identity` header of a map or inbox answer or from
 * `identity.status`. A page whose marker disagrees loaded before an owner changed that, and only a new page matches.
 * Without HTTPS no page ever gets the marker. `ok`: the answer was good, so the page shows something now.
 */
export function noteServerIdentity(server: string | null, ok = false) {
  if (server === null && ok) rulesFit();
  if (server === null || typeof document === "undefined" || location.protocol !== "https:") return;
  if (server === (identityEnabled() ? "off" : "on")) rulesChanged();
  else rulesFit();
}
