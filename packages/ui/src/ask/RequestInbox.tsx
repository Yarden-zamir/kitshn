import { reasonFor } from "./identity.ts";
import type { RequestResponse, RequestView } from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHold } from "../lib/reload.ts";
import { whenVisible } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Gone } from "./Decision.tsx";
import { useAccessForAWhile } from "./AccessForAWhile.tsx";
import { namesOf, RequestPrompt, RequestTitle, useRequestClock, validThrough } from "./RequestPrompt.tsx";
import { RequestText } from "./RequestText.tsx";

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
  /** The person did not start this request: close it if it is open, and sign its login out. Gives what happened, in words. */
  readonly disown: (requestId: string) => Promise<string>;
  readonly reconnect: () => Promise<void>;
  /** The shares that end by themselves. Missing: this host offers none on a request. */
  readonly temporary?: (body: object) => Promise<Record<string, unknown>>;
}

interface Props {
  readonly source: RequestSource;
  readonly opened?: string;
  /** `request`: only the opened one, inside a list of its own. `account`: only who is signed in. */
  readonly only?: "request" | "account" | undefined;
  readonly onClose?: (() => void) | undefined;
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

/** What a person decides on. An answer of somebody else changes nothing about it. */
const readOf = (request: RequestView) =>
  JSON.stringify({ ...request, rows: request.rows.filter((row) => row.actions.length > 0) });

export function RequestInbox({ source, opened, only, onClose, children }: Props) {
  if (!trusted(source)) return <p role="alert">Connect to a verified Kitshn account to review requests.</p>;
  return (
    <Inbox
      key={JSON.stringify([source.origin, source.member, source.installation, opened])}
      source={source}
      {...(opened && { opened })}
      only={only}
      onClose={onClose}
    >
      {children}
    </Inbox>
  );
}

type Snapshot = "loading" | "offline" | "mismatch" | readonly RequestView[];

function Inbox({ source, opened, only, onClose, children }: Props) {
  const [selected, setSelected] = useState(opened);
  /** The request as the person read it. Another version of it takes no answer until they look again. */
  const [seen, see] = useState<string | null>(null);
  /** The screen follows a tap here, so its buttons rest first. */
  const [moved, setMoved] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot>("loading");
  const [notice, setNotice] = useState("");
  /** What the person just did. The request itself says it, together with what happens now. */
  const [did, setDid] = useState("");
  const select = (id: string | undefined) => {
    setSelected(id);
    see(null);
    setMoved(true);
    setNotice("");
    setDid("");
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
  const text = review && readOf(review);
  if (text && seen === null) see(text);
  const others = pending.filter((item) => item.id !== selected);
  const again = useAccessForAWhile(source, source.temporary, review, (done) => {
    setNotice(done);
    see(null);
    setMoved(true);
    refresh();
  });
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
      if (!current || readOf(current) !== readOf(request) || !(Date.now() < validThrough(request))) return;
      attempted = true;
      const result =
        response.action === "verify" ? await source.verify(response) : await source.respond(response);
      if (result === "verified") setNotice("Verified. Look at the request once more, and then answer.");
      else
        setDid(
          { approve: "You approved.", deny: "You denied it.", verify: "Verified.", attest: "Check sent." }[
            response.action
          ],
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
      const message = await source.disown(request.id);
      select(undefined);
      setNotice(message + " If you don't know that login, change your password too.");
    } catch (error) {
      setNotice(
        reasonFor(error, "kitshn did not answer, so this may have worked. The request shows its state."),
      );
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
      {only === "request" ? null : children ? (
        <details
          className="request-account"
          open={account ?? (only !== "account" && quiet && !selected)}
          onToggle={(event) => {
            const { open } = event.currentTarget;
            if (
              event.target === event.currentTarget &&
              open !== (account ?? (only !== "account" && quiet && !selected))
            )
              setAccount(open);
          }}
        >
          <summary>{only === "account" ? "Your passkeys and sign-in" : who}</summary>
          {children}
        </details>
      ) : (
        only !== "account" && <div className="request-account">{who}</div>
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
          {again.page ? (
            again.page
          ) : review ? (
            <RequestPrompt
              below={again.note}
              onMap
              request={review}
              {...(did && { notice: did })}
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
              onClose={onClose ?? (() => select(undefined))}
              onRespond={(response) => answer(review, response)}
              onDisown={() => disown(review)}
            />
          ) : (
            <Gone
              text="This request is over. Somebody answered it, or it was taken back."
              actions={
                next ? (
                  <Button variant="primary" onClick={next.go}>
                    Next ({next.count})
                  </Button>
                ) : (
                  <Button onClick={onClose ?? (() => select(undefined))}>Back to the Inbox</Button>
                )
              }
            />
          )}
        </>
      ) : only === "account" ? null : pending.length ? (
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
                <RequestText value={namesOf(item).caller} /> asks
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
