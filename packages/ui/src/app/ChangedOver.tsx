// One line after kitshn changed over to the new approvals by itself. The kernel says for whom and how long
// (`movedFor`), and each browser remembers that somebody closed it.
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";

export const SEEN_KEY = "kitshn.approvals.seen";
const NEWS = "https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/combined-approvals.md";

function closed(at: number): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === String(at);
  } catch {
    return false;
  }
}
function close(at: number): void {
  try {
    localStorage.setItem(SEEN_KEY, String(at));
  } catch {
    // Without storage it comes back with the next load, for four weeks.
  }
}

export function ChangedOver({ at }: { readonly at: number }) {
  const [gone, setGone] = useState(() => closed(at));
  if (gone) return null;
  return (
    <div className="pause-banner changed-over" role="status">
      <span className="pause-banner-text">
        kitshn has changed over to the new approvals. Each share gives what it says, also one that gave
        nothing before. Requests that were still open have ended. Send them again.
      </span>
      <a className="btn sm" href={NEWS} target="_blank" rel="noreferrer">
        What is new
      </a>
      <Button
        size="sm"
        onClick={() => {
          close(at);
          setGone(true);
        }}
      >
        Close
      </Button>
    </div>
  );
}
