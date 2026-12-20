import type { BrowserVerifier } from "./enrollment.ts";

// Keep the WebAuthn runtime out of ordinary requests and inactive installations.
export const browserVerifier: BrowserVerifier = {
  async register(...args) {
    return (await import("./browser-ceremony.ts")).browserVerifier.register(...args);
  },
  async assert(...args) {
    return (await import("./browser-ceremony.ts")).browserVerifier.assert(...args);
  },
};
