import { NotSent, reasonFor } from "./identity.ts";
import { isPrivateOrigin, type RequestResponse, type RequestView } from "@kitshn/core/client";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useHold } from "../lib/reload.ts";
import { whenVisible } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { Gone } from "./Decision.tsx";
import { type ForAWhile, useAccessForAWhile } from "./AccessForAWhile.tsx";
import {
  namesOf,
  readOf,
  RequestPrompt,
  RequestTitle,
  useRequestClock,
  validThrough,
  YOU_APPROVED,
} from "./RequestPrompt.tsx";
import { RequestText } from "./RequestText.tsx";

interface Account {
  readonly origin: string;
  readonly installation: string;
  readonly member: string;
}

/** Supplied by an authenticated host, never by the notification or URL. All reads bypass caches. */
export interface RequestSource extends Account {
  /** How the person knows their account. Missing: the Member says it. */
  readonly email?: string;
  readonly load: (opened?: string) => Promise<Account & { readonly requests: readonly RequestView[] }>;
  readonly subscribe: (invalidate: () => void) => () => void;
  /** This request is on screen, so its answer can come at any moment. */
  readonly shows?: (requestId: string) => void;
  readonly respond: (response: RequestResponse) => Promise<void>;
  /** Complete the proof exchange here before recording verification. Reject on cancellation. Never resolve on a local
   * biometric result alone. */
  readonly verify: (response: RequestResponse) => Promise<void>;
  /** The person did not start this request: close it if it is open, and sign its login out. Gives what happened, in words. */
  readonly disown: (requestId: string) => Promise<string>;
  /** Ends a request of this person that did not run yet, with every approval so far. */
  readonly takeBack: (requestId: string) => Promise<void>;
  readonly reconnect: () => Promise<void>;
  /** Missing: this host offers no share on a request. */
  readonly forAWhile?: ForAWhile;
}

interface Props {
  readonly source: RequestSource;
  readonly opened?: string;
  /** The opened one, as somebody read it already. It stands in a list: it is there at once, and stays with what became of it. */
  readonly standing?: RequestView | undefined;
  /** `request`: only the opened one, inside a list of its own. `account`: only who is signed in. */
  readonly only?: "request" | "account" | undefined;
  readonly onClose?: (() => void) | undefined;
  /** This is a page of its own: where it goes once nothing waits any more. */
  readonly onEmpty?: (() => void) | undefined;
  /** The controls of this account. They fold under its name, so an open request keeps the screen. */
  readonly children?: ReactNode;
}

function trusted(source: RequestSource) {
  return (
    source.member.trim() &&
    source.installation.trim() &&
    URL.canParse(source.origin) &&
    isPrivateOrigin(new URL(source.origin)) &&
    new URL(source.origin).origin === source.origin
  );
}

export function RequestInbox({ source, opened, only, onClose, onEmpty, standing, children }: Props) {
  if (!trusted(source)) return <p role="alert">Connect to a verified Kitshn account to review requests.</p>;
  return (
    <Inbox
      key={JSON.stringify([source.origin, source.member, source.installation, opened])}
      source={source}
      {...(opened && { opened })}
      only={only}
      onClose={onClose}
      onEmpty={onEmpty}
      standing={standing}
    >
      {children}
    </Inbox>
  );
}

/** Whether it was on screen. In a long list, the ones below need nothing more before that. */
function useLooked(frame: RefObject<HTMLElement | null>, from: boolean) {
  const [looked, setLooked] = useState(from);
  useEffect(() => {
    if (looked) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setLooked(true);
    });
    observer.observe(frame.current!);
    return () => observer.disconnect();
  }, [looked]);
  return looked;
}

/** Whether kitshn can still say something new about it, such as how its command ended. */
const goesOn = ({ state, ran, run, code }: RequestView) =>
  state === "pending" ||
  state === "ready" ||
  code === "open" ||
  (ran !== undefined && ["waits", "starts", "runs"].includes(ran)) ||
  (run !== undefined && ["waits", "starts", "retries"].includes(run.state));

/** An answer that lacks the opened request counts only if one after this time lacks it too. */
export const SECOND_LOOK_MS = 1_500;
type Status = "loading" | "offline" | "mismatch" | "read";

function Inbox({ source, opened, only, onClose, onEmpty, standing, children }: Props) {
  const [selected, setSelected] = useState(opened);
  /** The request as the person read it. Another version of it takes no answer until they look again. */
  const [seen, see] = useState<string | null>(null);
  /** The screen follows a tap here, or came by itself, so its buttons rest first. */
  const [moved, setMoved] = useState(standing !== undefined);
  const [status, setStatus] = useState<Status>(standing ? "read" : "loading");
  /** The last list. It stays while it loads again, so an open request that did not change stays as it is. */
  const [list, setList] = useState<readonly RequestView[]>(standing ? [standing] : []);
  /** The requests that this page had. kitshn says the same of any other one: over, for others to decide, or none at all. */
  const had = useRef(new Set<string>());
  for (const { id } of list) had.current.add(id);
  const [notice, setNotice] = useState("");
  /** What the person just did. The request itself says it, together with what happens now. */
  const [did, setDid] = useState({ words: "", version: "" });
  const select = (id: string | undefined) => {
    setSelected(id);
    see(null);
    setMoved(true);
    setNotice("");
    setDid({ words: "", version: "" });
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
  const frame = useRef<HTMLElement>(null);
  /** An answered one keeps the height that it had with its buttons, so the ones below it do not move. */
  const height = useRef<number | null>(null);
  const looked = useLooked(frame, standing === undefined);

  /** In a list, a request that is over keeps its last text. It reads no more, so it costs the open ones nothing. */
  const finished = useRef(false);
  /** When an answer first lacked the opened request. kitshn leaves out one that it cannot read at that moment. */
  const lacked = useRef<number>(undefined);
  const second = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(second.current), []);

  async function read(token: number, reconnect = false) {
    if (finished.current) return;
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
        setList([]);
        setStatus("mismatch");
        return;
      }
      const latest = data.requests.find(({ id }) => id === opened);
      if (opened !== undefined && !latest && !had.current.has(opened)) {
        lacked.current ??= Date.now();
        const left = lacked.current + SECOND_LOOK_MS - Date.now();
        if (left > 0) {
          setStatus("loading");
          clearTimeout(second.current);
          second.current = setTimeout(() => void read(++generation.current), left);
          return;
        }
      }
      finished.current = standing !== undefined && !(latest && goesOn(latest));
      setList(data.requests);
      setStatus("read");
      setQuiet(!data.requests.some((item) => item.state === "pending"));
    } catch {
      if (token === generation.current) setStatus("offline");
    }
  }

  function refresh(reconnect = false) {
    finished.current = false;
    setStatus("loading");
    void read(++generation.current, reconnect);
  }

  useEffect(() => {
    // Nobody here asked for it, so what is on screen stays until the answer is there.
    const reload = () => {
      setStatus((status) => (status === "read" ? status : "loading"));
      void read(++generation.current);
    };
    const disconnect = () => {
      connection.current++;
      generation.current++;
      if (!finished.current) setStatus("offline");
    };
    const unseen = whenVisible(reload);
    const unsubscribe = source.subscribe(unseen.run);
    window.addEventListener("focus", reload);
    window.addEventListener("online", unseen.run);
    window.addEventListener("offline", disconnect);
    window.addEventListener("pageshow", reload);
    if (standing) reload();
    else refresh();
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

  const review = list.find((item) => item.id === selected);
  const pending = list.filter((item) => item.state === "pending" && now < item.expiresAt);
  // What a notice says is still to be read, and somebody who opened their account is not done here.
  const over = status === "read" && !selected && pending.length === 0 && !sending && !notice && !account;
  useEffect(() => {
    if (over) onEmpty?.();
  }, [over]);
  const text = review && readOf(review);
  if (status === "read" && text && seen === null) see(text);
  useEffect(() => {
    if (looked && selected) source.shows?.(selected);
  }, [looked, selected, source]);
  const others = pending.filter((item) => item.id !== selected);
  const again = useAccessForAWhile(looked ? source.forAWhile : undefined, review, (done) => {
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

  /** The request stands there all the time, so it has to hear when its answer did not go out and its buttons are needed again. */
  async function answer(request: RequestView, response: RequestResponse) {
    if (!(await send(request, response))) throw new Error("The answer did not go out.");
  }
  async function send(request: RequestView, response: RequestResponse): Promise<boolean> {
    if (!(Date.now() < validThrough(request))) {
      setNotice("Its time was over before you pressed, so nothing was sent.");
      refresh();
      return false;
    }
    const session = connection.current;
    setSending(true);
    setNotice("");
    try {
      await (response.action === "verify" ? source.verify(response) : source.respond(response));
      const words = {
        approve: YOU_APPROVED,
        deny: "You denied it.",
        verify: "Verified.",
        attest: "Check sent.",
      }[response.action];
      setDid({ words, version: readOf(request) });
      // Our own answer changed it, and the notice says so.
      see(null);
      setMoved(true);
      return true;
    } catch (error) {
      const reason = error instanceof NotSent ? error.cause : error;
      const otherwise =
        error instanceof NotSent
          ? error.message
          : "Response unconfirmed. Review the latest status before trying again.";
      setNotice(reasonFor(reason, otherwise));
      return false;
    } finally {
      // What is on screen stays until the new list is there.
      if (session === connection.current) void read(++generation.current);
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
        <RequestText value={source.email ?? source.member} />
      </strong>
      <span className="mono">{source.origin}</span>
    </span>
  );
  // The answer is in, and the list that says so is still on its way.
  const waits = did.version !== "" && did.version === text;
  const answered =
    sending || waits || status === "loading" || !review?.rows.some(({ actions }) => actions.length > 0);
  useLayoutEffect(() => {
    if (standing && !answered) height.current = frame.current!.offsetHeight;
  });
  return (
    <section
      ref={frame}
      className="request-inbox"
      aria-label="Requests"
      style={height.current !== null && answered ? { height: height.current } : undefined}
    >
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
      {status === "offline" || status === "mismatch" ? (
        <>
          <div role="alert">
            {status === "offline"
              ? "Could not refresh requests."
              : "Account or installation changed. Reconnect to the account above."}
          </div>
          <div className="request-actions">
            {status === "offline" && <Button onClick={() => refresh()}>Retry</Button>}
            <Button onClick={() => refresh(true)}>Reconnect</Button>
          </div>
        </>
      ) : status === "loading" && !review ? (
        <div role="status">Refreshing requests…</div>
      ) : selected ? (
        <>
          {again.page ? (
            again.page
          ) : review ? (
            <RequestPrompt
              // Another version is read from its start, and its buttons rest first.
              key={text}
              below={again.note}
              onMap
              request={review}
              {...(did.words && { notice: did.words })}
              arriving={moved || (seen !== null && seen !== text)}
              next={standing ? null : (next ?? null)}
              onLookAgain={
                seen === null || seen === text
                  ? undefined
                  : () => {
                      see(null);
                      setMoved(true);
                    }
              }
              onClose={standing ? undefined : (onClose ?? (() => select(undefined)))}
              inPanel={only === "request"}
              onRespond={(response) => answer(review, response)}
              onDisown={() => disown(review)}
              onTakeBack={
                review.caller === source.member
                  ? async () => {
                      await source.takeBack(review.id);
                      // Our own press changed it.
                      see(null);
                      refresh();
                    }
                  : undefined
              }
            />
          ) : (
            <Gone
              text={
                selected !== undefined && had.current.has(selected)
                  ? "This request is over. Somebody answered it, somebody took it back, or something that it needs changed."
                  : "Nothing here waits for you. The request is over, or other people decide it."
              }
              actions={
                standing ? null : next ? (
                  <Button variant="primary" onClick={next.go}>
                    Next ({next.count})
                  </Button>
                ) : (
                  <Button onClick={onClose ?? (() => select(undefined))}>
                    {onEmpty ? "Open the map" : "Back to the Inbox"}
                  </Button>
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
