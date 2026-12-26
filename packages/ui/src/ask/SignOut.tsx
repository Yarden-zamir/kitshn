import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RequestView } from "@kitshn/core/client";
import { RequestText } from "./RequestText.tsx";
import "./request.css";
import { Button } from "../primitives/Button.tsx";

/** Asks once before it signs another login out, and says what ends with it and what goes on. */
export function SignOut({
  label,
  question,
  ahead = false,
  running,
  ports,
  apps = [],
  sites,
  onMap = false,
  shared,
  also = [],
  nothing = false,
  note,
  confirm = "Sign it out",
  act,
  onKeep,
}: {
  readonly label: string;
  /** It names the login, because it can be the person's own browser. */
  readonly question: ReactNode;
  /** The request that it is about did something, which stays. */
  readonly ahead?: boolean;
  /** The command that it is about did not end yet. */
  readonly running: boolean;
  /** What stays open, because no message closes it. */
  readonly ports: NonNullable<NonNullable<RequestView["login"]>["ports"]>;
  /** The names of the apps that lose their access. */
  readonly apps?: readonly string[] | undefined;
  /** A Site asks this person to sign in. kitshn does not know whether that login did. */
  readonly sites: boolean;
  /** Whether the map is at the address of this page. */
  readonly onMap?: boolean;
  /** Both logins use one Cloudflare sign-in. */
  readonly shared: boolean;
  /** The names of other logins that end too. */
  readonly also?: readonly string[];
  /** No login ends, or an older kitshn does not say what does, so there is nothing to list. */
  readonly nothing?: boolean;
  /** Right above the buttons, where the person looks after they pressed one. */
  readonly note?: string | undefined;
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
      <p>{question}</p>
      {!nothing && (
        <ul className="request-ends">
          {also.map((name, n) => (
            <li key={n}>
              <RequestText value={name} /> is signed out too.
            </li>
          ))}
          <li>
            This also closes what it has open, such as a terminal. Also what kitshn cannot match to a login.
          </li>
          <li>
            A terminal that it joined closes too, also one of yours. Yours closes too if it runs on a request
            that this login sent.
          </li>
          <li>The open requests of that login close too, and those that kitshn cannot match to a login.</li>
          {apps.map((name, n) => (
            <li key={"app" + n}>
              The app <RequestText value={name} /> is disconnected. To use it again, connect it from the app.
            </li>
          ))}
          <li>
            A command that runs by itself goes on.
            {running && " You can stop this one in the Jobs of its card."}
          </li>
          {ports.map(({ name, card, ip, until }) => (
            <li key={card + ip}>
              {onMap ? (
                <a href={"/#card/" + encodeURIComponent(card)}>
                  <RequestText value={name} />
                </a>
              ) : (
                <RequestText value={name} />
              )}
              {until === null
                ? " stays open at its address until somebody stops it."
                : ` stays open for ${ip} until ${new Date(until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}, because its machine cannot close that before.`}
            </li>
          ))}
          {sites && <li>If that login signed in to a Site, it stays signed in there.</li>}
          {ahead && <li>This does not take back what the request did.</li>}
          {shared && <li>This signs you out here too, because both use the same Cloudflare sign-in.</li>}
        </ul>
      )}
      {note !== undefined && (
        <p role="status">
          <strong>{note}</strong>
        </p>
      )}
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
