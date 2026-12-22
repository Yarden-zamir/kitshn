import type { RequestResponse, RequestView } from "@kitshn/core/client";
import { useEffect, useRef, useState } from "react";
import { useHold } from "../lib/reload.ts";
import { whenVisible } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { RequestPrompt, RequestText, useRequestClock, validThrough } from "./RequestPrompt.tsx";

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
  /** Complete any device code match and proof exchange here before recording verification.
   * Reject on cancellation or mismatch. Never resolve on a local biometric result alone. */
  readonly verify: (response: RequestResponse) => Promise<void>;
  readonly reconnect: () => Promise<void>;
}

interface Props {
  readonly source: RequestSource;
  readonly opened?: string;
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

export function RequestInbox({ source, opened }: Props) {
  if (!trusted(source)) return <p role="alert">Connect to a verified Kitshn account to review requests.</p>;
  return (
    <Inbox
      key={JSON.stringify([source.origin, source.member, source.installation, opened])}
      source={source}
      {...(opened && { opened })}
    />
  );
}

type Snapshot = "loading" | "offline" | "mismatch" | readonly RequestView[];

function Inbox({ source, opened }: Props) {
  const [selected, select] = useState(opened);
  const [snapshot, setSnapshot] = useState<Snapshot>("loading");
  const [notice, setNotice] = useState("");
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
      if (JSON.stringify(current) !== JSON.stringify(request) || !(Date.now() < validThrough(request))) {
        setNotice("The request changed. Review it again.");
        return;
      }
      attempted = true;
      const result =
        response.action === "verify" ? await source.verify(response) : await source.respond(response);
      setNotice(
        result === "verified"
          ? "Verification recorded. Review the request again before answering."
          : "Response sent.",
      );
    } catch {
      setNotice("Response unconfirmed. Review the latest status before trying again.");
    } finally {
      if (attempted && session === connection.current) refresh();
      setSending(false);
    }
  }

  return (
    <section className="request-inbox" aria-label="Requests">
      <div className="request-account">
        <span className="label">Signed in as</span>
        <strong>
          <RequestText value={source.member} />
        </strong>
        <span className="mono">{source.origin}</span>
      </div>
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
          {review && review.state === "pending" && now < review.expiresAt ? (
            <RequestPrompt
              request={review}
              onClose={() => {
                select(undefined);
                setNotice("");
              }}
              onRespond={(response) => answer(review, response)}
            />
          ) : (
            <>
              <div role="status">
                {review && now >= review.expiresAt && review.state === "pending"
                  ? "Request expired."
                  : "This request is no longer pending for this account."}
              </div>
              <Button onClick={() => select(undefined)}>Back to inbox</Button>
            </>
          )}
        </>
      ) : pending.length ? (
        pending.map((item) => (
          <Button
            key={item.id}
            onClick={() => {
              select(item.id);
              setNotice("");
              refresh();
            }}
          >
            Review <RequestText value={item.op} /> on <RequestText value={item.target} />
          </Button>
        ))
      ) : (
        <p className="muted">No pending requests.</p>
      )}
    </section>
  );
}
