// The apps that connected themselves with OAuth, in Settings: each person ends their own, and an owner turns it on or
// off (`oauth.list`, `oauth.disconnect`, `oauth.set`).
import type { ConnectedApp, ConnectedApps as Apps, MemberId } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import type { PanelsSource } from "./source.ts";

/** What a person has to confirm first: the switch, or the end of one app. */
type Asked = "switch" | MemberId | null;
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
  // Whoever has no app and cannot turn it on has nothing to see here.
  if (known && !known.enabled && !known.canSwitch && known.apps.length === 0) return null;

  return (
    <section className="ops-group connected-apps" aria-label="Connected apps">
      <div className="settings-row">
        <h3>Connected apps{known && ` · ${known.enabled ? "On" : "Off"}`}</h3>
        {known?.canSwitch && asked !== "switch" && (
          <Button size="sm" disabled={busy} onClick={() => setAsked("switch")}>
            {known.enabled ? "Turn off…" : "Turn on…"}
          </Button>
        )}
      </div>
      <Loaded state={state} what="the connected apps" onRetry={read.reload}>
        {({ enabled, address, waits, apps }: Apps) => (
          <>
            {asked === "switch" && (
              <Sure
                text={
                  enabled
                    ? "Every app stops now and has to connect again later. Its own access stays on the map until its end, and nobody can use it until then. Shares that were approved for others stay."
                    : "Opens six addresses of this kitshn to the internet, so that apps can connect. They show nothing about your kitshn without a connection. People can give an app only what they may share themselves."
                }
                yes={enabled ? "Yes, turn off" : "Yes, turn on"}
                danger={enabled}
                busy={busy}
                onYes={() => void run(() => source.set(!enabled))}
                onNo={() => setAsked(null)}
              />
            )}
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
            {enabled && apps.length === 0 && <p className="muted">No app is connected.</p>}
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
  readonly danger: boolean;
  readonly busy: boolean;
  readonly onYes: () => void;
  readonly onNo: () => void;
}) {
  const { text, yes, danger, busy, onYes, onNo } = props;
  return (
    <>
      <p>{text}</p>
      <div className="ops-row">
        <Button size="sm" variant={danger ? "danger" : "primary"} disabled={busy} onClick={onYes}>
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
          danger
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
