import { reasonFor } from "./identity.ts";
import type { RequestResponse, RequestView } from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHold } from "../lib/reload.ts";
import { whenVisible } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Gone } from "./Decision.tsx";
import { RequestPrompt, RequestText, RequestTitle, useRequestClock, validThrough } from "./RequestPrompt.tsx";

interface Account {
  readonly origin: string;
  readonly installation: string;
  readonly member: string;
}

/** Supplied by an authenticated host, never by the notification or URL. All reads bypass caches. */
export interface RequestSource extends Account {
  readonly load: (opened?: string) => Promise<Account & { readonly requests: readonly RequestView[] }>;
  readonly subscribe: (invalidate: () => void) => () => void;
  readonly respond: (response: RequestResponse) => Promise<void | "verified">;
  /** Complete the proof exchange here before recording verification. Reject on cancellation. Never resolve on a local
   * biometric result alone. */
  readonly verify: (response: RequestResponse) => Promise<void>;
  /** The person did not start this request: close it and sign its login out. Gives the name of that login. */
  readonly disown: (requestId: string) => Promise<string>;
  readonly reconnect: () => Promise<void>;
}

interface Props {
  readonly source: RequestSource;
  readonly opened?: string;
  /** The controls of this account. They fold under its name, so an open request keeps the screen. */
  readonly children?: ReactNode;
}

function trusted(source: RequestSource) {
  return (
    source.member.trim() &&
    source.installation.trim() &&
    URL.canParse(source.origin) &&
    new URL(source.origin).protocol === "https:" &&
    new URL(source.origin).origin === source.origin
  );
}

export function RequestInbox({ source, opened, children }: Props) {
  if (!trusted(source)) return <p role="alert">Connect to a verified Kitshn account to review requests.</p>;
  return (
    <Inbox
      key={JSON.stringify([source.origin, source.member, source.installation, opened])}
      source={source}
      {...(opened && { opened })}
    >
      {children}
    </Inbox>
  );
}

type Snapshot = "loading" | "offline" | "mismatch" | readonly RequestView[];

function Inbox({ source, opened, children }: Props) {
  const [selected, setSelected] = useState(opened);
  /** The request as the person read it. Another version of it takes no answer until they look again. */
  const [seen, see] = useState<string | null>(null);
  /** The screen follows a tap here, so its buttons rest first. */
  const [moved, setMoved] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot>("loading");
  const [notice, setNotice] = useState("");
  const select = (id: string | undefined) => {
    setSelected(id);
    see(null);
    setMoved(true);
    setNotice("");
  };
  /** null: the controls of the account show by themselves when no request waits. */
  const [account, setAccount] = useState<boolean | null>(null);
  const [quiet, setQuiet] = useState(false);
  const [sending, setSending] = useState(false);
  // From the press to the last reply, with the passkey sheet between them.
  useHold(sending);
  const generation = useRef(0);
  // Focus can return from a device challenge before its answer reaches the server.
  // Always reread after submission unless this connection has been discarded.
  const connection = useRef(0);
  const now = useRequestClock();

  async function read(token: number, reconnect = false) {
    try {
      if (reconnect) await source.reconnect();
      if (token !== generation.current) return;
      const data = await source.load(opened);
      if (token !== generation.current) return;
      if (
        data.member !== source.member ||
        data.origin !== source.origin ||
        data.installation !== source.installation ||
        data.requests.some((request) => request.installation !== source.installation) ||
        new Set(data.requests.map((request) => request.id)).size !== data.requests.length
      ) {
        setSnapshot("mismatch");
        return;
      }
      setSnapshot(data.requests);
      setQuiet(!data.requests.some((item) => item.state === "pending"));
      return data.requests;
    } catch {
      if (token === generation.current) setSnapshot("offline");
    }
  }

  function refresh(reconnect = false) {
    setSnapshot("loading");
    void read(++generation.current, reconnect);
  }

  useEffect(() => {
    const reload = () => refresh();
    const disconnect = () => {
      connection.current++;
      generation.current++;
      setSnapshot("offline");
    };
    const unseen = whenVisible(reload);
    const unsubscribe = source.subscribe(unseen.run);
    window.addEventListener("focus", reload);
    window.addEventListener("online", unseen.run);
    window.addEventListener("offline", disconnect);
    window.addEventListener("pageshow", reload);
    reload();
    return () => {
      connection.current++;
      generation.current++;
      unsubscribe();
      unseen.cancel();
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", unseen.run);
      window.removeEventListener("offline", disconnect);
      window.removeEventListener("pageshow", reload);
    };
  }, [source, opened]);

  const list = typeof snapshot === "string" ? [] : snapshot;
  const review = list.find((item) => item.id === selected);
  const pending = list.filter((item) => item.state === "pending" && now < item.expiresAt);
  const text = review && JSON.stringify(review);
  if (text && seen === null) see(text);
  const others = pending.filter((item) => item.id !== selected);
  const next = others[0] && { count: others.length, go: () => select(others[0]!.id) };
  const needsRefresh = pending.some((item) => now >= validThrough(item));
  useEffect(() => {
    if (!needsRefresh) return;
    const unseen = whenVisible(() => void read(++generation.current));
    unseen.run();
    return unseen.cancel;
  }, [needsRefresh]);

  async function answer(request: RequestView, response: RequestResponse) {
    const session = connection.current;
    const token = ++generation.current;
    setSending(true);
    let attempted = false;
    setNotice("");
    try {
      const latest = await read(token);
      if (!latest || generation.current !== token) return;
      const current = latest.find((item) => item.id === request.id);
      // The screen shows what is new and takes no answer until they look again.
      if (JSON.stringify(current) !== JSON.stringify(request) || !(Date.now() < validThrough(request)))
        return;
      attempted = true;
      const result =
        response.action === "verify" ? await source.verify(response) : await source.respond(response);
      setNotice(
        result === "verified"
          ? "Verification recorded. Review the request again before answering."
          : "Response sent.",
      );
      // Our own answer changed it, and the notice says so.
      see(null);
      setMoved(true);
    } catch (error) {
      setNotice(reasonFor(error, "Response unconfirmed. Review the latest status before trying again."));
    } finally {
      if (attempted && session === connection.current) refresh();
      setSending(false);
    }
  }

  async function disown(request: RequestView) {
    try {
      const ended = await source.disown(request.id);
      select(undefined);
      setNotice(
        ended +
          " is signed out, and the request is closed. If you don't know that login, change your password too.",
      );
    } catch (error) {
      setNotice(reasonFor(error, "Could not sign that login out. Check your connection and try again."));
    }
    refresh();
  }

  const who = (
    <span className="request-who">
      <span className="muted">Signed in as</span>
      <strong>
        <RequestText value={source.member} />
      </strong>
      <span className="mono">{source.origin}</span>
    </span>
  );
  return (
    <section className="request-inbox" aria-label="Requests">
      {children ? (
        <details
          className="request-account"
          open={account ?? (quiet && !selected)}
          onToggle={(event) => {
            const { open } = event.currentTarget;
            if (event.target === event.currentTarget && open !== (account ?? (quiet && !selected)))
              setAccount(open);
          }}
        >
          <summary>{who}</summary>
          {children}
        </details>
      ) : (
        <div className="request-account">{who}</div>
      )}
      {notice && <div role="status">{notice}</div>}
      {snapshot === "offline" || snapshot === "mismatch" ? (
        <>
          <div role="alert">
            {snapshot === "offline"
              ? "Could not refresh requests."
              : "Account or installation changed. Reconnect to the account above."}
          </div>
          <div className="request-actions">
            {snapshot === "offline" && <Button onClick={() => refresh()}>Retry</Button>}
            <Button onClick={() => refresh(true)}>Reconnect</Button>
          </div>
        </>
      ) : snapshot === "loading" || sending ? (
        <div role="status">{sending ? "Checking your response…" : "Refreshing requests…"}</div>
      ) : selected ? (
        <>
          {review ? (
            <RequestPrompt
              request={review}
              arriving={moved}
              next={next ?? null}
              onLookAgain={
                seen === null || seen === text
                  ? undefined
                  : () => {
                      see(null);
                      setMoved(true);
                    }
              }
              onClose={() => select(undefined)}
              onRespond={(response) => answer(review, response)}
              onDisown={() => disown(review)}
            />
          ) : (
            <Gone
              text="This request is no longer pending for this account."
              actions={
                next ? (
                  <Button variant="primary" onClick={next.go}>
                    Next ({next.count})
                  </Button>
                ) : (
                  <Button onClick={() => select(undefined)}>Back to inbox</Button>
                )
              }
            />
          )}
        </>
      ) : pending.length ? (
        pending.map((item) => (
          <Button
            key={item.id}
            className="request-pick"
            onClick={() => {
              select(item.id);
              refresh();
            }}
          >
            <Portrait id={item.caller} size={30} />
            <span>
              <RequestTitle request={item} />
              <small className="muted">
                <RequestText value={item.caller} /> asks
              </small>
            </span>
          </Button>
        ))
      ) : (
        <p className="muted">No pending requests.</p>
      )}
    </section>
  );
}
