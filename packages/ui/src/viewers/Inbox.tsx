import { SharingReceipts } from "../rooms/MapSharing.tsx";
// The Inbox overlay embeds the same Approval flow as the mobile `/ask/<askId>` route (ApprovalCard, Undo
// window, revoke, the first-deploy review), and the bottom-right toast announces a new Ask on desktop.
import type { AskId, Graph, GraphInput, RequestView } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AskApp } from "../ask/AskApp.tsx";
import { WebInbox } from "../ask/WebInbox.tsx";
import type { IdentityState } from "../ask/use-identity.ts";
import { RequestInbox } from "../ask/RequestInbox.tsx";
import { capital } from "../ask/consequences.ts";
import { askedBy, namesOf, requestWords, waitsFor } from "../ask/RequestPrompt.tsx";
import { RequestText } from "../ask/RequestText.tsx";
import type { AskNav } from "../ask/AskParts.tsx";
import DeployAsk from "../ask/DeployAsk.tsx";
import { wants, type AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Button } from "../primitives/Button.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Toast } from "../primitives/Toast.tsx";

/** The request that a notification named. */
export interface OpenedAsk {
  readonly id: AskId;
  /** Combined approvals keep it. Its address does not say so, so this can come with `read`. */
  readonly account: boolean;
  /** The queue was read after the tap, so a request that is not in it is closed. */
  readonly read: boolean;
}

export interface InboxPanelProps {
  /** Opens on this request instead of the first one. Another one needs another `key`. */
  readonly opened?: OpenedAsk | null;
  readonly identity?: IdentityState | null;
  readonly asks: readonly AskView[];
  readonly source: AskSource;
  /** The map, for the matrix diff of an Ask that moves a card or Folder. */
  readonly graph: Graph;
  /** Whether `graph` is the whole map (`snapshot.admin`). */
  readonly complete: boolean;
  /** The map as the snapshot holds it, for the access diff of a first deploy. */
  readonly graphInput: GraphInput;
  readonly onClose: () => void;
  /** Opens the caller in Who, or the target card or Room on the map, in place of the Inbox. */
  readonly nav?: AskNav;
}

/** Requests of the demo, which has no sign-in. */
function useDemoRequests(source: AskSource["requests"]) {
  const [all, set] = useState<readonly RequestView[]>([]);
  useEffect(() => {
    if (!source) return;
    const read = () => void source.load().then(({ requests }) => set(requests));
    read();
    return source.subscribe(read);
  }, [source]);
  const asked = askedBy(source?.member ?? "", all, Date.now());
  const requests = all.filter((item) => item.state === "pending" && !asked.includes(item));
  return { requests, asked };
}

/** One list of everything that waits for this person, whichever way it is approved. */
export function InboxPanel({ asks, source, graph, onClose, identity, nav, opened }: InboxPanelProps) {
  // Link only what this viewer's map holds; the Worker names callers and targets from the whole graph.
  const links: AskNav | undefined = nav && {
    ...nav,
    hasMember: (id) => graph.members.has(id),
    hasCard: (id) => graph.cards.has(id),
    hasRoom: (id) => graph.rooms.has(id),
  };
  const demo = useDemoRequests(identity ? undefined : source.requests);
  const { requests, asked } = identity ?? demo;
  const waiting = asks.filter((ask) => ask.state.status === "pending");
  const items = [
    ...waiting.map((ask) => ({
      id: ask.id as string,
      account: false,
      by: ask.caller.id as string,
      name: ask.caller.name,
      title: capital(wants(ask)),
      until: ask.expiresAt,
    })),
    ...requests.map((item) => ({
      id: item.id,
      account: true,
      by: item.caller,
      name: namesOf(item).caller,
      title: `${requestWords(item)} ${namesOf(item).target}`,
      until: item.expiresAt,
    })),
  ].sort((a, b) => b.until - a.until);
  // One request opens by itself. One that arrives later never slides under a finger: it only joins the list.
  const [picked, pick] = useState<{ readonly id: string; readonly account: boolean } | null>(
    () => opened ?? (items.length === 1 ? items[0]! : null),
  );
  const account = picked?.account || (picked?.id === opened?.id && opened?.account);
  const others = items.filter((item) => item.id !== picked?.id).length;
  const reading =
    picked !== null && !account && opened?.read === false && !asks.some((ask) => ask.id === picked.id);
  const back = () => pick(null);

  return (
    <OverlayPanel heading="Inbox" className="inbox-overlay" onClose={onClose}>
      <div className="inbox-pane">
        <SharingReceipts />
        {picked === null ? (
          <>
            {items.map((item) => (
              <Button key={item.id} className="request-pick" onClick={() => pick(item)}>
                <Portrait id={item.by} size={30} />
                <span>
                  <RequestText value={item.title} />
                  <small className="muted">
                    <RequestText value={item.name} /> asks
                  </small>
                </span>
              </Button>
            ))}
            {items.length === 0 && <p className="muted ask-note">Nothing waits for your answer.</p>}
            {asked.length > 0 && (
              <section className="inbox-asked" aria-label="You asked">
                <span className="label">You asked</span>
                {asked.map((item) => (
                  <Button
                    key={item.id}
                    className="request-pick"
                    onClick={() => pick({ id: item.id, account: true })}
                  >
                    <span>
                      <RequestText value={`${requestWords(item)} ${namesOf(item).target}`} />
                      <small className="muted">
                        <RequestText value={waitsFor(item)} />
                      </small>
                    </span>
                  </Button>
                ))}
              </section>
            )}
            {identity ? (
              <WebInbox connection={identity} only="account" />
            ) : (
              source.requests && <RequestInbox source={source.requests} only="account" />
            )}
          </>
        ) : (
          <>
            {others > 0 && (
              <Button size="sm" className="inbox-back" onClick={back}>
                ‹ All requests ({others} more)
              </Button>
            )}
            {account ? (
              identity ? (
                <WebInbox
                  key={picked.id}
                  connection={identity}
                  only="request"
                  opened={picked.id}
                  onClose={back}
                />
              ) : (
                source.requests && (
                  <RequestInbox
                    key={picked.id}
                    source={source.requests}
                    only="request"
                    opened={picked.id}
                    onClose={back}
                  />
                )
              )
            ) : reading ? (
              <p className="ask-note">Loading the request…</p>
            ) : (
              <AskApp
                key={picked.id}
                askId={picked.id as AskId}
                source={source}
                embedded={asks}
                nav={links}
                // The same Room, Wires, access diff and env review as `/ask/<askId>`.
                deployOf={(props) => <DeployAsk {...props} />}
              />
            )}
          </>
        )}
      </div>
    </OverlayPanel>
  );
}

export const askLine = (ask: AskView) => `${ask.caller.name} wants to ${wants(ask)}`;

export function AskToast({
  ask,
  onOpen,
  onDismiss,
}: {
  readonly ask?: AskView;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  return createPortal(
    <div className="ask-toasts" aria-live="polite">
      <Toast action={{ label: "Review", onClick: onOpen }} onDismiss={onDismiss}>
        {ask ? (
          <>
            <span className="label">New request</span> {askLine(ask)}
          </>
        ) : (
          "A request needs your review."
        )}
      </Toast>
    </div>,
    document.body,
  );
}
