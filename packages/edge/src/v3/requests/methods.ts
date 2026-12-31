import { BROWSER_VERIFICATION_METHOD } from "@kitshn/core";

/** How somebody can verify. */
export const methods = {
  access: "access-passkey",
  native: "trusted-device",
  browser: BROWSER_VERIFICATION_METHOD,
} as const;
