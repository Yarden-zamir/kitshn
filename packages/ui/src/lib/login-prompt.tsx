// The page side of `subscribeLoginPrompt` (op.ts): a request that hit an Access redirect waits here until the user
// clicks, so the login popup opens on the stack of that click and the browser never blocks it.
import { type Ref, useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { AUTH_CHANNEL, PASSKEY_CHANNEL, subscribeLoginPrompt, type PendingLogin } from "./op.ts";

/** The login that requests wait on, or null. */
export function useLoginPrompt(): PendingLogin | null {
  const [prompt, setPrompt] = useState<PendingLogin | null>(null);
  useEffect(() => subscribeLoginPrompt(setPrompt), []);
  return prompt;
}

const LOGIN_TEXT = {
  passkey: {
    ready: "Your passkey confirmation is needed to finish this action.",
    waiting: "Finish confirming your passkey in the window that opened.",
    action: "Confirm passkey",
    link: "Open passkey page",
    target: PASSKEY_CHANNEL,
  },
  session: {
    ready: "Your login session expired.",
    waiting: "Finish signing in in the window that opened.",
    action: "Sign in",
    link: "Open sign-in page",
    target: AUTH_CHANNEL,
  },
} as const;

/** The text of a prompt. */
export const loginPromptText = (prompt: PendingLogin) => LOGIN_TEXT[prompt.kind][prompt.status];

/**
 * The button that opens the popup, or, while the popup is open, a link to the start page for a popup that went
 * behind or closed.
 */
export function LoginPromptAction({
  prompt,
  size = "md",
  buttonRef,
}: {
  readonly prompt: PendingLogin;
  readonly size?: "md" | "sm";
  readonly buttonRef?: Ref<HTMLButtonElement>;
}) {
  const text = LOGIN_TEXT[prompt.kind];
  if (prompt.status === "ready")
    return (
      <Button ref={buttonRef} size={size} variant="primary" onClick={prompt.open}>
        {text.action}
      </Button>
    );
  return (
    <a
      className={size === "sm" ? "btn sm" : "btn"}
      href={`${prompt.startPath}?popup=1`}
      target={text.target}
      rel="noopener noreferrer"
    >
      {text.link}
    </a>
  );
}

/** The prompt as a toast, for a `ToastRegion`. It takes no focus, so a background request never steals it. */
export function LoginToast({ prompt }: { readonly prompt: PendingLogin }) {
  return (
    <div className="toast">
      <span>{loginPromptText(prompt)}</span>
      <LoginPromptAction prompt={prompt} size="sm" />
      <Button size="sm" onClick={prompt.cancel}>
        Cancel
      </Button>
    </div>
  );
}
