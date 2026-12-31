// The Inbox overlay shows the same requests as the page `/ask/<askId>`, and a new one announces itself at the bottom right.
import type { AskId, RequestView } from "@kitshn/core/client";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { reloadView, watchReload } from "../lib/reload.ts";
import { ALSO_ENDS, signInOver } from "../lib/sign-in-over.ts";
import { WebInbox } from "../ask/WebInbox.tsx";
import { loginOver, type IdentityState } from "../ask/use-identity.ts";
import { loginOverText } from "../ask/LoginOver.tsx";
import { RequestInbox } from "../ask/RequestInbox.tsx";
import { askedBy, titleOf, waitsFor } from "../ask/RequestPrompt.tsx";
import { RequestText } from "../ask/RequestText.tsx";
import { Listed } from "../ask/Decision.tsx";
import type { RequestSource } from "../ask/RequestInbox.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";

/** The request that a notification named. */
export interface OpenedAsk {
  readonly id: AskId;
}

export interface InboxPanelProps {
  /** Opens on this request instead of the first one. Another one needs another `key`. */
  readonly opened?: OpenedAsk | null;
  readonly identity?: IdentityState | null;
  /** Requests of the demo, which has no sign-in. */
  readonly source?: RequestSource | undefined;
  readonly onClose: () => void;
}

/** Requests of the demo, which has no sign-in. */
export function useDemoRequests(source: RequestSource | undefined) {
  const [all, set] = useState<readonly RequestView[]>([]);
  useEffect(() => {
    if (!source) return;
    const read = () => void source.load().then(({ requests }) => set(requests));
    read();
    return source.subscribe(read);
  }, [source]);
  const asked = askedBy(source?.member ?? "", all, Date.now());
  const requests = all.filter((item) => item.state === "pending" && !asked.includes(item));
  // One that this person made waits on the map too, where it moves something.
  const mine = all.filter((item) => item.state === "pending" && item.caller === source?.member);
  return { requests, asked, mine };
}

/** All that an open Inbox showed, in that order. */
function useShown<T extends { readonly id: string }>(live: readonly T[]): readonly T[] {
  const shown = useRef<readonly T[]>([]);
  const known = new Set(shown.current.map(({ id }) => id));
  shown.current = [...shown.current, ...live.filter(({ id }) => !known.has(id))].map(
    (item) => live.find(({ id }) => id === item.id) ?? item,
  );
  return shown.current;
}
const DemoRequests = (props: {
  readonly source: RequestSource | undefined;
  readonly standing: readonly RequestView[];
}) =>
  props.source &&
  props.standing.map((item) => (
    <RequestInbox key={item.id} source={props.source!} only="request" opened={item.id} standing={item} />
  ));

/** Everything that waits for this person, each with its own buttons. */
export function InboxPanel({ source, onClose, identity, opened }: InboxPanelProps) {
  const demo = useDemoRequests(identity ? undefined : source);
  const { requests, asked } = identity ?? demo;
  const over = loginOver(identity?.state);
  // An answered one stays where it is, with its result, and a new one comes last. Nothing moves under a finger.
  const standing = useShown(requests);
  // Only what a notification names, or what this person asked, opens alone.
  const [picked, pick] = useState<string | null>(opened?.id ?? null);
  const others = requests.filter((item) => item.id !== picked).length;
  const back = () => pick(null);

  return (
    <OverlayPanel heading="Inbox" className="inbox-overlay" onClose={onClose}>
      <div className={cx("inbox-pane", picked === null && "inbox-list")}>
        {picked === null ? (
          <>
            <Listed value={true}>
              {identity ? (
                standing.length > 0 && !over && <WebInbox connection={identity} standing={standing} />
              ) : (
                <DemoRequests source={source} standing={standing} />
              )}
            </Listed>
            {/* Without an answer of kitshn, this page does not know what waits. */}
            {standing.length === 0 && (identity?.known ?? true) && (
              <p className="muted ask-note">Nothing waits for your answer.</p>
            )}
            {asked.length > 0 && (
              <section className="inbox-asked" aria-label="You asked">
                <span className="label">You asked</span>
                {asked.map((item) => (
                  <Button key={item.id} className="request-pick" onClick={() => pick(item.id)}>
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
              source && <RequestInbox source={source} only="account" />
            )}
          </>
        ) : (
          <>
            {(others > 0 || asked.length > 0) && (
              <Button size="sm" className="inbox-back" onClick={back}>
                ‹ All requests{others > 0 && ` (${others} more)`}
              </Button>
            )}
            {identity ? (
              <WebInbox key={picked} connection={identity} only="request" opened={picked} onClose={back} />
            ) : (
              source && (
                <RequestInbox key={picked} source={source} only="request" opened={picked} onClose={back} />
              )
            )}
          </>
        )}
      </div>
    </OverlayPanel>
  );
}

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
