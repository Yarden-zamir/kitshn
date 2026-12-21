// Only enabled HTML from this installation may start a login. Push paths carry no authority.
export function identityEnabled() {
  return (
    typeof document !== "undefined" &&
    location.protocol === "https:" &&
    document.querySelector('meta[name="kitshn-identity"]')?.getAttribute("content") === "1"
  );
}

/**
 * Whether an owner turned identity on or off after this page loaded, from the `Kitshn-Identity` header of a refusal.
 * Only a new page matches. Its marker then agrees with the server, so a reload never loops.
 */
export const stalePage = (server: string | null) =>
  typeof document !== "undefined" &&
  location.protocol === "https:" &&
  server === (identityEnabled() ? "off" : "on");
