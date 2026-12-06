// Base64 for the wires of kitshn: plain base64, and base64url with no padding as JWK and the machine wire use it.
// WebCrypto-era globals only (`btoa`, `atob`), so browsers, workerd, Bun and Node all run it.

export const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
/** Throws on text that is no base64. */
export const unbase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
export const base64url = (data: Uint8Array) =>
  base64(data).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
/** Throws on text that is no base64url. */
export const unbase64url = (text: string) => unbase64(text.replaceAll("-", "+").replaceAll("_", "/"));
