import { plain, RequestText } from "../../ui/src/ask/RequestText.tsx";
import { TemporaryAccess } from "../../ui/src/ask/TemporaryAccess.tsx";
import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { RequestView } from "@kitshn/core/client";
import { Button } from "../../ui/src/primitives/Button.tsx";
import { IllustratedHeader } from "../../ui/src/primitives/IllustratedHeader.tsx";
import { Icon } from "../../ui/src/primitives/Icons.tsx";
import { Alerts, visible, type Account, type Snapshot, type Action, type Question } from "./inbox.ts";
import { Revoke } from "./Revoke.tsx";

import type { RequestPromptProps } from "../../ui/src/ask/RequestPrompt.tsx";
type Prompt = ComponentType<RequestPromptProps>;
const message = (e: unknown) =>
  typeof e === "string" ? e : "Kitshn could not confirm the result. Refresh to check.";
const ENROLLING =
  "Compare the fingerprint in the browser and confirm with your Access passkey. Return here to check enrollment.";
/** What a trusted device is called: a login has a name, and a device has only the kind of its key and its fingerprint. */
const deviceName = ({ id, label }: { id: string; label: string }, bound: string | null) =>
  (({ native: "Kitshn Desktop", browser: "Browser passkey" })[label] ?? label) +
  (id === bound ? " on this computer" : " · " + id.slice(0, 8));
const until = (end: number) =>
  new Date(end).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function Browser({ origin, request }: { origin: string; request?: string | undefined }) {
  const [error, setError] = useState("");
  return (
    <>
      <Button
        size="sm"
        className="quiet"
        onClick={() => {
          setError("");
          void invoke("browser", { origin, request: request ?? null }).catch((e) => setError(message(e)));
        }}
      >
        Open in browser
      </Button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

function Connection({
  initial,
  report,
  remove,
  Prompt,
}: {
  initial: Account;
  report: (id: string, count: number | null) => void;
  remove: () => void;
  Prompt: Prompt | undefined;
}) {
  const current = useRef(initial);
  const connection = useRef<HTMLElement>(null);
  const [fallback, setFallback] = useState<string>();
  const alerts = useRef(new Alerts());
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState<RequestView | null>(null);
  /** The device or session that the person is about to sign out. */
  const [revoking, setRevoking] = useState<{
    id: string;
    question: Question | undefined;
    again: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const settings = useRef<HTMLDialogElement>(null);
  const initialLoad = useRef(true);
  const running = useRef<Promise<void> | null>(null);
  /** How signing a login out ended. If this one ended with it, every refresh after that fails and must not hide it. */
  const said = useRef<string | null>(null);
  const queued = useRef(false);
  const removed = useRef(false);
  const account = snapshot?.account ?? current.current;
  const run = useCallback(
    async function perform(action: Action): Promise<Snapshot | undefined> {
      if (removed.current) return undefined;
      // A tap waits for its turn. The answer of kitshn tells whether what it was about has changed meanwhile.
      while (running.current) {
        if (action.type === "refresh") {
          queued.current = true;
          return undefined;
        }
        await running.current;
      }
      const turn = Promise.withResolvers<void>();
      running.current = turn.promise;
      setBusy(true);
      if (action.type !== "refresh") {
        said.current = null;
        setError("");
        setNotice("");
      }
      try {
        const { id, version } = current.current;
        const result = await invoke<Snapshot | null>("act", { id, version, action });
        if (!result) {
          removed.current = true;
          remove();
          return undefined;
        }
        said.current = null;
        setError("");
        setFallback(undefined);
        current.current = result.account;
        setSnapshot(result);
        const incoming = visible(result, Date.now());
        const first = initialLoad.current && incoming.length === 1 && Prompt ? incoming[0]! : null;
        initialLoad.current = false;
        setReview((old) =>
          old && visible(result, Date.now()).some((r) => JSON.stringify(r) === JSON.stringify(old))
            ? old
            : first,
        );
        if (result.bound) setNotice((old) => (old === ENROLLING ? "" : old));
        if (result.notice) setNotice(result.notice);
        if (action.type === "enroll") setNotice(ENROLLING);
        if (alerts.current.update(result, Date.now()))
          void invoke("notify").catch(() =>
            setNotice("System notifications are unavailable. Check this inbox for requests."),
          );
        return result;
      } catch (e) {
        setReview(null);
        setSnapshot(null);
        settings.current?.close();
        setFallback(action.type === "respond" ? action.reviewed.id : undefined);
        if (action.type === "disown" || action.type === "revoke") said.current = message(e);
        setError(said.current ?? message(e));
        if (action.type === "respond" || action.type === "disown") throw e;
        return undefined;
      } finally {
        running.current = null;
        turn.resolve();
        setBusy(false);
        if (queued.current) {
          queued.current = false;
          void perform({ type: "refresh" });
        }
      }
    },
    [remove, Prompt],
  );
  useEffect(() => {
    const refresh = () => void run({ type: "refresh" });
    const off = listen<string>("refresh", (event) => {
      if (event.payload === initial.id) refresh();
    });
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("refresh-inbox", refresh);
    refresh();
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("refresh-inbox", refresh);
      void off.then((stop) => stop());
    };
  }, [initial.id, run]);
  useEffect(() => {
    if (!snapshot) return;
    const end = Math.min(account.expiresAt, ...snapshot.requests.map((r) => r.expiresAt));
    const timer = setTimeout(
      () => {
        setSnapshot(null);
        setReview(null);
        void run({ type: "refresh" });
      },
      Math.min(2147483647, Math.max(0, end - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [account.expiresAt, snapshot, run]);
  useEffect(() => {
    // The account, its origin and the whole decision share the window.
    if (review) connection.current?.scrollIntoView({ block: "start" });
  }, [review]);
  const pending = snapshot ? visible(snapshot, Date.now()) : [];
  const count = snapshot ? pending.length : null;
  useEffect(() => report(initial.id, count), [report, initial.id, count]);
  const fp = account.fingerprint;
  const registered = snapshot?.devices.some((d) => d.id === fp);
  return (
    <section className="account" ref={connection} aria-label={account.email} aria-busy={busy}>
      <div className="identity">
        <span className="initial">{account.email[0]?.toUpperCase()}</span>
        <div className={review ? "review-identity" : "saved-identity"}>
          <strong>{account.email}</strong>
          <div className="mono muted">{account.origin}</div>
        </div>
        {snapshot && !pending.length && (
          <span className="caught">
            <Icon name="check" /> All caught up.
          </span>
        )}
        {snapshot && (
          <button
            className="manage-button"
            aria-label="Manage access"
            onClick={() => settings.current?.showModal()}
          >
            •••
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {review ? (
        <div className="review">
          {Prompt && (
            <Prompt
              request={review}
              onClose={() => setReview(null)}
              onDisown={async () => {
                await run({ type: "disown", request: review.id });
                setReview(null);
              }}
              onRespond={async (response) => {
                await run({ type: "respond", reviewed: review, response });
                setReview(null);
              }}
            />
          )}
          <Browser origin={account.origin} request={review.id} />
        </div>
      ) : (
        pending.map((request) => (
          <article key={request.id}>
            <h3>{request.text}</h3>
            <p>
              {request.names?.caller ?? request.caller}
              {request.originDevice && " on " + request.originDevice}
            </p>
            <p className="muted">Expires {until(request.expiresAt)}</p>
            <div className="row">
              {Prompt && (
                <Button variant="primary" disabled={busy} onClick={() => setReview(request)}>
                  Review
                </Button>
              )}
              <Browser origin={account.origin} request={request.id} />
            </div>
          </article>
        ))
      )}
      {!snapshot && (
        <div className="row tools">
          <Button size="sm" disabled={busy} onClick={() => void run({ type: "refresh" })}>
            Refresh
          </Button>
          <Button disabled={busy} size="sm" onClick={() => void run({ type: "reconnect" })}>
            Reconnect
          </Button>
          <Browser origin={account.origin} request={fallback} />
          <Button size="sm" disabled={busy} onClick={() => void run({ type: "signOut" })}>
            Sign out
          </Button>
        </div>
      )}
      {snapshot && (
        <dialog ref={settings} className="manage" aria-label="Manage access">
          <div className="line">
            <h2>Manage access</h2>
            <button aria-label="Close settings" onClick={() => settings.current?.close()}>
              <Icon name="x" />
            </button>
          </div>
          <p>
            <strong>{account.email}</strong>
            <br />
            {account.origin}
          </p>
          <TemporaryAccess
            account={account}
            snapshot={snapshot}
            changed={() => void run({ type: "refresh" })}
            send={(body) => invoke("temporary", { id: account.id, version: account.version, body })}
          />
          <details>
            <summary>
              <Icon name="key" /> Verify on this device
            </summary>
            <p>
              Kitshn trusts the key you confirm with your Access passkey. Your device checks your presence.
              Kitshn cannot confirm which biometric or hardware you used.
            </p>
            {fp ? (
              <>
                <div className="mono">{fp}</div>
                {snapshot.bound === fp ? (
                  <p>Linked to this session.</p>
                ) : (
                  <div className="row">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void run({ type: registered ? "bind" : "enroll", fingerprint: fp })}
                    >
                      {registered ? "Link to session" : "Confirm in browser"}
                    </Button>
                    {!registered && (
                      <Button size="sm" disabled={busy} onClick={() => void run({ type: "cancelKey" })}>
                        Discard key
                      </Button>
                    )}
                  </div>
                )}
              </>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void run({ type: "prepare" })}>
                Create device key
              </Button>
            )}
          </details>
          <details>
            <summary>
              <Icon name="machine" /> Devices and sessions
            </summary>
            {(["devices", "sessions"] as const).map((kind) => (
              <div key={kind}>
                <h3>{{ devices: "Trusted devices", sessions: "Other sessions" }[kind]}</h3>
                {snapshot[kind].length === 0 && <p className="muted">None</p>}
                {snapshot[kind].map((entry) => {
                  const name = kind === "sessions" ? entry.label : deviceName(entry, snapshot.bound);
                  return (
                    <div key={entry.id} className="line">
                      <div>
                        <RequestText value={name} />
                        {entry.expiresAt && <div className="muted">Until {until(entry.expiresAt)}</div>}
                      </div>
                      {revoking?.id !== entry.id && (
                        <Button
                          size="sm"
                          disabled={busy}
                          aria-label={"Revoke " + plain(name)}
                          onClick={() =>
                            void run({ type: "revoking", kind, target: entry.id }).then(
                              (result) =>
                                result &&
                                setRevoking({ id: entry.id, question: result.question, again: false }),
                            )
                          }
                        >
                          Revoke
                        </Button>
                      )}
                      {revoking?.id === entry.id && (
                        <Revoke
                          kind={kind}
                          name={name}
                          bound={entry.id === snapshot.bound}
                          question={revoking.question}
                          again={revoking.again}
                          act={async () => {
                            const { question: read, again } = revoking;
                            const result = await run({
                              type: "revoke",
                              kind,
                              target: entry.id,
                              ...(read && { seen: read.seen }),
                              // It asks again only once, so whoever keeps opening things cannot hold this up.
                              ...(again && { again }),
                            });
                            const question = result?.question;
                            setRevoking(question ? { id: entry.id, question, again: true } : null);
                          }}
                          onKeep={() => setRevoking(null)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
            <p>
              Current session ends {until(account.expiresAt)}. Signing out also ends other sessions using this
              Access token.
            </p>
          </details>
          <div className="row">
            <Button size="sm" disabled={busy} variant="danger" onClick={() => void run({ type: "signOut" })}>
              Sign out
            </Button>
            <Browser origin={account.origin} />
          </div>
        </dialog>
      )}
    </section>
  );
}

export function Desktop({ Prompt }: { Prompt?: Prompt }) {
  const [counts, setCounts] = useState<Record<string, number | null>>({});
  const report = useCallback(
    (id: string, count: number | null) =>
      setCounts((old) => (old[id] === count ? old : { ...old, [id]: count })),
    [],
  );
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [site, setSite] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(0);
  useEffect(() => {
    void invoke<[Account[], number]>("accounts")
      .then(([list, count]) => {
        setAccounts(list);
        setUnavailable(count);
      })
      .catch((e) => setError(message(e)))
      .finally(() => setLoading(false));
  }, []);
  const remove = useCallback((id: string) => setAccounts((list) => list.filter((a) => a.id !== id)), []);
  const total = accounts.reduce((sum, a) => sum + (counts[a.id] ?? 0), 0);
  return (
    <main className={accounts.length === 1 ? "single" : ""}>
      <IllustratedHeader
        title="Inbox"
        action={
          <button aria-label="Refresh inbox" onClick={() => window.dispatchEvent(new Event("refresh-inbox"))}>
            ↻
          </button>
        }
      >
        {" "}
        <span className="inbox-count">
          {loading || accounts.some((a) => counts[a.id] === undefined)
            ? "Checking…"
            : total
              ? total + " pending"
              : accounts.some((a) => counts[a.id] === null)
                ? "Check connection"
                : accounts.length
                  ? "Up to date"
                  : "Welcome"}
        </span>
      </IllustratedHeader>
      {unavailable > 0 && (
        <p role="alert">
          {unavailable} saved connections unavailable. Unlock protected storage and reopen Kitshn.
        </p>
      )}
      {accounts.map((a) => (
        <Saved report={report} key={a.id} account={a} remove={remove} Prompt={Prompt} />
      ))}
      <details className="connect" open={!accounts.length && !loading}>
        <summary>{accounts.length ? "Connect another Kitshn" : "Connect a Kitshn"}</summary>
        <p>Sign in as a person in your system browser.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || loading) return;
            setBusy(true);
            setError("");
            void invoke<Account>("connect", { site })
              .then((account) => {
                setAccounts((list) => [...list, account]);
                setSite("");
              })
              .catch((reason) => setError(message(reason)))
              .finally(() => setBusy(false));
          }}
        >
          <label>
            Kitshn address
            <input
              type="url"
              autoComplete="off"
              required
              placeholder="https://home.example.org"
              disabled={busy}
              value={site}
              onChange={(e) => setSite(e.target.value)}
            />
          </label>
          <div className="row">
            <Button variant="primary" type="submit" disabled={busy || loading}>
              {busy ? "Waiting for sign-in…" : "Connect"}
            </Button>
            {site && <Browser origin={site} />}
          </div>
          {error && <p role="alert">{error}</p>}
        </form>
      </details>
    </main>
  );
}

function Saved({
  report,
  account,
  remove,
  Prompt,
}: {
  account: Account;
  report: (id: string, count: number | null) => void;
  remove: (id: string) => void;
  Prompt: Prompt | undefined;
}) {
  const close = useCallback(() => remove(account.id), [account.id, remove]);
  return <Connection report={report} initial={account} remove={close} Prompt={Prompt} />;
}
