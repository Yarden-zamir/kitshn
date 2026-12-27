// The apps that connected themselves with OAuth, in Settings: each person ends their own, and an owner can turn all of it
// off (`oauth.list`, `oauth.disconnect`, `oauth.set`).
import type { ConnectedApp, ConnectedApps as Apps, MemberId } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import type { PanelsSource } from "./source.ts";

/** What a person has to confirm first: the end of all apps, or of one. */
type Asked = "off" | MemberId | null;
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function ConnectedApps(props: {
  readonly source: PanelsSource["apps"];
  /** Opens a Member in Who; null when the viewer does not see it there. */
  readonly openMember?: ((memberId: MemberId) => (() => void) | null) | undefined;
}) {
  const { source, openMember } = props;
  const read = useLoad(source.list);
  const [asked, setAsked] = useState<Asked>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
      setAsked(null);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
      read.reload();
    }
  };
  const { state } = read;
  const known = state.status === "ready" ? state.data : null;
  // Without an address, whoever has no app and is no owner has nothing to see here.
  if (known && known.address === null && !known.canSwitch && known.apps.length === 0) return null;

  return (
    <section className="ops-group connected-apps" aria-label="Connected apps">
      <h3>Connected apps</h3>
      <Loaded state={state} what="the connected apps" onRetry={read.reload}>
        {({ enabled, canSwitch, address, waits, apps }: Apps) => (
          <>
            {address !== null && (
              <>
                <p className="muted">
                  Give this address to an app that speaks MCP. It then opens a page of kitshn, where you
                  choose what it gets.
                </p>
                <div className="settings-row">
                  <span className="mono">{address}</span>
                  <CopyButton text={address} label="Copy the address for apps" />
                </div>
              </>
            )}
            {waits !== null && (
              <p className="panel-note" role="status">
                {waits}
              </p>
            )}
            {apps.length > 0 && (
              <ul className="ops-list" aria-label="Connected apps">
                {apps.map((app) => (
                  <AppRow
                    key={app.memberId}
                    app={app}
                    busy={busy}
                    asked={asked === app.memberId}
                    open={openMember?.(app.memberId) ?? null}
                    onAsk={setAsked}
                    onDisconnect={() => void run(() => source.disconnect(app.memberId))}
                  />
                ))}
              </ul>
            )}
            {canSwitch && asked !== "off" && (
              <div className="settings-row">
                <span className="muted">{enabled ? "On" : "Off. No app can connect."}</span>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => (enabled ? setAsked("off") : void run(() => source.set(true)))}
                >
                  {enabled ? "Turn off…" : "Turn on"}
                </Button>
              </div>
            )}
            {asked === "off" && (
              <Sure
                text="Every app stops now and has to connect again later. Shares that were approved for others stay."
                yes="Yes, turn off"
                busy={busy}
                onYes={() => void run(() => source.set(false))}
                onNo={() => setAsked(null)}
              />
            )}
          </>
        )}
      </Loaded>
      {problem !== null && (
        <p className="panel-note" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

function Sure(props: {
  readonly text: string;
  readonly yes: string;
  readonly busy: boolean;
  readonly onYes: () => void;
  readonly onNo: () => void;
}) {
  const { text, yes, busy, onYes, onNo } = props;
  return (
    <>
      <p>{text}</p>
      <div className="ops-row">
        <Button size="sm" variant="danger" disabled={busy} onClick={onYes}>
          {yes}
        </Button>
        <Button size="sm" disabled={busy} onClick={onNo}>
          Cancel
        </Button>
      </div>
    </>
  );
}

const count = (n: number, one: string) => (n === 0 ? [] : [`${n} ${one}${n === 1 ? "" : "s"}`]);

function AppRow(props: {
  readonly app: ConnectedApp;
  readonly busy: boolean;
  readonly asked: boolean;
  readonly open: (() => void) | null;
  readonly onAsk: (asked: Asked) => void;
  readonly onDisconnect: () => void;
}) {
  const { app, busy, asked, open, onAsk, onDisconnect } = props;
  const { memberId, name, host, connectedBy, cards, rooms, since, endsAt, lastUsedAt, ended } = app;
  const verb = ended === null ? "Disconnect" : "Remove";
  const holds = [...count(cards, "card"), ...count(rooms, "Room")].join(", ") || "no card";
  return (
    <li className="ops-item ops-item-wide connected-app" aria-label={name}>
      <div className="settings-row">
        <div className="ops-item-main">
          <strong>{name}</strong>
          <span className="muted ops-meta">
            {ended !== null && <Tag tone="warning">Signed out</Tag>} {host ?? "This computer"} · by{" "}
            {connectedBy} · {holds}
            {ended === null && ` · until ${day(endsAt)}`}
          </span>
        </div>
        {!asked && (
          <Button size="sm" aria-label={`${verb} ${name}`} disabled={busy} onClick={() => onAsk(memberId)}>
            {verb}…
          </Button>
        )}
      </div>
      {asked && (
        <Sure
          text={
            ended === null
              ? "It stops now, and its own access goes. Shares that were approved for others stay."
              : "Its own access goes. Shares that were approved for others stay."
          }
          yes={`Yes, ${verb.toLowerCase()}`}
          busy={busy}
          onYes={onDisconnect}
          onNo={() => onAsk(null)}
        />
      )}
      <details>
        <summary>Details</summary>
        <ul className="muted">
          {ended !== null && <li>{ended}</li>}
          <li>Connected on {when(since)}.</li>
          <li>
            {lastUsedAt === null ? "It made no call yet." : `Its last call was on ${when(lastUsedAt)}.`}
          </li>
          {open !== null && (
            <li>
              <button type="button" className="ask-entity-link" onClick={open}>
                See in Who what it may do
              </button>
            </li>
          )}
        </ul>
      </details>
    </li>
  );
}
