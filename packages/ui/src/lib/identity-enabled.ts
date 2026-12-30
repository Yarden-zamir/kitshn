import { isPrivateOrigin } from "@kitshn/core/client";
import { rulesChanged, rulesFit } from "./reload.ts";

// Only enabled HTML from this installation may start a login. Push paths carry no authority.
export function identityEnabled() {
  return (
    typeof document !== "undefined" &&
    isPrivateOrigin(location) &&
    document.querySelector('meta[name="kitshn-identity"]')?.getAttribute("content") === "1"
  );
}

/**
 * Whether the server has identity on, from the `Kitshn-Identity` header of a map or inbox answer. A page whose marker
 * disagrees loaded before kitshn changed over, and only a new page matches.
 * At an address that is not private, no page ever gets the marker. `ok`: a good answer, and the page shows it.
 */
export function noteServerIdentity(server: string | null, ok = false) {
  if (server === null && ok) rulesFit();
  if (server === null || typeof document === "undefined" || !isPrivateOrigin(location)) return;
  if (server === (identityEnabled() ? "off" : "on")) rulesChanged();
  else rulesFit();
}
