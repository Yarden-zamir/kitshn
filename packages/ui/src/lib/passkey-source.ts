// The passkey login of the page, for a click that needs one.
import { preparePasskeyOnClick, probePasskeySession } from "../lib/op.ts";

export interface PasskeySource {
  /** Checks the passkey login in the background, before a click on something that needs it. */
  readonly probePasskey?: () => void;
  /** On the stack of a click: opens the passkey login popup when the check saw none, else null (`op.ts`). */
  readonly preparePasskey?: () => Promise<void> | null;
}

export const httpPasskey: PasskeySource = {
  probePasskey: () => void probePasskeySession(),
  preparePasskey: preparePasskeyOnClick,
};
