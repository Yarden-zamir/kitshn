// Only enabled HTML from this installation may start a login. Push paths carry no authority.
export function identityEnabled() {
  return (
    typeof document !== "undefined" &&
    location.protocol === "https:" &&
    document.querySelector('meta[name="kitshn-identity"]')?.getAttribute("content") === "1"
  );
}
