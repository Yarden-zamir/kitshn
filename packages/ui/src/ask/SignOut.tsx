import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";

/** Asks once before it signs another login out, and says what ends with it and what goes on. */
export function SignOut({
  label,
  question,
  ahead = false,
  running,
  shared,
  confirm = "Sign it out",
  act,
  onKeep,
}: {
  readonly label: string;
  /** It names the login, because it can be the person's own browser. */
  readonly question: ReactNode;
  /** The request that it is about did something, which stays. */
  readonly ahead?: boolean;
  /** A command of that login did not end yet, or nobody knows. */
  readonly running: boolean;
  /** Both logins use one Cloudflare sign-in. */
  readonly shared: boolean;
  readonly confirm?: string;
  readonly act: () => Promise<void>;
  readonly onKeep: () => void;
}) {
  const [busy, wait] = useState(false);
  // On a phone it opens below the fold.
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    group.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <div role="group" aria-label={label} ref={group}>
      <p>
        {question}
        {" This also closes what it has open, such as a terminal."}
        {ahead && " It does not take back what the request did."}
        {running && " A command that runs goes on. You can stop it in the Jobs of its card."}
        {shared && " This signs you out here too, because both use the same Cloudflare sign-in."}
      </p>
      <div className="request-actions">
        <Button size="sm" disabled={busy} onClick={onKeep}>
          Keep it
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => {
            wait(true);
            void act()
              .catch(() => {})
              .finally(() => wait(false));
          }}
        >
          {confirm}
        </Button>
      </div>
    </div>
  );
}
