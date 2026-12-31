// The Inbox overlay embeds the same Approval flow as the mobile `/ask/<askId>` route (ApprovalCard, Undo
// window, revoke, the first-deploy review), and the bottom-right toast announces a new Ask on desktop.
import type { AskId, Graph, GraphInput, RequestView } from "@kitshn/core/client";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { reloadView, watchReload } from "../lib/reload.ts";
import { ALSO_ENDS, signInOver } from "../lib/sign-in-over.ts";
import { AskApp } from "../ask/AskApp.tsx";
import { WebInbox } from "../ask/WebInbox.tsx";
import { loginOver, type IdentityState } from "../ask/use-identity.ts";
import { loginOverText } from "../ask/LoginOver.tsx";
import { RequestInbox } from "../ask/RequestInbox.tsx";
import { askedBy, titleOf, waitsFor } from "../ask/RequestPrompt.tsx";
import { RequestText } from "../ask/RequestText.tsx";
import type { AskNav } from "../ask/AskParts.tsx";
import { Listed } from "../ask/Decision.tsx";
import DeployAsk from "../ask/DeployAsk.tsx";
import { wants, type AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";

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

/** All that an open Inbox showed, in that order. `all`: where an item that waits no more still says how it ended. */
function useShown<T extends { readonly id: string }>(
  live: readonly T[],
  all: readonly T[] = live,
): readonly T[] {
  const shown = useRef<readonly T[]>([]);
  const known = new Set(shown.current.map(({ id }) => id));
  shown.current = [...shown.current, ...live.filter(({ id }) => !known.has(id))].map(
    (item) => all.find(({ id }) => id === item.id) ?? item,
  );
  return shown.current;
}
const DemoRequests = (props: {
  readonly source: AskSource["requests"];
  readonly standing: readonly RequestView[];
}) =>
  props.source &&
  props.standing.map((item) => (
    <RequestInbox key={item.id} source={props.source!} only="request" opened={item.id} standing={item} />
  ));

/** Everything that waits for this person, whichever way it is approved, each with its own buttons. */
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
  const over = loginOver(identity?.state);
  const waiting = asks.filter((ask) => ask.state.status === "pending");
  // An answered one stays where it is, with its result, and a new one comes last. Nothing moves under a finger.
  const kept = useShown(waiting, asks);
  const standing = useShown(requests);
  // Only what a notification names, or what this person asked, opens alone.
  const [picked, pick] = useState<{ readonly id: string; readonly account: boolean } | null>(opened ?? null);
  const account = picked?.account || (picked?.id === opened?.id && opened?.account);
  const others = [...waiting, ...requests].filter((item) => item.id !== picked?.id).length;
  const reading =
    picked !== null && !account && opened?.read === false && !asks.some((ask) => ask.id === picked.id);
  const back = () => pick(null);

  return (
    <OverlayPanel heading="Inbox" className="inbox-overlay" onClose={onClose}>
      <div className={cx("inbox-pane", picked === null && "inbox-list")}>
        {picked === null ? (
          <>
            <Listed value={true}>
              {kept.map((ask) => (
                <AskApp
                  key={ask.id}
                  askId={ask.id}
                  source={source}
                  embedded={[ask]}
                  arriving
                  nav={links}
                  deployOf={(props) => <DeployAsk {...props} />}
                />
              ))}
              {identity ? (
                standing.length > 0 && !over && <WebInbox connection={identity} standing={standing} />
              ) : (
                <DemoRequests source={source.requests} standing={standing} />
              )}
            </Listed>
            {/* Without an answer of kitshn, this page does not know what waits. */}
            {kept.length + standing.length === 0 && (identity?.known ?? true) && (
              <p className="muted ask-note">Nothing waits for your answer.</p>
            )}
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
                      <RequestText value={titleOf(item)} />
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
            {(others > 0 || asked.length > 0) && (
              <Button size="sm" className="inbox-back" onClick={back}>
                ‹ All requests{others > 0 && ` (${others} more)`}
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

/** What became of an answered request stays this long, and less if another one waits. */
const RESULT_MS = 6_000;
const NEXT_MS = 1_500;
/** New requests show their decision right where they announce themselves, one after the other in the same place. */
export function RequestArrived({ identity }: { readonly identity: IdentityState }) {
  const { fresh, requests } = identity;
  /** Those that came since the last time that nothing was here, in that order. */
  const [came, setCame] = useState<readonly RequestView[]>([]);
  const [at, go] = useState(0);
  const added = fresh.filter(({ id }) => !came.some((item) => item.id === id));
  if (added.length > 0) setCame([...came, ...added]);
  const shown = came[at];
  const waits = (item: RequestView) => requests.some(({ id }) => id === item.id);
  /** Somebody else can answer one of them before its turn. */
  const next = came.findIndex((item, index) => index > at && waits(item));
  const over = identity.known && shown !== undefined && !waits(shown);
  const close = () => {
    identity.dismiss();
    setCame([]);
    go(0);
  };
  const leave = useEffectEvent(() => (next < 0 ? close() : go(next)));
  useEffect(() => {
    if (!over) return;
    const timer = setTimeout(leave, next < 0 ? RESULT_MS : NEXT_MS);
    return () => clearTimeout(timer);
  }, [over, shown?.id, next < 0]);
  if (!shown) return null;
  return (
    <ToastRegion>
      <div className="ask-toasts">
        <section className="ask-arrived inbox-list" aria-label="New request">
          <span className="ask-arrived-end">
            {came.length > 1 && (
              <span className="muted">
                {at + 1} of {came.length}
              </span>
            )}
            <Button size="sm" icon aria-label="Dismiss" onClick={close}>
              ✕
            </Button>
          </span>
          <Listed value={true}>
            <WebInbox key={shown.id} connection={identity} standing={[shown]} />
          </Listed>
        </section>
      </div>
    </ToastRegion>
  );
}

/** The map stands as before, so it says that no request comes to this page any more. */
export function LoginOverToast({ identity }: { readonly identity: IdentityState }) {
  const [closed, close] = useState(false);
  // The prompt of the page says it too, with the same button.
  const { reason } = useSyncExternalStore(watchReload, reloadView);
  if (closed || reason === "login") return null;
  return (
    <ToastRegion>
      <Toast
        action={{ label: "Sign in", onClick: () => void identity.signIn() }}
        onDismiss={() => close(true)}
      >
        {loginOverText(identity.state)} {signInOver() === "leave" && ALSO_ENDS}
      </Toast>
    </ToastRegion>
  );
}

export function AskToast({
  ask,
  onOpen,
  onDismiss,
}: {
  readonly ask: AskView;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  return (
    <ToastRegion>
      <div className="ask-toasts">
        <Toast action={{ label: "Review", onClick: onOpen }} onDismiss={onDismiss}>
          <span className="label">New request</span> {askLine(ask)}
        </Toast>
      </div>
    </ToastRegion>
  );
}
