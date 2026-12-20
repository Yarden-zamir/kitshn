import { TemporaryAccess } from "../../ui/src/ask/TemporaryAccess.tsx";
import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { RequestView, RequestResponse } from "@kitshn/core/client";
import { Button } from "../../ui/src/primitives/Button.tsx";
import { Tag } from "../../ui/src/primitives/Tag.tsx";
import { Alerts, visible, type Account, type Snapshot, type Action } from "./inbox.ts";

type Prompt = ComponentType<{
  request: RequestView;
  onRespond: (response: RequestResponse) => Promise<void>;
  onClose: () => void;
}>;
const message = (e: unknown) =>
  typeof e === "string" ? e : "Kitshn could not confirm the result. Refresh to check.";
const until = (end: number) =>
  new Date(end).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function Browser({ origin, request }: { origin: string; request?: string | undefined }) {
  const [error, setError] = useState("");
  return (
    <>
      <Button
        size="sm"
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
  remove,
  Prompt,
}: {
  initial: Account;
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
  const [code, setCode] = useState("");
  const [review, setReview] = useState<RequestView | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const running = useRef(false);
  const queued = useRef(false);
  const removed = useRef(false);
  const account = snapshot?.account ?? current.current;
  const run = useCallback(
    async function perform(action: Action): Promise<void> {
      if (removed.current) return;
      if (running.current) {
        if (action.type === "refresh") {
          queued.current = true;
          return;
        }
        if (action.type === "respond") throw new Error("Refresh in progress");
        return;
      }
      running.current = true;
      setBusy(true);
      setError("");
      if (action.type !== "refresh") setNotice("");
      try {
        const { id, version } = current.current;
        const result = await invoke<Snapshot | null>("act", { id, version, action });
        if (!result) {
          removed.current = true;
          remove();
          return;
        }
        setFallback(undefined);
        current.current = result.account;
        setSnapshot(result);
        setReview((old) =>
          old && visible(result, Date.now()).some((r) => JSON.stringify(r) === JSON.stringify(old))
            ? old
            : null,
        );
        if (result.bound) setNotice("");
        if (action.type === "enroll")
          setNotice(
            "Compare the fingerprint in the browser and confirm with your Access passkey. Return here to check enrollment.",
          );
        if (alerts.current.update(result, Date.now()))
          void invoke("notify").catch(() =>
            setNotice("System notifications are unavailable. Check this inbox for requests."),
          );
      } catch (e) {
        setReview(null);
        setSnapshot(null);
        setFallback(action.type === "respond" ? action.reviewed.id : undefined);
        setError(message(e));
        if (action.type !== "refresh" && action.type !== "reconnect" && action.type !== "signOut")
          setNotice("The result is unconfirmed. Refresh before trying again.");
        if (action.type === "respond") throw e;
      } finally {
        running.current = false;
        setBusy(false);
        if (queued.current) {
          queued.current = false;
          void perform({ type: "refresh" });
        }
      }
    },
    [remove],
  );
  useEffect(() => {
    const refresh = () => void run({ type: "refresh" });
    const off = listen<string>("refresh", (event) => {
      if (event.payload === initial.id) refresh();
    });
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    refresh();
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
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
    // Keep the account and origin in view when opening a prompt lower down the inbox.
    if (review) connection.current?.scrollIntoView({ block: "start" });
    else setCode("");
  }, [review]);
  const pending = snapshot ? visible(snapshot, Date.now()) : [];
  const fp = account.fingerprint;
  const registered = snapshot?.devices.some((d) => d.id === fp);
  return (
    <section ref={connection} aria-label={account.email} aria-busy={busy}>
      <div className="line">
        <strong>{account.email}</strong>
        <Tag tone={pending.length ? "accent" : "stone"}>
          {busy ? "Checking" : snapshot ? pending.length + " pending" : "Offline"}
        </Tag>
      </div>
      <div className="mono muted">{account.origin}</div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {review ? (
        <div className="review">
          {review.rows.some((r) => r.actions.includes("verify")) && snapshot?.bound && (
            <label>
              Code from the requesting device
              <input
                className="field mono"
                autoComplete="off"
                spellCheck={false}
                maxLength={8}
                value={code}
                onChange={(e) => setCode(e.target.value.trim().toLowerCase())}
              />
            </label>
          )}
          {Prompt && (
            <Prompt
              request={review}
              onClose={() => setReview(null)}
              onRespond={async (response) => {
                if (response.action === "verify" && snapshot?.bound && !/^[a-f0-9]{8}$/.test(code))
                  throw Error("Enter the eight-character code.");
                await run({
                  type: "respond",
                  reviewed: review,
                  response,
                  ...(response.action === "verify" && code ? { code } : {}),
                });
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
              {request.caller}
              {request.originDevice && " on " + request.originDevice}
            </p>
            <p className="muted">Expires {until(request.expiresAt)}</p>
            <div className="row">
              {Prompt && (
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    setCode("");
                    setReview(request);
                  }}
                >
                  Review
                </Button>
              )}
              <Browser origin={account.origin} request={request.id} />
            </div>
          </article>
        ))
      )}
      {snapshot && !pending.length && <p>All caught up.</p>}
      <div className="row">
        <Button size="sm" disabled={busy} onClick={() => void run({ type: "refresh" })}>
          Refresh
        </Button>
        {snapshot ? (
          <Button size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Hide settings" : "Manage access"}
          </Button>
        ) : (
          <>
            <Button disabled={busy} size="sm" onClick={() => void run({ type: "reconnect" })}>
              Reconnect
            </Button>
            <Browser origin={account.origin} request={fallback} />
            <Button size="sm" disabled={busy} onClick={() => void run({ type: "signOut" })}>
              Sign out
            </Button>
          </>
        )}
      </div>
      {expanded && snapshot && (
        <div className="manage">
          <h3>Verify on this device</h3>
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
          <TemporaryAccess
            account={account}
            snapshot={snapshot}
            changed={() => void run({ type: "refresh" })}
            send={(body) => invoke("temporary", { id: account.id, version: account.version, body })}
          />
          {(["devices", "sessions"] as const).map((kind) => (
            <div key={kind}>
              <h3>{{ devices: "Trusted devices", sessions: "Other sessions" }[kind]}</h3>
              {snapshot[kind].length === 0 && <p className="muted">None</p>}
              {snapshot[kind].map((entry) => (
                <div key={entry.id} className="line">
                  <div>
                    {entry.label}
                    {entry.expiresAt && <div className="muted">Until {until(entry.expiresAt)}</div>}
                  </div>
                  <Button
                    size="sm"
                    disabled={busy}
                    aria-label={"Revoke " + entry.label}
                    onClick={() => void run({ type: "revoke", kind, target: entry.id })}
                  >
                    Revoke
                  </Button>
                </div>
              ))}
            </div>
          ))}
          <p>
            Current session ends {until(account.expiresAt)}. Signing out also ends other sessions using this
            Access token.
          </p>
          <div className="row">
            <Button size="sm" disabled={busy} variant="danger" onClick={() => void run({ type: "signOut" })}>
              Sign out
            </Button>
            <Browser origin={account.origin} />
          </div>
        </div>
      )}
    </section>
  );
}

export function Desktop({ Prompt }: { Prompt?: Prompt }) {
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
  return (
    <main>
      <header>
        <img
          width="36"
          height="36"
          src={new URL("../../ui/public/favicon.svg", import.meta.url).href}
          alt=""
        />
        <h1>Inbox</h1>
      </header>
      {unavailable > 0 && (
        <p role="alert">
          {unavailable} saved connections unavailable. Unlock protected storage and reopen Kitshn.
        </p>
      )}
      {accounts.map((a) => (
        <Saved key={a.id} account={a} remove={remove} Prompt={Prompt} />
      ))}
      <section>
        <h2>Connect a Kitshn</h2>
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
      </section>
    </main>
  );
}

function Saved({
  account,
  remove,
  Prompt,
}: {
  account: Account;
  remove: (id: string) => void;
  Prompt: Prompt | undefined;
}) {
  const close = useCallback(() => remove(account.id), [account.id, remove]);
  return <Connection initial={account} remove={close} Prompt={Prompt} />;
}
