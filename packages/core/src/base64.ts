// Base64 for the wires of kitshn: plain base64, and base64url with no padding as JWK and the machine wire use it.
// WebCrypto-era globals only (`btoa`, `atob`), so browsers, workerd, Bun and Node all run it.

export function base64(data: Uint8Array) {
  // Stay below the argument limit of fromCharCode even for a full 100 KiB icon.
  let binary = "";
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(binary);
}
/** Throws on text that is no base64. */
export const unbase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
export const base64url = (data: Uint8Array) =>
  base64(data).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
/** Throws on text that is no base64url. */
export const unbase64url = (text: string) => unbase64(text.replaceAll("-", "+").replaceAll("_", "/"));
