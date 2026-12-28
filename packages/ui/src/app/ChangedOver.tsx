// One line, once, after kitshn changed over to the new approvals. This browser remembers which ones it saw last, so only
// somebody who knew the old ones reads it, and nobody is asked anything.
import { useState } from "react";
import { identityEnabled } from "../lib/identity-enabled.ts";
import { Button } from "../primitives/Button.tsx";

export const SEEN_KEY = "kitshn.approvals.seen";
const NEWS = "https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/combined-approvals.md";

const keep = (value: "old" | "new") => {
  try {
    localStorage.setItem(SEEN_KEY, value);
  } catch {
    // Without storage there is no line, because nobody could close it for good.
  }
};
function first(on: boolean): boolean {
  let seen: string | null = null;
  try {
    seen = localStorage.getItem(SEEN_KEY);
  } catch {
    return false;
  }
  if (!on) keep("old");
  else if (seen === null) keep("new");
  return on && seen === "old";
}

export function ChangedOver({ on = identityEnabled() }: { readonly on?: boolean }) {
  const [shown, setShown] = useState(() => first(on));
  if (!shown) return null;
  return (
    <div className="pause-banner changed-over" role="status">
      <span className="pause-banner-text">
        kitshn has changed over to the new approvals. Your shares are the same.
      </span>
      <a className="btn sm" href={NEWS} target="_blank" rel="noreferrer">
        What is new
      </a>
      <Button
        size="sm"
        onClick={() => {
          keep("new");
          setShown(false);
        }}
      >
        Close
      </Button>
    </div>
  );
}
