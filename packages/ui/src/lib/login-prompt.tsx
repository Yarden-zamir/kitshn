// The page side of `subscribeLoginPrompt` (op.ts): kept minimal so the `/ask` bundle stays within budget.
import { useEffect, useState } from "react";
import { subscribeLoginPrompt, type PendingLogin } from "./op.ts";

/** The login that requests wait on, or null. */
export function useLoginPrompt(): PendingLogin | null {
  const [prompt, setPrompt] = useState<PendingLogin | null>(null);
  useEffect(() => subscribeLoginPrompt(setPrompt), []);
  return prompt;
}

const TEXT = {
  passkey: {
    ready: "Your passkey confirmation is needed to finish this action.",
    waiting: "Finish confirming your passkey in the window that opened.",
    action: "Confirm passkey",
  },
  session: {
    ready: "Your login session expired. Sign in to finish this action.",
    waiting: "Finish signing in in the window that opened.",
    action: "Sign in",
  },
} as const;

export const loginPromptText = (prompt: PendingLogin) => TEXT[prompt.kind][prompt.status];
export const loginPromptAction = (prompt: PendingLogin) => TEXT[prompt.kind].action;
